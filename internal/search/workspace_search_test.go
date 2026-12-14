package search_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/search"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestParseWorkspaceQueryAndTagFilter(t *testing.T) {
	t.Parallel()

	t.Run("query_scoping", func(t *testing.T) {
		t.Parallel()
		cases := []struct {
			name      string
			raw       string
			wantQuery string
			wantApp   search.App
		}{
			{name: "in_mail", raw: "in:mail invoice", wantQuery: "invoice", wantApp: search.AppMail},
			{name: "in_email_alias", raw: "  In:Email\tfrom:alice ", wantQuery: "from:alice", wantApp: search.AppMail},
			{name: "in_drive", raw: "in:drive #project-id", wantQuery: "#project-id", wantApp: search.AppDrive},
			{name: "in_notes", raw: "in:notes #work/q2", wantQuery: "#work/q2", wantApp: search.AppNotes},
			{name: "in_calendar", raw: "in:calendar standup", wantQuery: "standup", wantApp: search.AppCalendar},
			{name: "in_contacts", raw: "in:contacts baker", wantQuery: "baker", wantApp: search.AppContacts},
			{name: "in_tasks", raw: "in:tasks #urgent", wantQuery: "#urgent", wantApp: search.AppTasks},
			{name: "in_drive_empty_tail", raw: "in:drive   ", wantQuery: "", wantApp: search.AppDrive},
			{name: "in_mail_with_account_after", raw: "in:mail in:work invoice", wantQuery: "in:work invoice", wantApp: search.AppMail},
			{name: "in_drive_with_trash_after", raw: "in:drive in:trash #project", wantQuery: "in:trash #project", wantApp: search.AppDrive},
			{name: "in_tasks_with_archive_after", raw: "in:tasks in:archive #work", wantQuery: "in:archive #work", wantApp: search.AppTasks},
			{name: "legacy_drive_no_space", raw: `DrIvE:"cafe atlas" ext:md`, wantQuery: `"cafe atlas" ext:md`, wantApp: search.AppDrive},
			{name: "legacy_notes_space", raw: `notes: #field -draft`, wantQuery: `#field -draft`, wantApp: search.AppNotes},
			{name: "legacy_mail_account_named_drive", raw: "mail: in:drive invoice", wantQuery: "in:drive invoice", wantApp: search.AppMail},
			{name: "legacy_tasks_bare_number", raw: "tasks:1", wantQuery: "1", wantApp: search.AppTasks},
			{name: "in_trash_unscoped", raw: "in:trash #project", wantQuery: "in:trash #project", wantApp: ""},
			{name: "in_archive_unscoped", raw: "in:archive budget", wantQuery: "in:archive budget", wantApp: ""},
			{name: "in_anywhere_unscoped", raw: "in:anywhere budget", wantQuery: "in:anywhere budget", wantApp: ""},
			{name: "in_mail_account_unscoped", raw: "in:work budget", wantQuery: "in:work budget", wantApp: ""},
			{name: "in_mailbox_prefix_boundary", raw: "in:mailbox budget", wantQuery: "in:mailbox budget", wantApp: ""},
			{name: "in_drive2_prefix_boundary", raw: "in:drive2 budget", wantQuery: "in:drive2 budget", wantApp: ""},
			{name: "negated_in_drive_unscoped", raw: "-in:drive budget", wantQuery: "-in:drive budget", wantApp: ""},
			{name: "quoted_in_drive_unscoped", raw: `"in:drive" budget`, wantQuery: `"in:drive" budget`, wantApp: ""},
			{name: "non_leading_in_drive_unscoped", raw: "budget in:drive", wantQuery: "budget in:drive", wantApp: ""},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				gotQuery, gotApp := search.ParseWorkspaceQuery(tc.raw)
				if gotQuery != tc.wantQuery || gotApp != tc.wantApp {
					t.Fatalf("ParseWorkspaceQuery(%q) = (%q, %q), want (%q, %q)", tc.raw, gotQuery, gotApp, tc.wantQuery, tc.wantApp)
				}
			})
		}
	})

	t.Run("tag_filter_detection", func(t *testing.T) {
		t.Parallel()
		cases := []struct {
			raw  string
			want bool
		}{
			{"#project", true},
			{"#Work/Q2", true},
			{"-#archive", true},
			{"-#archive budget", true},
			{"tag:work", true},
			{"-tag:work", true},
			{"tag:#work/q2", true},
			{`tag:"work/q2"`, true},
			{"in:trash #project", true},
			{"budget #project", true},
			{"budget", false},
			{"#828", false},
			{"-#828", false},
			{"#foo!", false},
			{"##heading", false},
			{`"#project"`, false},
			{`-"#project"`, false},
			{`"tag:work"`, false},
			{"--#archive", false},
			{"status = #done", false},
			{"tag:foo!", false},
			{"tag:828", false},
		}
		for _, tc := range cases {
			if got := search.QueryHasTagFilter(tc.raw); got != tc.want {
				t.Fatalf("QueryHasTagFilter(%q) = %v, want %v", tc.raw, got, tc.want)
			}
		}
	})

	t.Run("parse_app_and_kind", func(t *testing.T) {
		t.Parallel()
		if app, ok := search.ParseApp("EMAIL"); !ok || app != search.AppMail {
			t.Fatalf("ParseApp(EMAIL) = (%q, %v), want (%q, true)", app, ok, search.AppMail)
		}
		if _, ok := search.ParseApp("unknown"); ok {
			t.Fatal("ParseApp(unknown) = true, want false")
		}
		if app, ok := search.ParseKind("file"); !ok || app != search.AppDrive {
			t.Fatalf("ParseKind(file) = (%q, %v), want (%q, true)", app, ok, search.AppDrive)
		}
		if _, ok := search.ParseKind("files"); ok {
			t.Fatal("ParseKind(files) = true, want false")
		}
	})
}

func TestWorkspaceSearchValidationFailClosedAndGetterIsolation(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	const wsID = "ws_01965f00-0000-7000-8000-000000000001"

	var mailCalled, driveCalled, calCalled, contactsCalled, tasksCalled, embCalled atomic.Int32
	ws := search.NewWorkspaceSearch(search.WorkspaceSearchDeps{
		Mail:       func() *mail.Service { mailCalled.Add(1); return nil },
		Drive:      func() *drive.Service { driveCalled.Add(1); return nil },
		Calendar:   func() *calendar.Service { calCalled.Add(1); return nil },
		Contacts:   func() *contacts.Service { contactsCalled.Add(1); return nil },
		Tasks:      func() *tasks.Service { tasksCalled.Add(1); return nil },
		Embeddings: func() *embeddings.Service { embCalled.Add(1); return nil },
	})

	// 1. Fail-closed: nil or empty AllowedApps returns empty non-nil results and invokes zero getters.
	for _, allowed := range [][]search.App{nil, {}} {
		res, err := ws.Search(ctx, wsID, search.WorkspaceSearchParams{
			Query:       "budget",
			AllowedApps: allowed,
		})
		if err != nil {
			t.Fatalf("Search(allowed=%v) unexpected err: %v", allowed, err)
		}
		if res.Calendar == nil || res.Contacts == nil || res.Drive == nil || res.Mail == nil || res.Notes == nil || res.Tasks == nil {
			t.Fatalf("expected non-nil empty slices for fail-closed result: %+v", res)
		}
		if res.SingleApp != "" || res.HasMore || res.NextCursor != nil {
			t.Fatalf("expected empty pagination state for fail-closed result: %+v", res)
		}
	}

	// 2. Disallowed query prefix or disallowed Apps invokes zero getters and returns empty results.
	for _, params := range []search.WorkspaceSearchParams{
		{Query: "in:mail budget", AllowedApps: []search.App{search.AppNotes}},
		{Query: "mail:budget", AllowedApps: []search.App{search.AppNotes, search.AppTasks}},
		{Query: "budget", AllowedApps: []search.App{search.AppNotes}, Apps: []search.App{search.AppMail, search.AppCalendar}},
		{Query: "#project", AllowedApps: []search.App{search.AppMail, search.AppCalendar, search.AppContacts}},
	} {
		res, err := ws.Search(ctx, wsID, params)
		if err != nil {
			t.Fatalf("Search(%+v) unexpected err: %v", params, err)
		}
		if res.SingleApp != "" || len(res.Mail)+len(res.Drive)+len(res.Notes)+len(res.Calendar)+len(res.Contacts)+len(res.Tasks) != 0 {
			t.Fatalf("Search(%+v) expected empty result, got %+v", params, res)
		}
	}
	if total := mailCalled.Load() + driveCalled.Load() + calCalled.Load() + contactsCalled.Load() + tasksCalled.Load() + embCalled.Load(); total != 0 {
		t.Fatalf("disallowed/fail-closed queries invoked %d service getters, want 0", total)
	}

	// 3. Invalid workspaceID, invalid App, invalid Limit, and multi-App cursor are rejected before touching services.
	if _, err := ws.Search(ctx, "", search.WorkspaceSearchParams{Query: "x", AllowedApps: search.AllApps()}); err == nil {
		t.Fatal("expected error for empty workspaceID")
	}
	if _, err := ws.Search(ctx, wsID, search.WorkspaceSearchParams{Query: "x", AllowedApps: []search.App{"bogus"}}); !errors.Is(err, search.ErrInvalidApp) {
		t.Fatalf("invalid AllowedApps err = %v, want ErrInvalidApp", err)
	}
	if _, err := ws.Search(ctx, wsID, search.WorkspaceSearchParams{Query: "x", AllowedApps: search.AllApps(), Apps: []search.App{"bogus"}}); !errors.Is(err, search.ErrInvalidApp) {
		t.Fatalf("invalid Apps err = %v, want ErrInvalidApp", err)
	}
	for _, badLimit := range []int{-1, search.MaxWorkspaceSearchLimit + 1} {
		if _, err := ws.Search(ctx, wsID, search.WorkspaceSearchParams{Query: "x", AllowedApps: search.AllApps(), Limit: badLimit}); !errors.Is(err, search.ErrInvalidLimit) {
			t.Fatalf("limit=%d err = %v, want ErrInvalidLimit", badLimit, err)
		}
	}
	if _, err := ws.Search(ctx, wsID, search.WorkspaceSearchParams{
		Query:       "budget",
		AllowedApps: []search.App{search.AppNotes, search.AppDrive},
		Cursor:      "opaque-cursor",
	}); !errors.Is(err, search.ErrCursorRequiresSingleApp) {
		t.Fatalf("multi-App cursor err = %v, want ErrCursorRequiresSingleApp", err)
	}
	if total := mailCalled.Load() + driveCalled.Load() + calCalled.Load() + contactsCalled.Load() + tasksCalled.Load() + embCalled.Load(); total != 0 {
		t.Fatalf("validation rejections invoked %d service getters, want 0", total)
	}

	// 4. Single-App unavailable attributes the error to that App and wraps ErrServiceUnavailable.
	_, err := ws.Search(ctx, wsID, search.WorkspaceSearchParams{
		Query:       "budget",
		AllowedApps: []search.App{search.AppDrive},
	})
	var appErr *search.AppError
	if !errors.As(err, &appErr) || appErr.App != search.AppDrive || !errors.Is(err, search.ErrServiceUnavailable) || !errors.Is(err, drive.ErrUnavailable) {
		t.Fatalf("unavailable Drive err = %v, want AppError(drive, ErrServiceUnavailable+drive.ErrUnavailable)", err)
	}
	if driveCalled.Load() != 1 || mailCalled.Load()+calCalled.Load()+contactsCalled.Load()+tasksCalled.Load() != 0 {
		t.Fatalf("single-App Drive search invoked unexpected getters: drive=%d mail=%d cal=%d contacts=%d tasks=%d",
			driveCalled.Load(), mailCalled.Load(), calCalled.Load(), contactsCalled.Load(), tasksCalled.Load())
	}
}

func TestWorkspaceSearchAllowedAppsTagsDedupAndCursorPagination(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	f := apiclient.NewSingleUserFixture(t)
	wsID := f.Alice.WorkspaceID
	headers := apiclient.SameOriginHeaders(f.TI)

	// Seed 3 items in EVERY App matching a shared term ("zephyr") plus tagged items
	// (#project-z, -#archive) so we can verify allowed-App filtering, #tag parity,
	// Drive/Notes deduplication, and multi-page cursor pagination across all 6 Apps.
	noteIDs := make([]string, 3)
	for i := range 3 {
		tagLine := "#project-z/sub"
		if i == 2 {
			tagLine = "#archive"
		}
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/notes", map[string]any{
			"name":    fmt.Sprintf("ZephyrNote%d.md", i),
			"content": fmt.Sprintf("# Zephyr Note %d\n\n%s zephyr note body %d.\n", i, tagLine, i),
		}, f.AliceCookie, headers)
		apiclient.AssertStatus(t, resp, raw, http.StatusCreated, "")
		noteIDs[i] = apiclient.Decode[drive.NoteDocument](t, raw).ID
	}

	driveIDs := make([]string, 3)
	for i := range 3 {
		name := fmt.Sprintf("zephyr-file-%d.txt", i)
		u := "/api/v1/drive/items/upload?name=" + url.QueryEscape(name)
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, u, apiclient.RawBody{
			ContentType: "application/octet-stream",
			Bytes:       []byte(fmt.Sprintf("zephyr drive content %d", i)),
		}, f.AliceCookie, headers)
		apiclient.AssertStatus(t, resp, raw, http.StatusCreated, "")
		item := apiclient.Decode[drive.UploadResult](t, raw).Item
		driveIDs[i] = item.ID

		tags := []string{"project-z", "shared-doc"}
		if i == 2 {
			tags = []string{"archive"}
		}
		tResp, tRaw := apiclient.DoJSON(t, f.TI, http.MethodPut, "/api/v1/drive/items/"+item.ID+"/tags", map[string]any{
			"tags": tags,
		}, f.AliceCookie, headers)
		apiclient.AssertStatus(t, tResp, tRaw, http.StatusOK, "")
	}

	taskIDs := make([]string, 3)
	var firstTaskNumber int64
	for i := range 3 {
		tags := []string{"project-z/ops"}
		if i == 2 {
			tags = []string{"archive"}
		}
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/tasks", map[string]any{
			"title": fmt.Sprintf("Zephyr Task %d", i),
			"tags":  tags,
		}, f.AliceCookie, headers)
		apiclient.AssertStatus(t, resp, raw, http.StatusCreated, "")
		created := apiclient.Decode[tasks.TaskResource](t, raw)
		taskIDs[i] = created.ID
		if i == 0 {
			firstTaskNumber = created.TaskNumber
		}
	}

	calResp, calRaw := apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/calendars", map[string]any{"name": "Zephyr Cal"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, calResp, calRaw, http.StatusCreated, "")
	calID := apiclient.Decode[httpapi.CalendarResource](t, calRaw).ID
	calEventIDs := make([]string, 3)
	for i := range 3 {
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/calendar/events", map[string]any{
			"calendar_id": calID,
			"start":       fmt.Sprintf("2027-05-0%d", i+1),
			"summary":     fmt.Sprintf("Zephyr Event %d #project-z", i),
		}, f.AliceCookie, headers)
		apiclient.AssertStatus(t, resp, raw, http.StatusCreated, "")
		calEventIDs[i] = apiclient.Decode[httpapi.CalendarEventDocument](t, raw).ID
	}

	bookResp, bookRaw := apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/address-books", map[string]any{"name": "Zephyr Book"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, bookResp, bookRaw, http.StatusCreated, "")
	bookID := apiclient.Decode[struct{ ID string }](t, bookRaw).ID
	contactIDs := make([]string, 3)
	for i := range 3 {
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/address-books/"+bookID+"/contacts", map[string]any{
			"first_name": fmt.Sprintf("Zephyr Contact %d #project-z", i),
		}, f.AliceCookie, headers)
		apiclient.AssertStatus(t, resp, raw, http.StatusCreated, "")
		contactIDs[i] = apiclient.Decode[struct{ ID string }](t, raw).ID
	}

	mailIDs := seedSearchMailMessages(t, f.TI, wsID, "zephyr@example.test", []mailSeedMsg{
		{subject: "Zephyr Mail 0 #project-z", body: "First zephyr email body #project-z."},
		{subject: "Zephyr Mail 1", body: "Second zephyr email body."},
		{subject: "Zephyr Mail 2", body: "Third zephyr email body."},
	})

	ws := search.NewWorkspaceSearch(search.WorkspaceSearchDeps{
		Mail:       f.TI.Instance.Mail,
		Drive:      f.TI.Instance.Drive,
		Calendar:   f.TI.Instance.Calendar,
		Contacts:   f.TI.Instance.Contacts,
		Tasks:      f.TI.Instance.Tasks,
		Embeddings: f.TI.Instance.Embeddings,
	})

	// 1. Allowed-App filtering: only permitted Apps return hits; disallowed Apps never leak
	//    even when explicitly targeted via Apps or in:<app> / <app>: prefixes.
	t.Run("allowed_app_filtering", func(t *testing.T) {
		got, err := ws.Search(ctx, wsID, search.WorkspaceSearchParams{
			Query:       "zephyr",
			AllowedApps: []search.App{search.AppNotes, search.AppTasks},
			Limit:       5,
		})
		if err != nil {
			t.Fatalf("Search(notes,tasks): %v", err)
		}
		if len(got.Notes) != 3 || len(got.Tasks) != 3 {
			t.Fatalf("expected 3 notes and 3 tasks, got notes=%d tasks=%d", len(got.Notes), len(got.Tasks))
		}
		if len(got.Mail)+len(got.Drive)+len(got.Calendar)+len(got.Contacts) != 0 {
			t.Fatalf("disallowed Apps leaked hits: mail=%d drive=%d cal=%d contacts=%d",
				len(got.Mail), len(got.Drive), len(got.Calendar), len(got.Contacts))
		}

		// Explicit in:mail and Apps=[mail, notes] when only notes is allowed.
		blockedPrefix, err := ws.Search(ctx, wsID, search.WorkspaceSearchParams{
			Query:       "in:mail zephyr",
			AllowedApps: []search.App{search.AppNotes},
		})
		if err != nil {
			t.Fatalf("Search(blocked in:mail): %v", err)
		}
		if len(blockedPrefix.Mail)+len(blockedPrefix.Notes) != 0 {
			t.Fatalf("blocked in:mail leaked hits: %+v", blockedPrefix)
		}

		intersect, err := ws.Search(ctx, wsID, search.WorkspaceSearchParams{
			Query:       "zephyr",
			AllowedApps: []search.App{search.AppNotes},
			Apps:        []search.App{search.AppMail, search.AppNotes},
		})
		if err != nil {
			t.Fatalf("Search(intersection): %v", err)
		}
		if intersect.SingleApp != search.AppNotes || len(intersect.Notes) != 3 || len(intersect.Mail) != 0 {
			t.Fatalf("intersection result = (single=%q notes=%d mail=%d), want (notes, 3, 0)",
				intersect.SingleApp, len(intersect.Notes), len(intersect.Mail))
		}
	})

	// 2. Universal #tag / -#tag shorthand & structured tags[] parity on Notes, Tasks, and Drive,
	//    combined with AllowedApps enforcement and Drive/Notes deduplication.
	t.Run("tag_shorthand_structured_tags_and_dedup", func(t *testing.T) {
		got, err := ws.Search(ctx, wsID, search.WorkspaceSearchParams{
			Query:       "#project-z",
			AllowedApps: search.AllApps(),
			Limit:       5,
		})
		if err != nil {
			t.Fatalf("Search(#project-z): %v", err)
		}
		if len(got.Mail)+len(got.Calendar)+len(got.Contacts) != 0 {
			t.Fatalf("unscoped #project-z leaked non-tag Apps: mail=%d cal=%d contacts=%d",
				len(got.Mail), len(got.Calendar), len(got.Contacts))
		}
		if len(got.Notes) != 2 || !slices.Equal(got.Notes[0].Tags, []string{"project-z/sub"}) {
			t.Fatalf("Notes hits for #project-z = %+v, want 2 notes with [project-z/sub]", got.Notes)
		}
		if len(got.Drive) != 2 || !slices.Equal(got.Drive[0].Tags, []string{"project-z", "shared-doc"}) {
			t.Fatalf("Drive hits for #project-z = %+v, want 2 non-note Drive items with [project-z shared-doc]", got.Drive)
		}
		if len(got.Tasks) != 2 || !slices.Equal(got.Tasks[0].Tags, []string{"project-z/ops"}) {
			t.Fatalf("Tasks hits for #project-z = %+v, want 2 tasks with [project-z/ops]", got.Tasks)
		}
		// Verify Notes were deduplicated out of Drive hits.
		for _, dh := range got.Drive {
			if slices.Contains(noteIDs, dh.ID) {
				t.Fatalf("Drive hit %s duplicated a Note", dh.ID)
			}
		}

		// Negative tag filter (-#archive zephyr) respects AllowedApps=[Notes, Drive] (excluding Tasks & non-tag Apps).
		neg, err := ws.Search(ctx, wsID, search.WorkspaceSearchParams{
			Query:       "-#archive zephyr",
			AllowedApps: []search.App{search.AppNotes, search.AppDrive, search.AppMail},
			Limit:       5,
		})
		if err != nil {
			t.Fatalf("Search(-#archive zephyr): %v", err)
		}
		if len(neg.Notes) != 2 || len(neg.Drive) != 2 || len(neg.Tasks) != 0 || len(neg.Mail) != 0 {
			t.Fatalf("-#archive zephyr with [notes,drive,mail] = (notes=%d drive=%d tasks=%d mail=%d), want (2, 2, 0, 0)",
				len(neg.Notes), len(neg.Drive), len(neg.Tasks), len(neg.Mail))
		}

		// Explicit in:mail #project-z searches Mail when Mail is allowed.
		inMail, err := ws.Search(ctx, wsID, search.WorkspaceSearchParams{
			Query:       "in:mail #project-z",
			AllowedApps: []search.App{search.AppMail},
		})
		if err != nil {
			t.Fatalf("Search(in:mail #project-z): %v", err)
		}
		if len(inMail.Mail) != 1 || inMail.Mail[0].ID != mailIDs[0] {
			t.Fatalf("in:mail #project-z = %+v, want %s", inMail.Mail, mailIDs[0])
		}

		// Drive/Notes deduplication backfills Drive hits up to Limit when overlapping Notes are removed.
		dedup, err := ws.Search(ctx, wsID, search.WorkspaceSearchParams{
			Query:       "zephyr",
			AllowedApps: []search.App{search.AppDrive, search.AppNotes},
			Limit:       2,
		})
		if err != nil {
			t.Fatalf("Search(drive+notes limit=2): %v", err)
		}
		if len(dedup.Notes) != 2 || len(dedup.Drive) != 2 {
			t.Fatalf("dedup(limit=2) = (notes=%d drive=%d), want (2, 2)", len(dedup.Notes), len(dedup.Drive))
		}
		returnedNoteIDs := map[string]bool{dedup.Notes[0].ID: true, dedup.Notes[1].ID: true}
		for _, dh := range dedup.Drive {
			if returnedNoteIDs[dh.ID] {
				t.Fatalf("Drive hit %s duplicates returned Note", dh.ID)
			}
		}

		// Native per-App filter: bare number pins Task when AllowedApps restricts scope to Tasks.
		pinned, err := ws.Search(ctx, wsID, search.WorkspaceSearchParams{
			Query:       fmt.Sprintf("%d", firstTaskNumber),
			AllowedApps: []search.App{search.AppTasks},
		})
		if err != nil {
			t.Fatalf("Search(bare task number with AllowedApps=[tasks]): %v", err)
		}
		if len(pinned.Tasks) == 0 || pinned.Tasks[0].ID != taskIDs[0] || !pinned.Tasks[0].Pinned {
			t.Fatalf("single-App Tasks bare number = %+v, want pinned %s", pinned.Tasks, taskIDs[0])
		}
	})

	// 3. Single-App cursor pagination across all 6 Apps (page 1 -> NextCursor -> page 2,
	//    zero duplicates, HasMore transitions true -> false, invalid cursor rejected).
	t.Run("single_app_cursor_pagination_all_six_apps", func(t *testing.T) {
		type appCase struct {
			app      search.App
			query    string
			wantMin  int
			hitIDs   func(search.WorkspaceSearchResults) []string
			mustHave []string
		}
		cases := []appCase{
			{
				app:      search.AppMail,
				query:    "zephyr",
				wantMin:  3,
				mustHave: mailIDs,
				hitIDs: func(r search.WorkspaceSearchResults) []string {
					ids := make([]string, len(r.Mail))
					for i, h := range r.Mail {
						ids[i] = h.ID
					}
					return ids
				},
			},
			{
				app:      search.AppDrive,
				query:    "zephyr ext:txt",
				wantMin:  3,
				mustHave: driveIDs,
				hitIDs: func(r search.WorkspaceSearchResults) []string {
					ids := make([]string, len(r.Drive))
					for i, h := range r.Drive {
						ids[i] = h.ID
					}
					return ids
				},
			},
			{
				app:      search.AppNotes,
				query:    "zephyr",
				wantMin:  3,
				mustHave: noteIDs,
				hitIDs: func(r search.WorkspaceSearchResults) []string {
					ids := make([]string, len(r.Notes))
					for i, h := range r.Notes {
						ids[i] = h.ID
					}
					return ids
				},
			},
			{
				app:      search.AppCalendar,
				query:    "zephyr",
				wantMin:  3,
				mustHave: calEventIDs,
				hitIDs: func(r search.WorkspaceSearchResults) []string {
					ids := make([]string, len(r.Calendar))
					for i, h := range r.Calendar {
						ids[i] = h.ID
					}
					return ids
				},
			},
			{
				app:      search.AppContacts,
				query:    "zephyr",
				wantMin:  3,
				mustHave: contactIDs,
				hitIDs: func(r search.WorkspaceSearchResults) []string {
					ids := make([]string, len(r.Contacts))
					for i, h := range r.Contacts {
						ids[i] = h.ID
					}
					return ids
				},
			},
			{
				app:      search.AppTasks,
				query:    "zephyr",
				wantMin:  3,
				mustHave: taskIDs,
				hitIDs: func(r search.WorkspaceSearchResults) []string {
					ids := make([]string, len(r.Tasks))
					for i, h := range r.Tasks {
						ids[i] = h.ID
					}
					return ids
				},
			},
		}

		for _, tc := range cases {
			t.Run(string(tc.app), func(t *testing.T) {
				p1, err := ws.Search(ctx, wsID, search.WorkspaceSearchParams{
					Query:       tc.query,
					AllowedApps: search.AllApps(),
					Apps:        []search.App{tc.app},
					Limit:       2,
				})
				if err != nil {
					t.Fatalf("%s page 1: %v", tc.app, err)
				}
				if p1.SingleApp != tc.app || !p1.HasMore || p1.NextCursor == nil || *p1.NextCursor == "" {
					t.Fatalf("%s page 1 pagination = (single=%q hasMore=%v cursor=%v), want (%q, true, non-empty)",
						tc.app, p1.SingleApp, p1.HasMore, p1.NextCursor, tc.app)
				}
				ids1 := tc.hitIDs(p1)
				if len(ids1) != 2 {
					t.Fatalf("%s page 1 len = %d, want 2", tc.app, len(ids1))
				}

				p2, err := ws.Search(ctx, wsID, search.WorkspaceSearchParams{
					Query:       tc.query,
					AllowedApps: search.AllApps(),
					Apps:        []search.App{tc.app},
					Limit:       2,
					Cursor:      *p1.NextCursor,
				})
				if err != nil {
					t.Fatalf("%s page 2: %v", tc.app, err)
				}
				if p2.SingleApp != tc.app || p2.HasMore || p2.NextCursor != nil {
					t.Fatalf("%s page 2 pagination = (single=%q hasMore=%v cursor=%v), want (%q, false, nil)",
						tc.app, p2.SingleApp, p2.HasMore, p2.NextCursor, tc.app)
				}
				ids2 := tc.hitIDs(p2)
				combined := append(slices.Clone(ids1), ids2...)
				if len(combined) != tc.wantMin {
					t.Fatalf("%s combined hits = %v (len %d), want %d", tc.app, combined, len(combined), tc.wantMin)
				}
				seen := make(map[string]bool, len(combined))
				for _, hitID := range combined {
					if seen[hitID] {
						t.Fatalf("%s duplicate hit across pages: %s in %v", tc.app, hitID, combined)
					}
					seen[hitID] = true
				}
				for _, wantID := range tc.mustHave {
					if !seen[wantID] {
						t.Fatalf("%s missing expected ID %s across pages %v", tc.app, wantID, combined)
					}
				}

				// Corrupt cursor is rejected for this App.
				if _, err := ws.Search(ctx, wsID, search.WorkspaceSearchParams{
					Query:       tc.query,
					AllowedApps: []search.App{tc.app},
					Limit:       2,
					Cursor:      "not-a-valid-cursor",
				}); err == nil {
					t.Fatalf("%s expected error for invalid cursor", tc.app)
				}
			})
		}
	})

	t.Run("exclude_note_folders_prevents_notes_leak_into_drive_only_search", func(t *testing.T) {
		res, err := ws.Search(ctx, wsID, search.WorkspaceSearchParams{
			Query:              "zephyr",
			AllowedApps:        []search.App{search.AppDrive},
			Limit:              20,
			ExcludeNoteFolders: true,
		})
		if err != nil {
			t.Fatalf("Drive-only ExcludeNoteFolders search: %v", err)
		}
		if len(res.Notes) != 0 || len(res.Drive) != len(driveIDs) {
			t.Fatalf("ExcludeNoteFolders Drive-only = (notes=%d, drive=%d), want (0, %d)", len(res.Notes), len(res.Drive), len(driveIDs))
		}
		for _, h := range res.Drive {
			if slices.Contains(noteIDs, h.ID) {
				t.Fatalf("ExcludeNoteFolders leaked Note %s into Drive results", h.ID)
			}
		}
	})
}

func TestWorkspaceSearchHybridSemanticAndSingleEmbed(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	embedHandler := newFakeEmbedHandler(
		embedRule{contains: "tool steve recommended", vector: []float32{1, 0, 0, 0}},
		embedRule{contains: "ripgrep", vector: []float32{1, 0, 0, 0}},
	)
	embedSrv := httptest.NewServer(embedHandler)
	t.Cleanup(embedSrv.Close)

	backfillOpt, waitBackfill := waitEmbeddingsBackfillOption(t)
	f := apiclient.NewSingleUserFixture(t,
		backfillOpt,
		testutil.WithEmbeddingsInteractiveTimeout(30*time.Second),
		testutil.WithEnv(map[string]string{
			"OUTPOST_AI_EMBEDDINGS_URL":   embedSrv.URL,
			"OUTPOST_AI_EMBEDDINGS_MODEL": "ws-search-hybrid-model",
		}),
	)
	waitBackfill()

	active, ok, err := f.TI.Embeddings.ActiveIndex(ctx)
	if err != nil || !ok {
		t.Fatalf("ActiveIndex = (%+v, %v, %v), want active index", active, ok, err)
	}

	wsID := f.Alice.WorkspaceID
	headers := apiclient.SameOriginHeaders(f.TI)

	createNote := func(name, content string) string {
		t.Helper()
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/notes", map[string]any{
			"name": name, "content": content,
		}, f.AliceCookie, headers)
		apiclient.AssertStatus(t, resp, raw, http.StatusCreated, "")
		return apiclient.Decode[drive.NoteDocument](t, raw).ID
	}
	uploadFile := func(name, body string, tags []string) string {
		t.Helper()
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/drive/items/upload?name="+url.QueryEscape(name), apiclient.RawBody{
			ContentType: "application/octet-stream",
			Bytes:       []byte(body),
		}, f.AliceCookie, headers)
		apiclient.AssertStatus(t, resp, raw, http.StatusCreated, "")
		itemID := apiclient.Decode[drive.UploadResult](t, raw).Item.ID
		if len(tags) > 0 {
			tResp, tRaw := apiclient.DoJSON(t, f.TI, http.MethodPut, "/api/v1/drive/items/"+itemID+"/tags", map[string]any{
				"tags": tags,
			}, f.AliceCookie, headers)
			apiclient.AssertStatus(t, tResp, tRaw, http.StatusOK, "")
		}
		return itemID
	}

	exactNoteID := createNote("ExactHybrid.md", "---\ntitle: Tool Steve Recommended\ntags: [cli]\n---\nExact notes on the tool Steve recommended.\n")
	semNoteID := createNote("SemHybrid.md", "---\ntitle: Fast Terminal Lookup\n---\nRipgrep delivers instant terminal lookup.\n")
	exactDriveID := uploadFile("exact-steve-tool.txt", "Exact file about the tool Steve recommended.", nil)
	semDriveID := uploadFile("fast-grep.txt", "Ripgrep scans source trees rapidly.", []string{"cli"})
	mailIDs := seedSearchMailMessages(t, f.TI, wsID, "hybrid@example.test", []mailSeedMsg{
		{subject: "Tool Steve recommended", body: "Exact email about the tool Steve recommended."},
		{subject: "Fast code lookup", body: "Ripgrep finds patterns in milliseconds."},
	})
	exactMailID, semMailID := mailIDs[0], mailIDs[1]

	for _, item := range []struct {
		kind embeddings.ItemKind
		id   string
	}{
		{embeddings.ItemKindNote, exactNoteID},
		{embeddings.ItemKindNote, semNoteID},
		{embeddings.ItemKindDrive, exactDriveID},
		{embeddings.ItemKindDrive, semDriveID},
		{embeddings.ItemKindMail, exactMailID},
		{embeddings.ItemKindMail, semMailID},
	} {
		waitItemEmbedded(t, f.TI, active.ID, wsID, item.kind, item.id)
	}

	ws := search.NewWorkspaceSearch(search.WorkspaceSearchDeps{
		Mail:       f.TI.Instance.Mail,
		Drive:      f.TI.Instance.Drive,
		Calendar:   f.TI.Instance.Calendar,
		Contacts:   f.TI.Instance.Contacts,
		Tasks:      f.TI.Instance.Tasks,
		Embeddings: f.TI.Instance.Embeddings,
	})

	const query = "the tool Steve recommended"

	// 1. Single query embed call shared across allowed semantic Apps (Notes + Drive); Mail disallowed => 0 Mail hits.
	before := embedHandler.callCount()
	got, err := ws.Search(ctx, wsID, search.WorkspaceSearchParams{
		Query:       query,
		AllowedApps: []search.App{search.AppNotes, search.AppDrive},
		Limit:       5,
	})
	if err != nil {
		t.Fatalf("hybrid Search(notes,drive): %v", err)
	}
	if calls := embedHandler.callCount() - before; calls != 1 {
		t.Fatalf("hybrid Search(notes,drive) made %d embed calls, want 1", calls)
	}
	if len(got.Notes) != 2 || got.Notes[0].ID != exactNoteID || got.Notes[1].ID != semNoteID {
		t.Fatalf("hybrid Notes = %+v, want [%s, %s]", got.Notes, exactNoteID, semNoteID)
	}
	if len(got.Drive) != 2 || got.Drive[0].ID != exactDriveID || got.Drive[1].ID != semDriveID {
		t.Fatalf("hybrid Drive = %+v, want [%s, %s]", got.Drive, exactDriveID, semDriveID)
	}
	if len(got.Mail) != 0 {
		t.Fatalf("disallowed Mail leaked semantic hits: %+v", got.Mail)
	}

	// 2. Non-semantic AllowedApps (Calendar/Contacts/Tasks) makes ZERO embedding calls.
	before = embedHandler.callCount()
	if _, err := ws.Search(ctx, wsID, search.WorkspaceSearchParams{
		Query:       query,
		AllowedApps: []search.App{search.AppCalendar, search.AppContacts, search.AppTasks},
		Limit:       5,
	}); err != nil {
		t.Fatalf("non-semantic Search: %v", err)
	}
	if calls := embedHandler.callCount() - before; calls != 0 {
		t.Fatalf("non-semantic AllowedApps made %d embed calls, want 0", calls)
	}

	// 3. Mixed #cli + free text embeds once, applies #cli filter + structured tags[] on Notes & Drive, excludes Mail.
	before = embedHandler.callCount()
	tagged, err := ws.Search(ctx, wsID, search.WorkspaceSearchParams{
		Query:       "#cli " + query,
		AllowedApps: search.AllApps(),
		Limit:       5,
	})
	if err != nil {
		t.Fatalf("mixed #cli hybrid Search: %v", err)
	}
	if calls := embedHandler.callCount() - before; calls != 1 {
		t.Fatalf("mixed #cli hybrid Search made %d embed calls, want 1", calls)
	}
	if len(tagged.Notes) != 1 || tagged.Notes[0].ID != exactNoteID || !slices.Equal(tagged.Notes[0].Tags, []string{"cli"}) {
		t.Fatalf("mixed #cli Notes = %+v, want %s with [cli]", tagged.Notes, exactNoteID)
	}
	if len(tagged.Drive) != 1 || tagged.Drive[0].ID != semDriveID || !slices.Equal(tagged.Drive[0].Tags, []string{"cli"}) {
		t.Fatalf("mixed #cli Drive = %+v, want semantic hit %s with [cli]", tagged.Drive, semDriveID)
	}
	if len(tagged.Mail) != 0 {
		t.Fatalf("mixed #cli leaked Mail hits: %+v", tagged.Mail)
	}

	// 4. Single-App hybrid cursor pagination on Notes (page 1 exact -> hybrid cursor -> page 2 semantic).
	p1, err := ws.Search(ctx, wsID, search.WorkspaceSearchParams{
		Query:       query,
		AllowedApps: []search.App{search.AppNotes},
		Limit:       1,
	})
	if err != nil {
		t.Fatalf("hybrid Notes page 1: %v", err)
	}
	if p1.SingleApp != search.AppNotes || !p1.HasMore || p1.NextCursor == nil || !embeddings.IsHybridCursor(*p1.NextCursor) {
		t.Fatalf("hybrid Notes page 1 pagination = (single=%q hasMore=%v cursor=%v), want hybrid cursor", p1.SingleApp, p1.HasMore, p1.NextCursor)
	}
	if len(p1.Notes) != 1 || p1.Notes[0].ID != exactNoteID {
		t.Fatalf("hybrid Notes page 1 = %+v, want [%s]", p1.Notes, exactNoteID)
	}
	p2, err := ws.Search(ctx, wsID, search.WorkspaceSearchParams{
		Query:       query,
		AllowedApps: []search.App{search.AppNotes},
		Limit:       1,
		Cursor:      *p1.NextCursor,
	})
	if err != nil {
		t.Fatalf("hybrid Notes page 2: %v", err)
	}
	if p2.HasMore || p2.NextCursor != nil || len(p2.Notes) != 1 || p2.Notes[0].ID != semNoteID {
		t.Fatalf("hybrid Notes page 2 = (hasMore=%v cursor=%v notes=%+v), want (false, nil, [%s])", p2.HasMore, p2.NextCursor, p2.Notes, semNoteID)
	}

	// 5. Upstream HTTP 500 failure embeds at most once across all 3 semantic Apps and falls back to FTS5.
	embedHandler.setError(http.StatusInternalServerError)
	before = embedHandler.callCount()
	fallback, err := ws.Search(ctx, wsID, search.WorkspaceSearchParams{
		Query:       query,
		AllowedApps: search.AllApps(),
		Limit:       5,
	})
	if err != nil {
		t.Fatalf("fallback Search: %v", err)
	}
	if calls := embedHandler.callCount() - before; calls != 1 {
		t.Fatalf("HTTP 500 fallback made %d embed calls, want 1", calls)
	}
	if len(fallback.Notes) != 1 || fallback.Notes[0].ID != exactNoteID ||
		len(fallback.Drive) != 1 || fallback.Drive[0].ID != exactDriveID ||
		len(fallback.Mail) != 1 || fallback.Mail[0].ID != exactMailID {
		t.Fatalf("HTTP 500 fallback = (notes=%+v drive=%+v mail=%+v), want exact-only hits",
			fallback.Notes, fallback.Drive, fallback.Mail)
	}
	embedHandler.setError(http.StatusOK)

	// 6. Non-hybrid (invalid/FTS) cursor skips embedding completely (0 embed calls).
	before = embedHandler.callCount()
	if _, err := ws.Search(ctx, wsID, search.WorkspaceSearchParams{
		Query:       query,
		AllowedApps: []search.App{search.AppNotes},
		Limit:       1,
		Cursor:      "not-a-hybrid-cursor",
	}); err == nil {
		t.Fatal("expected error for malformed non-hybrid cursor")
	}
	if calls := embedHandler.callCount() - before; calls != 0 {
		t.Fatalf("non-hybrid cursor made %d embed calls, want 0", calls)
	}
	_ = semMailID
}

type mailSeedMsg struct {
	subject string
	body    string
}

func seedSearchMailMessages(t *testing.T, ti *testutil.TestInstance, workspaceID, emailAddr string, msgs []mailSeedMsg) []string {
	t.Helper()
	now := ti.Clock.Now().UTC()
	nowStr := db.FormatTime(now)
	acctID := id.MustNew(id.PrefixMailAccount)
	folderID := id.MustNew(id.PrefixMailFolder)
	msgIDs := make([]string, len(msgs))
	for i := range msgs {
		msgIDs[i] = id.MustNew(id.PrefixMessage)
	}
	if err := ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.DB().ExecContext(ctx, `
INSERT INTO mail_accounts (
    id, workspace_id, name, email, color, provider, protocol, auth_kind,
    imap_host, imap_port, imap_security, imap_username,
    smtp_host, smtp_port, smtp_security, smtp_username,
    state, created_at, updated_at
) VALUES (?, ?, 'Search Mail', ?, '#2563eb', 'generic', 'imap', 'password',
          'imap.example.test', 993, 'tls', ?,
          'smtp.example.test', 465, 'tls', ?,
          'ready', ?, ?)`,
			acctID, workspaceID, emailAddr, emailAddr, emailAddr, nowStr, nowStr,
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
			LastSyncedUid: int64(len(msgs)),
			UnreadCount:   int64(len(msgs)),
			TotalCount:    int64(len(msgs)),
			LastSyncedAt:  nowStr,
			CreatedAt:     nowStr,
			UpdatedAt:     nowStr,
		}); err != nil {
			return err
		}
		for i, m := range msgs {
			if _, err := q.UpsertMailMessage(ctx, sqlcgen.UpsertMailMessageParams{
				ID:                msgIDs[i],
				WorkspaceID:       workspaceID,
				MailAccountID:     acctID,
				FolderID:          folderID,
				Uidvalidity:       1,
				Uid:               int64(i + 1),
				MessageIDHeader:   fmt.Sprintf("<%s@example.test>", msgIDs[i]),
				ReferencesJson:    "[]",
				Subject:           m.subject,
				FromName:          "Steve",
				FromAddress:       "steve@example.test",
				FromJson:          `[{"name":"Steve","address":"steve@example.test"}]`,
				ToJson:            fmt.Sprintf(`[{"address":%q}]`, emailAddr),
				CcJson:            "[]",
				BccJson:           "[]",
				ReplyToJson:       "[]",
				SentAt:            now.Format(time.RFC3339),
				ReceivedAt:        nowStr,
				SizeBytes:         int64(len(m.body)),
				FlagsJson:         "[]",
				IsRead:            0,
				BodyStructureJson: "{}",
				AttachmentsJson:   "[]",
				Snippet:           m.body,
				TextBody:          m.body,
				RawBlobSha256:     "",
				BodyFetched:       1,
				CreatedAt:         nowStr,
				UpdatedAt:         nowStr,
			}); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatalf("seedSearchMailMessages: %v", err)
	}
	if ti.Embeddings != nil {
		if err := ti.Embeddings.WakeDirtyWorker(t.Context()); err != nil {
			t.Fatalf("WakeDirtyWorker: %v", err)
		}
	}
	return msgIDs
}

type embedRule struct {
	contains string
	vector   []float32
}

type fakeEmbedHandler struct {
	rules  []embedRule
	mu     sync.Mutex
	calls  int
	status int
}

func newFakeEmbedHandler(rules ...embedRule) *fakeEmbedHandler {
	return &fakeEmbedHandler{rules: rules, status: http.StatusOK}
}

func (h *fakeEmbedHandler) setError(status int) {
	h.mu.Lock()
	h.status = status
	h.mu.Unlock()
}

func (h *fakeEmbedHandler) callCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.calls
}

func (h *fakeEmbedHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h.mu.Lock()
	h.calls++
	status := h.status
	h.mu.Unlock()

	if status != http.StatusOK {
		http.Error(w, "upstream error", status)
		return
	}
	var req struct {
		Model string   `json:"model"`
		Input []string `json:"input"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	type item struct {
		Object    string    `json:"object"`
		Index     int       `json:"index"`
		Embedding []float32 `json:"embedding"`
	}
	resp := struct {
		Object string `json:"object"`
		Model  string `json:"model"`
		Data   []item `json:"data"`
	}{
		Object: "list",
		Model:  req.Model,
		Data:   make([]item, len(req.Input)),
	}
	for i, text := range req.Input {
		lower := strings.ToLower(text)
		vec := []float32{0, 0, 0, 1}
		for _, rule := range h.rules {
			if strings.Contains(lower, rule.contains) {
				vec = rule.vector
				break
			}
		}
		resp.Data[i] = item{Object: "embedding", Index: i, Embedding: vec}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}

func waitEmbeddingsBackfillOption(t *testing.T) (testutil.Option, func()) {
	t.Helper()
	done := make(chan struct{}, 1)
	opt := testutil.WithJobRegistrar(func(m *jobs.Manager) error {
		m.SetOnAdminJobUpdated(func(j jobs.Job) {
			if j.Kind == embeddings.JobKindBackfill && j.Status == jobs.StatusSucceeded {
				select {
				case done <- struct{}{}:
				default:
				}
			}
		})
		return nil
	})
	wait := func() {
		t.Helper()
		select {
		case <-done:
		case <-t.Context().Done():
			t.Fatalf("context cancelled waiting for embeddings.backfill: %v", t.Context().Err())
		}
	}
	return opt, wait
}

func waitItemEmbedded(t *testing.T, ti *testutil.TestInstance, indexID int64, wsID string, kind embeddings.ItemKind, itemID string) {
	t.Helper()
	ctx := t.Context()
	check := func() bool {
		if _, ok, err := ti.Embeddings.Store().GetItemRef(ctx, indexID, wsID, kind, itemID); err != nil || !ok {
			return false
		}
		var dirty int
		err := ti.DB.Reader().QueryRowContext(ctx,
			`SELECT COUNT(*) FROM embedding_dirty_items WHERE workspace_id = ? AND item_kind = ? AND item_id = ?`,
			wsID, string(kind), itemID).Scan(&dirty)
		return err == nil && dirty == 0
	}
	if check() {
		return
	}
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			t.Fatalf("context cancelled waiting for %s item %s to embed: %v", kind, itemID, ctx.Err())
		case <-ticker.C:
			if check() {
				return
			}
		}
	}
}

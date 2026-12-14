package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/search"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
)

type staticTestAuth struct {
	principal *authctx.Principal
}

func (a staticTestAuth) Authenticate(_ context.Context, _ *http.Request) (*authctx.Principal, error) {
	if a.principal == nil {
		return nil, authctx.ErrUnauthenticated
	}
	return a.principal, nil
}

func TestParseWorkspaceSearchKinds(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name      string
		raw       string
		wantApps  []search.App
		wantLimit int
		wantErr   bool
	}{
		{name: "empty", raw: "", wantApps: nil, wantLimit: 5},
		{name: "whitespace", raw: "   ", wantApps: nil, wantLimit: 5},
		{name: "single_note", raw: "note", wantApps: []search.App{search.AppNotes}, wantLimit: 20},
		{name: "single_deduplicated", raw: "task, TASK ", wantApps: []search.App{search.AppTasks}, wantLimit: 20},
		{name: "multi_all_six", raw: "note,file,event,email,contact,task", wantApps: []search.App{
			search.AppNotes, search.AppDrive, search.AppCalendar, search.AppMail, search.AppContacts, search.AppTasks,
		}, wantLimit: 10},
		{name: "unknown_kind", raw: "bogus", wantErr: true},
		{name: "trailing_comma", raw: "task,", wantErr: true},
		{name: "plural_rejected", raw: "note,tasks", wantErr: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			gotApps, gotLimit, err := parseWorkspaceSearchKinds(tc.raw)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("parseWorkspaceSearchKinds(%q) = (%v, %d, nil), want error", tc.raw, gotApps, gotLimit)
				}
				var prob *Problem
				if !errors.As(err, &prob) || prob.Status != http.StatusUnprocessableEntity || prob.Code != "validation_failed" {
					t.Fatalf("parseWorkspaceSearchKinds(%q) err = %v, want 422 validation_failed", tc.raw, err)
				}
				return
			}
			if err != nil {
				t.Fatalf("parseWorkspaceSearchKinds(%q) unexpected err: %v", tc.raw, err)
			}
			if gotLimit != tc.wantLimit || !slices.Equal(gotApps, tc.wantApps) {
				t.Fatalf("parseWorkspaceSearchKinds(%q) = (%v, %d), want (%v, %d)", tc.raw, gotApps, gotLimit, tc.wantApps, tc.wantLimit)
			}
		})
	}
}

func TestWorkspaceSearchHTTPValidationAndUnavailableMapping(t *testing.T) {
	t.Parallel()

	router, err := NewRouter(Dependencies{
		Authenticator: func() authctx.Authenticator {
			return staticTestAuth{principal: &authctx.Principal{
				UserID:      "usr_01965f00-0000-7000-8000-000000000001",
				WorkspaceID: "ws_01965f00-0000-7000-8000-000000000001",
				AuthKind:    authctx.AuthKindSession,
			}}
		},
	})
	if err != nil {
		t.Fatalf("NewRouter: %v", err)
	}

	doReq := func(rawURL string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, rawURL, nil)
		rec := httptest.NewRecorder()
		router.Handler.ServeHTTP(rec, req)
		return rec
	}

	// Blank and disjoint queries return 200 with non-null empty arrays and private no-store cache header.
	for _, path := range []string{
		"/api/v1/search?q=",
		"/api/v1/search?q=in:notes",
		"/api/v1/search?q=tasks:budget&kinds=note",
	} {
		rec := doReq(path)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s = %d, want 200: %s", path, rec.Code, rec.Body.String())
		}
		if got := rec.Header().Get("Cache-Control"); got != "private, no-store" {
			t.Fatalf("GET %s Cache-Control = %q, want private, no-store", path, got)
		}
		var body map[string][]any
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("GET %s decode: %v", path, err)
		}
		for _, key := range []string{"calendar", "contacts", "drive", "mail", "notes", "tasks"} {
			if body[key] == nil || len(body[key]) != 0 {
				t.Fatalf("GET %s body[%q] = %#v, want empty non-nil slice", path, key, body[key])
			}
		}
	}

	// Limit bounds per scope (5 without kinds, 10 multi-kind, 20 single-kind) return 422.
	for _, path := range []string{
		"/api/v1/search?q=test&limit=6",
		"/api/v1/search?q=test&kinds=note,task&limit=11",
		"/api/v1/search?q=test&kinds=unknown",
	} {
		rec := doReq(path)
		if rec.Code != http.StatusUnprocessableEntity {
			t.Fatalf("GET %s = %d, want 422: %s", path, rec.Code, rec.Body.String())
		}
	}

	// Per-App service unavailability maps cleanly to 503 with the expected code and detail.
	for _, tc := range []struct {
		path       string
		wantCode   string
		wantDetail string
	}{
		{path: "/api/v1/search?q=mail:test", wantCode: "service_unavailable", wantDetail: "Email is unavailable"},
		{path: "/api/v1/search?q=tasks:test", wantCode: "service_unavailable", wantDetail: "Tasks is unavailable"},
		{path: "/api/v1/search?q=drive:test", wantCode: "storage_unavailable", wantDetail: "Drive storage is unavailable"},
		{path: "/api/v1/search?q=notes:test", wantCode: "storage_unavailable", wantDetail: "Drive storage is unavailable"},
		{path: "/api/v1/search?q=calendar:test", wantCode: "service_unavailable", wantDetail: "Calendar storage unavailable."},
		{path: "/api/v1/search?q=contacts:test", wantCode: "service_unavailable", wantDetail: "Storage unavailable"},
		{path: "/api/v1/search?q=test", wantCode: "storage_unavailable", wantDetail: "Drive storage is unavailable"},
	} {
		rec := doReq(tc.path)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("GET %s = %d, want 503: %s", tc.path, rec.Code, rec.Body.String())
		}
		var body struct {
			Code   string `json:"code"`
			Detail string `json:"detail"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("GET %s decode problem: %v", tc.path, err)
		}
		if body.Code != tc.wantCode || body.Detail != tc.wantDetail {
			t.Fatalf("GET %s problem = (%q, %q), want (%q, %q)", tc.path, body.Code, body.Detail, tc.wantCode, tc.wantDetail)
		}
	}
}

func TestMapWorkspaceSearchErrorPerApp(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	deps := Dependencies{}

	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
		wantDetail string
	}{
		{
			name:       "mail_invalid_search",
			err:        &search.AppError{App: search.AppMail, Err: mail.ErrInvalidSearch},
			wantStatus: http.StatusUnprocessableEntity,
			wantCode:   "validation_failed",
			wantDetail: "Invalid Email search",
		},
		{
			name:       "tasks_validation",
			err:        &search.AppError{App: search.AppTasks, Err: tasks.ErrValidation},
			wantStatus: http.StatusUnprocessableEntity,
			wantCode:   "validation_failed",
		},
		{
			name:       "drive_invalid_search",
			err:        &search.AppError{App: search.AppDrive, Err: drive.ErrInvalidSearch},
			wantStatus: http.StatusUnprocessableEntity,
			wantCode:   "invalid_drive_search",
		},
		{
			name:       "notes_invalid_tag",
			err:        &search.AppError{App: search.AppNotes, Err: drive.ErrInvalidNoteTag},
			wantStatus: http.StatusUnprocessableEntity,
			wantCode:   "invalid_note_tag",
		},
		{
			name:       "mail_unavailable",
			err:        &search.AppError{App: search.AppMail, Err: search.ErrServiceUnavailable},
			wantStatus: http.StatusServiceUnavailable,
			wantCode:   "service_unavailable",
			wantDetail: "Email is unavailable",
		},
		{
			name:       "tasks_unavailable",
			err:        &search.AppError{App: search.AppTasks, Err: search.ErrServiceUnavailable},
			wantStatus: http.StatusServiceUnavailable,
			wantCode:   "service_unavailable",
			wantDetail: "Tasks is unavailable",
		},
		{
			name:       "calendar_unavailable",
			err:        &search.AppError{App: search.AppCalendar, Err: search.ErrServiceUnavailable},
			wantStatus: http.StatusServiceUnavailable,
			wantCode:   "service_unavailable",
			wantDetail: "Calendar storage unavailable.",
		},
		{
			name:       "contacts_unavailable",
			err:        &search.AppError{App: search.AppContacts, Err: search.ErrServiceUnavailable},
			wantStatus: http.StatusServiceUnavailable,
			wantCode:   "service_unavailable",
			wantDetail: "Storage unavailable",
		},
		{
			name:       "all_unavailable",
			err:        &search.AppError{Err: search.ErrServiceUnavailable},
			wantStatus: http.StatusServiceUnavailable,
			wantCode:   "service_unavailable",
			wantDetail: "search services unavailable",
		},
		{
			name:       "invalid_app_validation",
			err:        search.ErrInvalidApp,
			wantStatus: http.StatusUnprocessableEntity,
			wantCode:   "validation_failed",
		},
		{
			name:       "invalid_limit_validation",
			err:        search.ErrInvalidLimit,
			wantStatus: http.StatusUnprocessableEntity,
			wantCode:   "validation_failed",
		},
		{
			name:       "cursor_requires_single_app",
			err:        search.ErrCursorRequiresSingleApp,
			wantStatus: http.StatusUnprocessableEntity,
			wantCode:   "validation_failed",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			mapped := mapWorkspaceSearchError(ctx, deps, tc.err)
			var prob *Problem
			if !errors.As(mapped, &prob) {
				t.Fatalf("mapWorkspaceSearchError(%v) = %T (%v), want *Problem", tc.err, mapped, mapped)
			}
			if prob.Status != tc.wantStatus || prob.Code != tc.wantCode {
				t.Fatalf("mapWorkspaceSearchError(%v) = (%d, %q), want (%d, %q)", tc.err, prob.Status, prob.Code, tc.wantStatus, tc.wantCode)
			}
			if tc.wantDetail != "" && prob.Detail != tc.wantDetail {
				t.Fatalf("mapWorkspaceSearchError(%v) detail = %q, want %q", tc.err, prob.Detail, tc.wantDetail)
			}
		})
	}
}

package app_test

import (
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/tasks"
)

// Cross-Workspace isolation cases for Tasks Archive, Trash, and Archive-Done routes.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, tasksAPIPath + "/{id}/archive"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				created := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice archivable"})
				return isolationTarget{
					id: created.ID,
					assertUnchanged: func(t *testing.T) {
						t.Helper()
						got := getTaskHTTP(t, f, f.aliceCookie, created.ID)
						if got.ArchivedAt != nil {
							t.Fatalf("denied archive modified Alice's task")
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPost, tasksAPIPath + "/{id}/unarchive"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				created := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice archived"})
				resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+created.ID+"/archive", nil, f.aliceCookie, sameOriginHeaders(f.ti))
				assertAccountStatus(t, resp, body, http.StatusOK, "")
				return isolationTarget{
					id: created.ID,
					assertUnchanged: func(t *testing.T) {
						t.Helper()
						got := getTaskHTTP(t, f, f.aliceCookie, created.ID)
						if got.ArchivedAt == nil {
							t.Fatalf("denied unarchive modified Alice's task")
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPost, tasksAPIPath + "/{id}/restore"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				created := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice trashed"})
				resp, body := doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+created.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
				assertAccountStatus(t, resp, body, http.StatusNoContent, "")
				return isolationTarget{
					id: created.ID,
					assertUnchanged: func(t *testing.T) {
						t.Helper()
						got := getTaskHTTP(t, f, f.aliceCookie, created.ID)
						if got.DeletedAt == nil {
							t.Fatalf("denied restore modified Alice's trashed task")
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodDelete, tasksAPIPath + "/{id}/permanent"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				created := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice permanent delete target"})
				resp, body := doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+created.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
				assertAccountStatus(t, resp, body, http.StatusNoContent, "")
				return isolationTarget{
					id: created.ID,
					assertUnchanged: func(t *testing.T) {
						t.Helper()
						got := getTaskHTTP(t, f, f.aliceCookie, created.ID)
						if got.DeletedAt == nil {
							t.Fatalf("denied permanent delete modified Alice's trashed task")
						}
					},
				}
			},
			allowed: http.StatusNoContent,
		},
		{http.MethodPost, taskColumnsAPIPath + "/{id}/archive-done"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				cols := listTaskColumnsHTTP(t, f, f.aliceCookie)
				doneID := cols[3].ID
				created := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice done card"})
				resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+created.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
				assertAccountStatus(t, resp, body, http.StatusOK, "")
				return isolationTarget{
					id: doneID,
					assertUnchanged: func(t *testing.T) {
						t.Helper()
						got := getTaskHTTP(t, f, f.aliceCookie, created.ID)
						if got.ArchivedAt != nil {
							t.Fatalf("denied archive-done archived Alice's done task")
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
	})
}

// TestTasksLifecycleCrossWorkspaceIsolation verifies non-ID lifecycle endpoints
// (empty trash, view=archive, view=trash) and bulk archive/delete strictly
// isolate Workspaces and never touch another User's archived or trashed tasks.
func TestTasksLifecycleCrossWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	aliceArchived := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice private archive"})
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+aliceArchived.ID+"/archive", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	aliceTrashed := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice private trash"})
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+aliceTrashed.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	bobActive := createTaskHTTP(t, f, f.bobCookie, map[string]any{"title": "Bob active"})

	// Bob & Admin never see Alice's archived or trashed tasks in view=archive / view=trash.
	for _, cookie := range []*http.Cookie{f.bobCookie, f.adminCookie} {
		for _, view := range []string{"archive", "trash"} {
			resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view="+view, nil, cookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			page := decodeIsolation[tasks.TaskPageResult](t, body)
			if len(page.Items) != 0 {
				t.Fatalf("view=%s leaked items to other workspace: %+v", view, page.Items)
			}
			wantRetention := 0
			if view == "trash" {
				wantRetention = tasks.TrashRetentionDays
			}
			if page.RetentionDays != wantRetention {
				t.Fatalf("view=%s retention_days = %d, want %d", view, page.RetentionDays, wantRetention)
			}
		}
	}

	// Bob emptying Trash does not delete Alice's trashed task.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/trash/empty", nil, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	bobEmpty := decodeIsolation[tasks.EmptyTrashResult](t, body)
	if bobEmpty.DeletedCount != 0 {
		t.Fatalf("Bob empty trash deleted %d tasks, want 0", bobEmpty.DeletedCount)
	}
	if got := getTaskHTTP(t, f, f.aliceCookie, aliceTrashed.ID); got.DeletedAt == nil {
		t.Fatalf("Bob empty trash modified Alice's trashed task: %+v", got)
	}

	// Bulk archive and bulk delete mixing Bob's task + Alice's task fail with 404 atomically.
	for _, action := range []string{"archive", "delete"} {
		resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", map[string]any{
			"action":   action,
			"task_ids": []string{bobActive.ID, aliceArchived.ID},
		}, f.bobCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
		gotBob := getTaskHTTP(t, f, f.bobCookie, bobActive.ID)
		if gotBob.ArchivedAt != nil || gotBob.DeletedAt != nil {
			t.Fatalf("failed cross-workspace bulk %s modified Bob's task: %+v", action, gotBob)
		}
	}
}

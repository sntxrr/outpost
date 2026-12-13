package app_test

import (
	"net/http"
	"net/url"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
)

// Cross-Workspace isolation case for GET /api/v1/tasks/search.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodGet, tasksSearchPath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				cols := listTaskColumnsHTTP(t, f, f.aliceCookie)
				createTaskHTTP(t, f, f.aliceCookie, map[string]any{
					"title":     "Alice scoped column search task",
					"column_id": cols[0].ID,
				})
				return isolationTarget{
					id:    cols[0].ID,
					query: url.Values{"q": {"scoped"}},
				}
			},
			queryID: "column_id",
			allowed: http.StatusOK,
		},
	})
}

func TestTasksSearchCrossWorkspaceZeroLeakage(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	aliceCols := listTaskColumnsHTTP(t, f, f.aliceCookie)
	aliceTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":       "Quartz alicesecret ledger",
		"description": "Private alice detail",
		"column_id":   aliceCols[0].ID,
		"tags":        []string{"shared", "aliceonly"},
	})
	bobTask := createTaskHTTP(t, f, f.bobCookie, map[string]any{
		"title":       "Quartz bobsecret ledger",
		"description": "Private bob detail",
		"tags":        []string{"shared", "bobonly"},
	})
	adminTask := createTaskHTTP(t, f, f.adminCookie, map[string]any{
		"title":       "Quartz adminsecret ledger",
		"description": "Private admin detail",
		"tags":        []string{"shared", "adminonly"},
	})

	status, tokens := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.bobCookie, "workspace:read"))
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("OAuth token exchange status %d", status)
	}

	// Each caller sees only their own T-01, their own "quartz" hits, and their own #shared tags[].
	for _, caller := range []struct {
		name    string
		cookie  *http.Cookie
		headers map[string]string
		wantID  string
		wantTag string
	}{
		{"Alice session", f.aliceCookie, nil, aliceTask.ID, "aliceonly"},
		{"Bob session", f.bobCookie, nil, bobTask.ID, "bobonly"},
		{"Bob Bearer", nil, bearer(tokens.Access), bobTask.ID, "bobonly"},
		{"Admin session", f.adminCookie, nil, adminTask.ID, "adminonly"},
	} {
		t.Run(caller.name, func(t *testing.T) {
			for _, q := range []string{"quartz", "T-01", "1", "#shared"} {
				params := url.Values{"q": {q}, "workspace_id": {f.alice.WorkspaceID}}
				resp, body := doJSONReq(t, f.ti, http.MethodGet, tasksSearchPath+"?"+params.Encode(), nil, caller.cookie, caller.headers)
				assertAccountStatus(t, resp, body, http.StatusOK, "")
				res := decodeIsolation[tasks.TaskSearchResults](t, body)
				if res.TotalCount != 1 || len(res.Items) != 1 || res.Items[0].ID != caller.wantID {
					t.Fatalf("tasks search %q = %+v, want only %s", q, res, caller.wantID)
				}
				if len(res.Items[0].Tags) != 2 || (res.Items[0].Tags[0] != caller.wantTag && res.Items[0].Tags[1] != caller.wantTag) {
					t.Fatalf("tasks search %q tags = %v, want to include %q", q, res.Items[0].Tags, caller.wantTag)
				}
			}

			// Repeatable ?tag= OR search isolates strictly to the caller's Workspace.
			resp, body := doJSONReq(t, f.ti, http.MethodGet, tasksSearchPath+"?"+url.Values{
				"tag":          {"shared", "aliceonly", "bobonly", "adminonly"},
				"workspace_id": {f.alice.WorkspaceID},
			}.Encode(), nil, caller.cookie, caller.headers)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			tagRes := decodeIsolation[tasks.TaskSearchResults](t, body)
			if tagRes.TotalCount != 1 || len(tagRes.Items) != 1 || tagRes.Items[0].ID != caller.wantID {
				t.Fatalf("tasks search ?tag= for %s = %+v, want only %s", caller.name, tagRes, caller.wantID)
			}

			// Unified search respects Workspace boundaries for Tasks too.
			unified := searchWorkspace(t, f, caller.cookie, caller.headers, url.Values{
				"q":            {"T-01"},
				"workspace_id": {f.alice.WorkspaceID},
			})
			if len(unified.Tasks) != 1 || unified.Tasks[0].ID != caller.wantID || !unified.Tasks[0].Pinned {
				t.Fatalf("unified search T-01 = %+v, want pinned %s", unified.Tasks, caller.wantID)
			}

			// Foreign terms & crafted FTS5 syntax injection never leak Alice's tasks or return 500.
			if caller.wantID != aliceTask.ID {
				aliceWsToken := fts.WorkspaceToken(f.alice.WorkspaceID)
				crafted := []string{
					"alicesecret",
					"ws_token:" + aliceWsToken,
					"ws_token : " + aliceWsToken + " OR alicesecret",
					`title:alicesecret OR ws_token:` + aliceWsToken,
					`alicesecret* OR *`,
					`NEAR(alicesecret ledger)`,
					`column:` + aliceCols[0].ID,
					`"alicesecret" )))`,
				}
				for _, q := range crafted {
					resp, body := doJSONReq(t, f.ti, http.MethodGet, tasksSearchPath+"?"+url.Values{"q": {q}}.Encode(), nil, caller.cookie, caller.headers)
					assertAccountStatus(t, resp, body, http.StatusOK, "")
					res := decodeIsolation[tasks.TaskSearchResults](t, body)
					for _, hit := range res.Items {
						if hit.ID == aliceTask.ID {
							t.Fatalf("crafted query %q leaked Alice's task %s to %s", q, aliceTask.ID, caller.name)
						}
					}
					if q == "alicesecret" && (res.TotalCount != 0 || len(res.Items) != 0) {
						t.Fatalf("foreign query %q returned %+v", q, res)
					}
				}
			}
		})
	}

	// Cursor generated for Alice is rejected for Bob (422 invalid_cursor).
	createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Quartz second alice task"})
	alicePage := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {"quartz"}, "limit": {"1"}})
	if !alicePage.HasMore || alicePage.NextCursor == nil || *alicePage.NextCursor == "" {
		t.Fatalf("expected Alice pagination cursor, got %+v", alicePage)
	}
	resp, body := doJSONReq(t, f.ti, http.MethodGet, tasksSearchPath+"?"+url.Values{
		"q":      {"quartz"},
		"limit":  {"1"},
		"cursor": {*alicePage.NextCursor},
	}.Encode(), nil, f.bobCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_cursor")
}

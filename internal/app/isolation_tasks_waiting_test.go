package app_test

import (
	"net/http"
	"net/url"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/tasks"
)

// Cross-Workspace isolation cases for Waiting On endpoints.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, tasksAPIPath + "/{id}/dismiss-deleted-blocker"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				blocker := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice blocker task"})
				waiter := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
					"title": "Alice waiting task",
					"waiting_on": []map[string]string{
						{"kind": "task", "target_id": blocker.ID},
					},
				})
				// Move blocker to Trash so waiter has a dismissible "Blocker deleted" chip.
				resp, body := doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+blocker.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
				assertAccountStatus(t, resp, body, http.StatusNoContent, "")

				before := getTaskHTTP(t, f, f.aliceCookie, waiter.ID)
				return isolationTarget{
					id:      waiter.ID,
					payload: map[string]string{"target_id": blocker.ID},
					assertUnchanged: func(t *testing.T) {
						t.Helper()
						got := getTaskHTTP(t, f, f.aliceCookie, waiter.ID)
						if got.Version != before.Version || len(got.WaitingOn) != 1 {
							t.Fatalf("denied dismiss-deleted-blocker mutated Alice's task: got %+v want version %d", got, before.Version)
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
	})
}

// TestTasksWaitingCrossWorkspaceIsolation verifies that Waiting On task,
// contact, and email target IDs (on POST create, PATCH update, Message-ID
// fallback, and reverse lookup) strictly enforce Workspace ownership.
// (dismiss-deleted-blocker isolation for task blockers is registered in init.)
func TestTasksWaitingCrossWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	now := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)

	aliceTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice private blocker"})
	aliceBook := createAddressBookFor(t, f, f.aliceCookie, "Alice People")
	aliceContactID := createContactWithEmail(t, f, f.aliceCookie, aliceBook.ID, "Dana", "Rivera", "dana@example.test", http.StatusCreated, "")

	const sharedMsgID = "shared-thread-isolation@partner.example.test"
	aliceMailAcct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Alice Mail",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "secret-password",
	})
	aliceWS, _ := lookupWorkspaceForMailAccount(t, f, aliceMailAcct.ID)
	aliceEmailID := seedMailMessageInWorkspace(t, f, aliceWS, aliceMailAcct.ID, "INBOX", "inbox", 1, sharedMsgID, "Alice Private Email", "Dana", "dana@example.test", now)

	bobMailAcct := createMailAccountHTTP(t, f, f.bobCookie, map[string]any{
		"name":          "Bob Mail",
		"email":         "bob@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "bob@example.test",
		"imap_password": "secret-password",
	})
	bobWS, _ := lookupWorkspaceForMailAccount(t, f, bobMailAcct.ID)
	bobSameMsgIDEmail := seedMailMessageInWorkspace(t, f, bobWS, bobMailAcct.ID, "INBOX", "inbox", 1, sharedMsgID, "Bob Same Message-ID Email", "Dana", "dana@example.test", now)

	bobTask := createTaskHTTP(t, f, f.bobCookie, map[string]any{"title": "Bob own task"})

	foreignBlockers := []struct {
		name    string
		blocker map[string]string
	}{
		{"task_id", map[string]string{"kind": "task", "target_id": aliceTask.ID}},
		{"contact_id", map[string]string{"kind": "contact", "target_id": aliceContactID}},
		{"email_id", map[string]string{"kind": "email", "target_id": aliceEmailID}},
	}

	for _, fb := range foreignBlockers {
		t.Run("foreign_"+fb.name, func(t *testing.T) {
			for _, cookie := range []*http.Cookie{f.bobCookie, f.adminCookie} {
				// POST /api/v1/tasks with foreign waiting_on target -> 404
				resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath, map[string]any{
					"title":      "Cross-workspace wait attempt",
					"waiting_on": []map[string]string{fb.blocker},
				}, cookie, sameOriginHeaders(f.ti))
				assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
			}

			// PATCH Bob's task with Alice's target -> 404 and Bob's task unchanged.
			headers := sameOriginHeaders(f.ti)
			headers["If-Match"] = bobTask.ETag
			resp, body := doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+bobTask.ID, map[string]any{
				"waiting_on": []map[string]string{fb.blocker},
			}, f.bobCookie, headers)
			assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
		})
	}

	gotBob := getTaskHTTP(t, f, f.bobCookie, bobTask.ID)
	if len(gotBob.WaitingOn) != 0 || gotBob.IsBlocked || gotBob.Version != bobTask.Version {
		t.Fatalf("failed foreign waiting_on PATCH mutated Bob's task: %+v", gotBob)
	}

	// Alice waits on her own Contact, Email, and secret plain-text blocker;
	// Bob/Admin cannot query Alice's Contact/Email reverse links or match
	// Alice's Waiting On search text.
	aliceWaiting := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Alice waiting on Dana",
		"waiting_on": []map[string]string{
			{"kind": "contact", "target_id": aliceContactID},
			{"kind": "email", "target_id": aliceEmailID},
			{"kind": "text", "label": "QuarterlyBoardAuditSecret"},
		},
	})
	for _, cookie := range []*http.Cookie{f.bobCookie, f.adminCookie} {
		for _, pair := range [][2]string{
			{"contact", aliceContactID},
			{"email", aliceEmailID},
		} {
			q := url.Values{"kind": {pair[0]}, "target_id": {pair[1]}}.Encode()
			resp, body := doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/linked?"+q, nil, cookie, nil)
			assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
		}

		for _, searchQuery := range []string{"QuarterlyBoardAuditSecret", "Dana", "is:blocked"} {
			got := searchTasksHTTP(t, f, cookie, url.Values{"q": {searchQuery}})
			if len(got.Items) != 0 {
				t.Fatalf("cross-workspace search %q returned %+v, want empty", searchQuery, got.Items)
			}
		}
	}

	// Bob's reverse lookup on his own email sharing the identical Message-ID
	// must NEVER return Alice's waiting task.
	bobLinkedQ := url.Values{"kind": {"email"}, "target_id": {bobSameMsgIDEmail}}.Encode()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/linked?"+bobLinkedQ, nil, f.bobCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	bobLinked := decodeIsolation[tasks.LinkedTasksResult](t, body)
	if len(bobLinked.Items) != 0 {
		t.Fatalf("Bob email reverse lookup leaked Alice's waiting task: %+v", bobLinked.Items)
	}

	// Alice's own search matches her Waiting On text, Contact name, and is:blocked.
	for _, searchQuery := range []string{"QuarterlyBoardAuditSecret", "Dana", "is:blocked"} {
		got := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {searchQuery}})
		if len(got.Items) != 1 || got.Items[0].ID != aliceWaiting.ID {
			t.Fatalf("Alice search %q = %+v, want [%s]", searchQuery, got.Items, aliceWaiting.ID)
		}
	}

	// Alice's own reverse lookups for her Contact and Email include the waiting task.
	for _, pair := range [][2]string{
		{"contact", aliceContactID},
		{"email", aliceEmailID},
	} {
		q := url.Values{"kind": {pair[0]}, "target_id": {pair[1]}}.Encode()
		resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/linked?"+q, nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		linked := decodeIsolation[tasks.LinkedTasksResult](t, body)
		if len(linked.Items) != 1 || linked.Items[0].Title != "Alice waiting on Dana" || !linked.Items[0].IsBlocked {
			t.Fatalf("Alice %s reverse lookup = %+v, want 1 blocked waiting task", pair[0], linked.Items)
		}
	}

	// Deleting Alice's email while Bob still holds a copy with the identical
	// Message-ID must mark Alice's blocker deleted and NEVER resolve to Bob's copy.
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `DELETE FROM mail_messages WHERE workspace_id = ? AND id = ?`, aliceWS, aliceEmailID); err != nil {
		t.Fatalf("delete alice email: %v", err)
	}
	afterAliceDel := getTaskHTTP(t, f, f.aliceCookie, aliceWaiting.ID)
	if len(afterAliceDel.WaitingOn) != 3 {
		t.Fatalf("Alice waiting_on after email delete = %+v, want 3", afterAliceDel.WaitingOn)
	}
	emailBlocker := afterAliceDel.WaitingOn[1]
	if emailBlocker.Kind != tasks.WaitingKindEmail || emailBlocker.Status != tasks.WaitingStatusDeleted ||
		emailBlocker.TargetID != aliceEmailID || emailBlocker.Label != "Alice Private Email" ||
		emailBlocker.ThreadID != nil || emailBlocker.FolderID != nil {
		t.Fatalf("Alice deleted email blocker leaked cross-workspace copy: %+v", emailBlocker)
	}
}

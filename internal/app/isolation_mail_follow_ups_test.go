package app_test

import (
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/webpush"
)

const (
	mailFollowUpsPath      = "/api/v1/mail/follow-ups"
	mailFollowUpCountsPath = mailFollowUpsPath + "/counts"
)

func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodGet, mailFollowUpsPath + "/{id}"}: {
			target:  mailFollowUpGetIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodPatch, mailFollowUpsPath + "/{id}"}: {
			target:  mailFollowUpRescheduleIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodPost, mailFollowUpsPath + "/{id}/done"}: {
			target:  mailFollowUpDoneIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodDelete, mailFollowUpsPath + "/{id}"}: {
			target:  mailFollowUpDeleteIsolationTarget,
			allowed: http.StatusNoContent,
		},
	})
}

func seedSentMessageForFollowUpIsolation(t *testing.T, f isolationFixture, wsID string, cookie *http.Cookie, acctName, acctEmail, subject string) (string, string) {
	t.Helper()
	acct := createMailAccountHTTP(t, f, cookie, map[string]any{
		"provider":      "pop3",
		"name":          acctName,
		"email":         acctEmail,
		"imap_host":     "pop.example.test",
		"imap_port":     995,
		"imap_security": "tls",
		"imap_username": acctEmail,
		"imap_password": "secret",
	})
	folders := listMailFoldersHTTP(t, f, cookie, acct.ID)
	sentID := folders["Sent"].ID
	if sentID == "" {
		t.Fatalf("missing POP3 Sent folder for %s", acct.ID)
	}
	msgID := id.MustNew(id.PrefixMessage)
	threadID := id.MustNew(id.PrefixThread)
	now := db.FormatTime(f.ti.Clock.Now().UTC())
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO mail_messages (
			id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
			message_id_header, subject, from_name, from_address, from_json, to_json,
			sent_at, received_at, sort_at, is_read, body_fetched, created_at, updated_at
		) VALUES (?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)`,
		msgID, wsID, acct.ID, sentID, threadID,
		"sent-"+msgID+"@example.test", subject, acctName, acctEmail,
		`[{"name":"`+acctName+`","address":"`+acctEmail+`"}]`,
		`[{"name":"Recipient","address":"recipient@external.test"}]`,
		now, now, now, now, now); err != nil {
		t.Fatalf("seed sent message: %v", err)
	}
	return acct.ID, msgID
}

func createAliceFollowUpForIsolation(t *testing.T, f isolationFixture, acctName, acctEmail, subject string) mail.MailFollowUpResource {
	t.Helper()
	_, msgID := seedSentMessageForFollowUpIsolation(t, f, f.alice.WorkspaceID, f.aliceCookie, acctName, acctEmail, subject)
	remindAt := f.ti.Clock.Now().UTC().Add(48 * time.Hour).Format(time.RFC3339)
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailFollowUpsPath, map[string]any{
		"message_id": msgID,
		"remind_at":  remindAt,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	return decodeIsolation[mail.MailFollowUpResource](t, raw)
}

func mailFollowUpGetIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	fu := createAliceFollowUpForIsolation(t, f, "Alice FU Get", "alice-fu-get@example.test", "Follow-up Get")
	return isolationTarget{id: fu.ID}
}

func mailFollowUpRescheduleIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	fu := createAliceFollowUpForIsolation(t, f, "Alice FU Patch", "alice-fu-patch@example.test", "Follow-up Patch")
	nextRemind := f.ti.Clock.Now().UTC().Add(72 * time.Hour).Format(time.RFC3339)
	return isolationTarget{
		id:      fu.ID,
		payload: map[string]any{"remind_at": nextRemind},
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			var gotRemind string
			if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
				`SELECT remind_at FROM mail_follow_ups WHERE workspace_id = ? AND id = ?`,
				f.alice.WorkspaceID, fu.ID,
			).Scan(&gotRemind); err != nil {
				t.Fatalf("cross-Workspace PATCH removed Alice follow-up: %v", err)
			}
			want := db.FormatTime(f.ti.Clock.Now().UTC().Add(48 * time.Hour))
			if gotRemind != want {
				t.Fatalf("cross-Workspace PATCH mutated Alice remind_at to %q, want %q", gotRemind, want)
			}
		},
	}
}

func mailFollowUpDoneIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	fu := createAliceFollowUpForIsolation(t, f, "Alice FU Done", "alice-fu-done@example.test", "Follow-up Done")
	return isolationTarget{
		id: fu.ID,
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			var status string
			if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
				`SELECT status FROM mail_follow_ups WHERE workspace_id = ? AND id = ?`,
				f.alice.WorkspaceID, fu.ID,
			).Scan(&status); err != nil || status != mail.FollowUpStatusPending {
				t.Fatalf("cross-Workspace POST /done mutated Alice follow-up: status=%q err=%v", status, err)
			}
		},
	}
}

func mailFollowUpDeleteIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	fu := createAliceFollowUpForIsolation(t, f, "Alice FU Del", "alice-fu-del@example.test", "Follow-up Del")
	return isolationTarget{
		id: fu.ID,
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			var status string
			if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
				`SELECT status FROM mail_follow_ups WHERE workspace_id = ? AND id = ?`,
				f.alice.WorkspaceID, fu.ID,
			).Scan(&status); err != nil || status != mail.FollowUpStatusPending {
				t.Fatalf("cross-Workspace DELETE mutated Alice follow-up: status=%q err=%v", status, err)
			}
		},
	}
}

func listMailFollowUpsHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, query string) mail.MailFollowUpListResponse {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, mailFollowUpsPath+query, nil, cookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	return decodeIsolation[mail.MailFollowUpListResponse](t, raw)
}

func getMailFollowUpCountsHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, query string) mail.MailFollowUpCounts {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, mailFollowUpCountsPath+query, nil, cookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	return decodeIsolation[mail.MailFollowUpCounts](t, raw)
}

// TestMailFollowUpsWorkspaceListIsolation verifies ID-less GET/POST endpoints
// under /api/v1/mail/follow-ups require authentication and strictly isolate
// Follow-up Reminders across Workspaces (including Admins).
func TestMailFollowUpsWorkspaceListIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	// Unauthenticated requests are rejected with 401.
	for _, path := range []string{mailFollowUpsPath, mailFollowUpCountsPath} {
		resp, raw := doJSONReq(t, f.ti, http.MethodGet, path, nil, nil, nil)
		assertAccountStatus(t, resp, raw, http.StatusUnauthorized, "unauthenticated")
	}

	aliceAcctID, aliceMsgID := seedSentMessageForFollowUpIsolation(t, f, f.alice.WorkspaceID, f.aliceCookie, "Alice FollowUp", "alice-fu-iso@example.test", "Alice Secret Outreach")
	bobAcctID, bobMsgID := seedSentMessageForFollowUpIsolation(t, f, f.bob.WorkspaceID, f.bobCookie, "Bob FollowUp", "bob-fu-iso@example.test", "Bob Secret Outreach")
	_ = bobAcctID
	remindAt := f.ti.Clock.Now().UTC().Add(48 * time.Hour).Format(time.RFC3339)

	// Cross-Workspace POST /api/v1/mail/follow-ups with Alice's message_id is rejected with 404.
	for _, cookie := range []*http.Cookie{f.bobCookie, f.adminCookie} {
		resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailFollowUpsPath, map[string]any{
			"message_id": aliceMsgID,
			"remind_at":  remindAt,
		}, cookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
	}

	// Cross-Workspace account_id filter on list and counts is rejected with 404.
	for _, cookie := range []*http.Cookie{f.bobCookie, f.adminCookie} {
		for _, path := range []string{mailFollowUpsPath + "?account_id=" + aliceAcctID, mailFollowUpCountsPath + "?account_id=" + aliceAcctID} {
			resp, raw := doJSONReq(t, f.ti, http.MethodGet, path, nil, cookie, nil)
			assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
		}
	}

	// Alice and Bob each create one follow-up in their own Workspace.
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailFollowUpsPath, map[string]any{
		"message_id": aliceMsgID,
		"remind_at":  remindAt,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	aliceFU := decodeIsolation[mail.MailFollowUpResource](t, raw)

	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailFollowUpsPath, map[string]any{
		"message_id": bobMsgID,
		"remind_at":  remindAt,
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	bobFU := decodeIsolation[mail.MailFollowUpResource](t, raw)

	// Alice sees only Alice's follow-up.
	aliceList := listMailFollowUpsHTTP(t, f, f.aliceCookie, "")
	aliceIDs := make([]string, 0, len(aliceList.Waiting))
	for _, it := range aliceList.Waiting {
		aliceIDs = append(aliceIDs, it.ID)
	}
	if !slices.Equal(aliceIDs, []string{aliceFU.ID}) || aliceList.WaitingCount != 1 || aliceList.DueCount != 0 {
		t.Fatalf("Alice follow-ups = %+v, want [%s]", aliceList, aliceFU.ID)
	}
	if c := getMailFollowUpCountsHTTP(t, f, f.aliceCookie, ""); c.WaitingCount != 1 || c.DueCount != 0 {
		t.Fatalf("Alice counts = %+v, want 0/1", c)
	}

	// Bob sees only Bob's follow-up.
	bobList := listMailFollowUpsHTTP(t, f, f.bobCookie, "")
	bobIDs := make([]string, 0, len(bobList.Waiting))
	for _, it := range bobList.Waiting {
		bobIDs = append(bobIDs, it.ID)
	}
	if !slices.Equal(bobIDs, []string{bobFU.ID}) || bobList.WaitingCount != 1 || bobList.DueCount != 0 {
		t.Fatalf("Bob follow-ups = %+v, want [%s]", bobList, bobFU.ID)
	}

	// Admin sees zero follow-ups in its own empty Workspace.
	adminList := listMailFollowUpsHTTP(t, f, f.adminCookie, "")
	if len(adminList.Due) != 0 || len(adminList.Waiting) != 0 || adminList.DueCount != 0 || adminList.WaitingCount != 0 {
		t.Fatalf("Admin follow-ups = %+v, want empty", adminList)
	}
	if c := getMailFollowUpCountsHTTP(t, f, f.adminCookie, ""); c.WaitingCount != 0 || c.DueCount != 0 {
		t.Fatalf("Admin counts = %+v, want 0/0", c)
	}
}

// TestMailFollowUpPushNotificationIsolation verifies
// GET /api/v1/push/notifications/{id}?type=mail_followup enforces
// authentication, strict Workspace isolation (including Admins), type matching,
// and resolved status purely from SQLite.
func TestMailFollowUpPushNotificationIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	aliceFU := createAliceFollowUpForIsolation(t, f, "Alice Push FU", "alice-push-fu@example.test", "Confidential Q4 Proposal")
	detailURL := pushNotificationsPath + "/" + aliceFU.ID + "?type=mail_followup"

	// 1. Unauthenticated request is rejected with 401.
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, detailURL, nil, nil, nil)
	assertAccountStatus(t, resp, raw, http.StatusUnauthorized, "unauthenticated")

	// 2. Foreign Workspaces (Bob and Admin) receive 404.
	for _, foreign := range []*http.Cookie{f.bobCookie, f.adminCookie} {
		resp, raw = doJSONReq(t, f.ti, http.MethodGet, detailURL, nil, foreign, nil)
		assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
	}

	// 3. Type mismatch returns 404 even for the owning Workspace.
	for _, wrongType := range []string{"mail", "calendar_reminder", "task_reminder"} {
		resp, raw = doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+aliceFU.ID+"?type="+wrongType, nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
	}

	// 4. Owner gets 200; pending follow-up reports resolved=true until due.
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, detailURL, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	detail := decodeIsolation[httpapi.PushNotificationDetail](t, raw)
	wantURL := "/mail?view=follow_ups&message=" + aliceFU.ThreadID
	if detail.Type != webpush.EventTypeMail ||
		detail.EventType != webpush.EventTypeMailFollowUp ||
		detail.ID != aliceFU.ID ||
		detail.TargetID != aliceFU.ThreadID ||
		detail.Title != "Follow up: Confidential Q4 Proposal" ||
		detail.URL != wantURL ||
		detail.Tag != "outpost-mail-followup-"+aliceFU.ID ||
		detail.UserID != f.alice.ID ||
		!detail.Resolved {
		t.Fatalf("pending push detail = %+v", detail)
	}

	// 5. Mark due -> resolved becomes false; mark done -> resolved returns to true.
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`UPDATE mail_follow_ups SET status = 'due' WHERE workspace_id = ? AND id = ?`,
		f.alice.WorkspaceID, aliceFU.ID,
	); err != nil {
		t.Fatalf("mark follow-up due: %v", err)
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, detailURL, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	dueDetail := decodeIsolation[httpapi.PushNotificationDetail](t, raw)
	if dueDetail.Resolved {
		t.Fatalf("due follow-up detail reported resolved=true: %+v", dueDetail)
	}

	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailFollowUpsPath+"/"+aliceFU.ID+"/done", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, detailURL, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	doneDetail := decodeIsolation[httpapi.PushNotificationDetail](t, raw)
	if !doneDetail.Resolved {
		t.Fatalf("done follow-up detail reported resolved=false: %+v", doneDetail)
	}
}

package app_test

import (
	"net/http"
	"slices"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const (
	mailUnsubscribesPath = "/api/v1/mail/unsubscribes"
	mailMessagesBasePath = "/api/v1/mail/messages"
)

func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, mailMessagesBasePath + "/{id}/unsubscribe"}: {
			target:  mailMessageUnsubscribeExecuteIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodDelete, mailMessagesBasePath + "/{id}/unsubscribe"}: {
			target:  mailMessageUnsubscribeUndoIsolationTarget,
			allowed: http.StatusNoContent,
		},
		{http.MethodPost, mailMessagesBasePath + "/{id}/unsubscribe/now"}: {
			target:  mailMessageUnsubscribeNowIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodDelete, mailUnsubscribesPath + "/{id}"}: {
			target:  mailUnsubscribeDeleteIsolationTarget,
			allowed: http.StatusNoContent,
		},
	})
}

func seedAliceVerifiedUnsubMessageForIsolation(t *testing.T, f isolationFixture, acctName, acctEmail, listID, unsubURL string) (string, string) {
	t.Helper()
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"provider":      "pop3",
		"name":          acctName,
		"email":         acctEmail,
		"imap_host":     "pop.example.test",
		"imap_port":     995,
		"imap_security": "tls",
		"imap_username": acctEmail,
		"imap_password": "secret",
	})
	folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	inboxID := folders["INBOX"].ID
	if inboxID == "" {
		t.Fatalf("missing POP3 INBOX for %s", acct.ID)
	}
	msgID := id.MustNew(id.PrefixMessage)
	threadID := id.MustNew(id.PrefixThread)
	now := db.FormatTime(f.ti.Clock.Now().UTC())
	listUnsub := "<" + unsubURL + ">"
	listKey := mail.DeriveListKey(listID, listUnsub, "news@brand.test")
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO mail_messages (
			id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
			subject, from_name, from_address, from_json, received_at, sort_at,
			body_fetched, auth_sender_verified, list_id, list_unsubscribe,
			list_unsubscribe_post, list_unsubscribe_dkim_ok, list_key, auto_submitted_kind,
			created_at, updated_at
		) VALUES (?, ?, ?, ?, 1, 1, ?, 'Newsletter', 'Brand', 'news@brand.test', '[{"name":"Brand","address":"news@brand.test"}]', ?, ?, 1, 1, ?, ?, 'List-Unsubscribe=One-Click', 1, ?, 'bulk', ?, ?)`,
		msgID, f.alice.WorkspaceID, acct.ID, inboxID, threadID, now, now, listID, listUnsub, listKey, now, now); err != nil {
		t.Fatalf("seed verified unsubscribe message: %v", err)
	}
	return acct.ID, msgID
}

func listMailUnsubscribesHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, query string) pagination.Page[mail.MailUnsubscribeResource] {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, mailUnsubscribesPath+query, nil, cookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	return decodeIsolation[pagination.Page[mail.MailUnsubscribeResource]](t, raw)
}

func mailMessageUnsubscribeExecuteIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	_, msgID := seedAliceVerifiedUnsubMessageForIsolation(t, f, "Alice Unsub Exec", "alice-uexec@example.test", "<exec.brand.test>", "https://brand.test/unsub/exec")
	before := listMailUnsubscribesHTTP(t, f, f.aliceCookie, "").Items
	return isolationTarget{
		id:      msgID,
		payload: map[string]any{"method": "manual_web"},
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			if got := listMailUnsubscribesHTTP(t, f, f.aliceCookie, "").Items; len(got) != len(before) {
				t.Fatalf("cross-Workspace POST /unsubscribe changed Alice's records: got %d, want %d", len(got), len(before))
			}
		},
	}
}

func mailMessageUnsubscribeUndoIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	_, msgID := seedAliceVerifiedUnsubMessageForIsolation(t, f, "Alice Unsub Undo", "alice-uundo@example.test", "<undo.brand.test>", "https://brand.test/unsub/undo")
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailMessagesBasePath+"/"+msgID+"/unsubscribe", map[string]any{}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	created := decodeIsolation[mail.MailUnsubscribeResource](t, raw)
	return isolationTarget{
		id: msgID,
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			var status string
			if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
				`SELECT status FROM mail_unsubscribes WHERE workspace_id = ? AND id = ?`,
				f.alice.WorkspaceID, created.ID).Scan(&status); err != nil {
				t.Fatalf("cross-Workspace DELETE /unsubscribe removed Alice's pending row: %v", err)
			}
			if status != mail.UnsubscribeStatusPending {
				t.Fatalf("Alice pending unsubscribe status mutated to %q", status)
			}
		},
	}
}

func mailMessageUnsubscribeNowIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	_, msgID := seedAliceVerifiedUnsubMessageForIsolation(t, f, "Alice Unsub Now", "alice-unow@example.test", "<now.brand.test>", "https://brand.test/unsub/now")
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailMessagesBasePath+"/"+msgID+"/unsubscribe", map[string]any{"method": "manual_web"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	created := decodeIsolation[mail.MailUnsubscribeResource](t, raw)
	return isolationTarget{
		id: msgID,
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			var status string
			if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
				`SELECT status FROM mail_unsubscribes WHERE workspace_id = ? AND id = ?`,
				f.alice.WorkspaceID, created.ID).Scan(&status); err != nil || status != mail.UnsubscribeStatusCompleted {
				t.Fatalf("cross-Workspace POST /unsubscribe/now changed Alice's record: status=%q err=%v", status, err)
			}
		},
	}
}

func mailUnsubscribeDeleteIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	_, msgID := seedAliceVerifiedUnsubMessageForIsolation(t, f, "Alice Unsub Del", "alice-udel@example.test", "<del.brand.test>", "https://brand.test/unsub/del")
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailUnsubscribesPath, map[string]any{"message_id": msgID}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	created := decodeIsolation[mail.MailUnsubscribeResource](t, raw)
	return isolationTarget{
		id: created.ID,
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			var count int
			if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
				`SELECT COUNT(*) FROM mail_unsubscribes WHERE workspace_id = ? AND id = ?`,
				f.alice.WorkspaceID, created.ID).Scan(&count); err != nil || count != 1 {
				t.Fatalf("cross-Workspace DELETE /unsubscribes/{id} removed Alice's row: count=%d err=%v", count, err)
			}
		},
	}
}

// TestMailUnsubscribesWorkspaceListIsolation verifies ID-less GET
// /api/v1/mail/unsubscribes requires authentication and strictly isolates
// unsubscribe records across Workspaces (including Admins).
func TestMailUnsubscribesWorkspaceListIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	resp, raw := doJSONReq(t, f.ti, http.MethodGet, mailUnsubscribesPath, nil, nil, nil)
	assertAccountStatus(t, resp, raw, http.StatusUnauthorized, "unauthenticated")

	aliceAcctID, aliceMsgID := seedAliceVerifiedUnsubMessageForIsolation(t, f, "Alice Unsub", "alice-iso@example.test", "<alice.brand.test>", "https://brand.test/unsub/a")
	// Cross-Workspace POST /api/v1/mail/unsubscribes with Alice's message_id is rejected with 404.
	for _, cookie := range []*http.Cookie{f.bobCookie, f.adminCookie} {
		resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailUnsubscribesPath, map[string]any{"message_id": aliceMsgID}, cookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
	}
	// Cross-Workspace GET /api/v1/mail/unsubscribes?account_id=<alice> is rejected with 404.
	for _, cookie := range []*http.Cookie{f.bobCookie, f.adminCookie} {
		resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailUnsubscribesPath+"?account_id="+aliceAcctID, nil, cookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
	}

	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailUnsubscribesPath, map[string]any{"message_id": aliceMsgID}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	aliceRec := decodeIsolation[mail.MailUnsubscribeResource](t, raw)

	bobAcct := createMailAccountHTTP(t, f, f.bobCookie, map[string]any{
		"provider":      "pop3",
		"name":          "Bob Unsub",
		"email":         "bob-iso@example.test",
		"imap_host":     "pop.example.test",
		"imap_port":     995,
		"imap_security": "tls",
		"imap_username": "bob-iso@example.test",
		"imap_password": "secret",
	})
	bobFolders := listMailFoldersHTTP(t, f, f.bobCookie, bobAcct.ID)
	bobMsgID := id.MustNew(id.PrefixMessage)
	bobThrID := id.MustNew(id.PrefixThread)
	now := db.FormatTime(f.ti.Clock.Now().UTC())
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO mail_messages (
			id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
			subject, from_name, from_address, from_json, received_at, sort_at,
			body_fetched, auth_sender_verified, list_id, list_unsubscribe,
			list_unsubscribe_post, list_unsubscribe_dkim_ok, list_key, auto_submitted_kind,
			created_at, updated_at
		) VALUES (?, ?, ?, ?, 1, 1, ?, 'Bob List', 'BobBrand', 'news@bobbrand.test', '[{"name":"BobBrand","address":"news@bobbrand.test"}]', ?, ?, 1, 1, '<bob.brand.test>', '<https://bobbrand.test/unsub>', '', 0, 'list_id:bob.brand.test', 'bulk', ?, ?)`,
		bobMsgID, f.bob.WorkspaceID, bobAcct.ID, bobFolders["INBOX"].ID, bobThrID, now, now, now, now); err != nil {
		t.Fatalf("seed bob message: %v", err)
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailUnsubscribesPath, map[string]any{"message_id": bobMsgID}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	bobRec := decodeIsolation[mail.MailUnsubscribeResource](t, raw)

	aliceIDs := make([]string, 0)
	for _, it := range listMailUnsubscribesHTTP(t, f, f.aliceCookie, "").Items {
		aliceIDs = append(aliceIDs, it.ID)
	}
	if !slices.Equal(aliceIDs, []string{aliceRec.ID}) {
		t.Fatalf("Alice unsubscribes = %v, want [%s]", aliceIDs, aliceRec.ID)
	}

	bobIDs := make([]string, 0)
	for _, it := range listMailUnsubscribesHTTP(t, f, f.bobCookie, "").Items {
		bobIDs = append(bobIDs, it.ID)
	}
	if !slices.Equal(bobIDs, []string{bobRec.ID}) {
		t.Fatalf("Bob unsubscribes = %v, want [%s]", bobIDs, bobRec.ID)
	}

	if adminItems := listMailUnsubscribesHTTP(t, f, f.adminCookie, "").Items; len(adminItems) != 0 {
		t.Fatalf("Admin unsubscribes = %+v, want empty", adminItems)
	}
}

package app_test

import (
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
)

const mailFolderSuggestionsPath = mailFoldersManagePath + "/suggestions"

// Cross-Workspace isolation case for Move picker filing suggestions, which
// takes account_id, optional source_folder_id, and message_ids/thread_ids.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, mailFolderSuggestionsPath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				t.Helper()
				accountID, folderID, msgID := seedAliceMailMessageForIsolation(t, f)
				return isolationTarget{
					id: accountID,
					payload: map[string]any{
						"account_id":       accountID,
						"source_folder_id": folderID,
						"message_ids":      []string{msgID},
					},
				}
			},
			allowed: http.StatusOK,
		},
	})
}

// TestMailFolderSuggestionsCrossWorkspaceIsolation verifies that Bob cannot
// probe Alice's source folders, messages, threads, or move history even when
// naming his own Mail Account, and cannot delete Alice's move history on Undo.
func TestMailFolderSuggestionsCrossWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	aliceAcctID, aliceInboxID, aliceMsgID := seedAliceMailMessageForIsolation(t, f)
	aliceWS, _ := lookupWorkspaceForMailAccount(t, f, aliceAcctID)

	// Seed a custom folder and manual move history row in Alice's Workspace.
	const now = "2026-12-15T12:00:00Z"
	aliceCustomID := id.MustNew(id.PrefixMailFolder)
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `
		INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, delimiter, role, selectable, uidvalidity, created_at, updated_at)
		VALUES (?, ?, ?, 'Clients', 'Clients', '/', '', 1, 1, ?, ?)`,
		aliceCustomID, aliceWS, aliceAcctID, now, now); err != nil {
		t.Fatalf("insert Alice custom folder: %v", err)
	}
	var aliceHistoryID int64
	if err := f.ti.DB.Writer().QueryRowContext(t.Context(), `
		INSERT INTO mail_move_history (workspace_id, mail_account_id, folder_id, message_id, sender_address, sender_domain, list_id, normalized_subject, moved_at)
		VALUES (?, ?, ?, ?, 'alice-client@acme.example', 'acme.example', '', 'q4 contract', ?)
		RETURNING id`,
		aliceWS, aliceAcctID, aliceCustomID, aliceMsgID, now).Scan(&aliceHistoryID); err != nil {
		t.Fatalf("insert Alice move history: %v", err)
	}

	// Read Alice's message to obtain her thread ID.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+aliceMsgID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	aliceMsg := decodeIsolation[mail.MailMessageDetail](t, body)

	// Seed a Mail Account, Inbox, custom folder, and message for Bob.
	bobAcct := createMailAccountHTTP(t, f, f.bobCookie, map[string]any{
		"name":          "Bob Mail",
		"email":         "bob@example.test",
		"color":         "#10b981",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "bob@example.test",
		"imap_password": "bob-isolation-password",
	})
	bobAcctID := bobAcct.ID
	bobWS, _ := lookupWorkspaceForMailAccount(t, f, bobAcctID)
	bobInboxID := id.MustNew(id.PrefixMailFolder)
	bobCustomID := id.MustNew(id.PrefixMailFolder)
	bobMsgID := id.MustNew(id.PrefixMessage)
	bobThreadID := id.MustNew(id.PrefixThread)
	for _, folder := range []struct {
		id, name, role string
	}{
		{bobInboxID, "INBOX", "inbox"},
		{bobCustomID, "Work", ""},
	} {
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `
			INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, delimiter, role, selectable, uidvalidity, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, '/', ?, 1, 1, ?, ?)`,
			folder.id, bobWS, bobAcctID, folder.name, folder.name, folder.role, now, now); err != nil {
			t.Fatalf("insert Bob folder %s: %v", folder.name, err)
		}
	}
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `
		INSERT INTO mail_messages (id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id, subject, from_address, received_at, sort_at, created_at, updated_at)
		VALUES (?, ?, ?, ?, 1, 1, ?, 'Bob note', 'bob-sender@other.example', ?, ?, ?, ?)`,
		bobMsgID, bobWS, bobAcctID, bobCustomID, bobThreadID, now, now, now, now); err != nil {
		t.Fatalf("insert Bob message: %v", err)
	}

	// 1. Bob passing his own account_id with Alice's source_folder_id is rejected with 404.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailFolderSuggestionsPath, map[string]any{
		"account_id":       bobAcctID,
		"source_folder_id": aliceInboxID,
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// 2. Bob passing his own account_id with Alice's message_ids and thread_ids gets zero suggestions/recents from Alice.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailFolderSuggestionsPath, map[string]any{
		"account_id":  bobAcctID,
		"message_ids": []string{aliceMsgID},
		"thread_ids":  []string{aliceMsg.ThreadID},
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	bobGot := decodeIsolation[mail.MailFolderSuggestionsResponse](t, body)
	if len(bobGot.Suggested) != 0 || len(bobGot.Recent) != 0 {
		t.Fatalf("Bob received cross-Workspace suggestions/recents: %+v", bobGot)
	}

	// 3. Bob passing Alice's move_history_id in an Undo action on his own message cannot delete Alice's history row.
	actOnMailHTTP(t, f, f.bobCookie, map[string]any{
		"action":                  "move",
		"message_ids":             []string{bobMsgID},
		"destination_folder_id":   bobInboxID,
		"is_undo":                 true,
		"revert_move_history_ids": []int64{aliceHistoryID},
	})
	var aliceCount int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `
		SELECT COUNT(*) FROM mail_move_history WHERE workspace_id = ? AND id = ?`,
		aliceWS, aliceHistoryID).Scan(&aliceCount); err != nil {
		t.Fatalf("count Alice history: %v", err)
	}
	if aliceCount != 1 {
		t.Fatalf("Bob's Undo deleted Alice's move history row (count = %d, want 1)", aliceCount)
	}
}

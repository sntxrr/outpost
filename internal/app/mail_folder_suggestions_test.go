package app_test

import (
	"net/http"
	"slices"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
)

func TestMailFolderSuggestionsHTTPRoundTripAndUndo(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	acctID, inboxID, msg1 := seedAliceMailMessageForIsolation(t, f)
	wsID, _ := lookupWorkspaceForMailAccount(t, f, acctID)

	// Switch to local (POP3) protocol so the manual move and immediate Undo settle synchronously.
	const now = "2026-12-15T12:00:00Z"
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`UPDATE mail_accounts SET protocol = 'pop3', provider = 'pop3' WHERE id = ?`, acctID); err != nil {
		t.Fatalf("set pop3 protocol: %v", err)
	}

	projectsID := id.MustNew(id.PrefixMailFolder)
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `
		INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, delimiter, role, selectable, uidvalidity, created_at, updated_at)
		VALUES (?, ?, ?, 'Projects', 'Projects', '/', '', 1, 1, ?, ?)`,
		projectsID, wsID, acctID, now, now); err != nil {
		t.Fatalf("insert Projects folder: %v", err)
	}

	// Seed a second message from the same sender in Inbox to query suggestions for.
	msg2 := id.MustNew(id.PrefixMessage)
	thr2 := id.MustNew(id.PrefixThread)
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `
		INSERT INTO mail_messages (id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id, subject, from_address, received_at, sort_at, created_at, updated_at)
		VALUES (?, ?, ?, ?, 1, 2, ?, 'Follow-up on Alice Note', 'samira@example.test', ?, ?, ?, ?)`,
		msg2, wsID, acctID, inboxID, thr2, now, now, now, now); err != nil {
		t.Fatalf("insert second message: %v", err)
	}

	// Manual move of msg1 -> Projects records history and returns move_history_id.
	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailActionsPath, map[string]any{
		"action":                "move",
		"message_ids":           []string{msg1},
		"folder_id":             inboxID,
		"destination_folder_id": projectsID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	moveRes := decodeIsolation[mail.MailMessageActionResult](t, body)
	if len(moveRes.Moved) != 1 || moveRes.Moved[0].MoveHistoryID <= 0 {
		t.Fatalf("manual move result = %+v, want MoveHistoryID > 0", moveRes)
	}
	historyID := moveRes.Moved[0].MoveHistoryID

	// Suggestions for msg2 return Projects as Suggested (sender) and in Recent.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailFolderSuggestionsPath, map[string]any{
		"account_id":       acctID,
		"source_folder_id": inboxID,
		"message_ids":      []string{msg2},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	got := decodeIsolation[mail.MailFolderSuggestionsResponse](t, body)
	wantSuggested := []mail.MailFolderSuggestion{{FolderID: projectsID, Reason: mail.FolderSuggestionReasonSender}}
	if !slices.Equal(got.Suggested, wantSuggested) {
		t.Fatalf("Suggested = %+v, want %+v", got.Suggested, wantSuggested)
	}
	if !slices.Equal(got.Recent, []string{projectsID}) {
		t.Fatalf("Recent = %+v, want [%s]", got.Recent, projectsID)
	}

	// Undo removes the history entry and returns msg1 to Inbox.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailActionsPath, map[string]any{
		"action":                  "move",
		"message_ids":             []string{msg1},
		"destination_folder_id":   inboxID,
		"is_undo":                 true,
		"revert_move_history_ids": []int64{historyID},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// After Undo, Projects is gone from both Suggested and Recent.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailFolderSuggestionsPath, map[string]any{
		"account_id":       acctID,
		"source_folder_id": inboxID,
		"message_ids":      []string{msg2},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	afterUndo := decodeIsolation[mail.MailFolderSuggestionsResponse](t, body)
	if len(afterUndo.Suggested) != 0 || len(afterUndo.Recent) != 0 {
		t.Fatalf("after Undo suggestions = %+v, want empty Suggested and Recent", afterUndo)
	}
}

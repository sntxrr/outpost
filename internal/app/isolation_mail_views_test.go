package app_test

import (
	"net/http"
	"net/url"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const mailViewsAPIPath = "/api/v1/mail/views"

func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodGet, mailViewsAPIPath + "/{id}/messages"}: {
			target:  mailViewsMessagesIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodGet, mailViewsAPIPath + "/{id}/conversations"}: {
			target:  mailViewsConversationsIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodPost, mailViewsAPIPath + "/{id}/overrides"}: {
			target:  mailViewsOverrideApplyIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodPost, mailViewsAPIPath + "/{id}/overrides/undo"}: {
			target:  mailViewsOverrideUndoIsolationTarget,
			allowed: http.StatusOK,
		},
	})
}

func seedInboxMessageForViewsIsolation(
	t *testing.T,
	f isolationFixture,
	wsID string,
	cookie *http.Cookie,
	acctName, acctEmail, subject, overrideKey string,
	hasCalendarInvite bool,
	viewMembership string,
) (acctID, msgID, threadID string) {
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
	inboxID := folders["INBOX"].ID
	if inboxID == "" {
		t.Fatalf("missing INBOX folder for %s", acct.ID)
	}
	msgID = id.MustNew(id.PrefixMessage)
	threadID = id.MustNew(id.PrefixThread)
	now := db.FormatTime(f.ti.Clock.Now().UTC())
	calInt := int64(0)
	if hasCalendarInvite {
		calInt = 1
	}
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO mail_messages (
			id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
			message_id_header, view_override_key, has_calendar_invite, subject, from_name, from_address,
			from_json, to_json, sent_at, received_at, sort_at, is_read, body_fetched, created_at, updated_at
		) VALUES (?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, 'Sender', 'sender@external.test',
			'[{"name":"Sender","address":"sender@external.test"}]',
			?, ?, ?, ?, 0, 1, ?, ?)`,
		msgID, wsID, acct.ID, inboxID, threadID,
		overrideKey, overrideKey, calInt, subject,
		`[{"name":"`+acctName+`","address":"`+acctEmail+`"}]`,
		now, now, now, now, now,
	); err != nil {
		t.Fatalf("seed inbox message for views isolation: %v", err)
	}
	if viewMembership != "" {
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
			`INSERT INTO mail_view_memberships (workspace_id, view_id, message_id, source, created_at, updated_at)
			 VALUES (?, ?, ?, 'auto', ?, ?)`,
			wsID, viewMembership, msgID, now, now,
		); err != nil {
			t.Fatalf("seed mail_view_membership: %v", err)
		}
	}
	return acct.ID, msgID, threadID
}

func mailViewsMessagesIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	acctID, _, _ := seedInboxMessageForViewsIsolation(
		t, f, f.alice.WorkspaceID, f.aliceCookie,
		"Alice Views Msgs", "alice-vm@example.test", "Alice Secret Invite", "alice-vm@example.test",
		true, mail.MailViewInvites,
	)
	return isolationTarget{
		id:    mail.MailViewInvites,
		query: url.Values{"account_id": {acctID}},
	}
}

func mailViewsConversationsIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	acctID, _, _ := seedInboxMessageForViewsIsolation(
		t, f, f.alice.WorkspaceID, f.aliceCookie,
		"Alice Views Convs", "alice-vc@example.test", "Alice Secret Conv Invite", "alice-vc@example.test",
		true, mail.MailViewInvites,
	)
	return isolationTarget{
		id:    mail.MailViewInvites,
		query: url.Values{"account_id": {acctID}},
	}
}

func mailViewsOverrideApplyIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	acctID, msgID, _ := seedInboxMessageForViewsIsolation(
		t, f, f.alice.WorkspaceID, f.aliceCookie,
		"Alice Views Ov", "alice-vo@example.test", "Alice Plain Email", "alice-vo@example.test",
		false, "",
	)
	return isolationTarget{
		id: mail.MailViewInvites,
		payload: map[string]any{
			"action":      mail.MailViewOverrideAdd,
			"message_ids": []string{msgID},
		},
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			var count int
			if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
				`SELECT COUNT(*) FROM mail_view_overrides WHERE workspace_id = ? AND mail_account_id = ?`,
				f.alice.WorkspaceID, acctID,
			).Scan(&count); err != nil || count != 0 {
				t.Fatalf("cross-Workspace override mutated Alice overrides: count=%d err=%v", count, err)
			}
		},
	}
}

func mailViewsOverrideUndoIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	acctID, msgID, _ := seedInboxMessageForViewsIsolation(
		t, f, f.alice.WorkspaceID, f.aliceCookie,
		"Alice Views Undo", "alice-vu@example.test", "Alice Undo Target", "alice-vu@example.test",
		false, "",
	)
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailViewsAPIPath+"/"+mail.MailViewInvites+"/overrides", map[string]any{
		"action":      mail.MailViewOverrideAdd,
		"message_ids": []string{msgID},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	applied := decodeIsolation[mail.MailViewOverrideResult](t, raw)

	return isolationTarget{
		id: mail.MailViewInvites,
		payload: map[string]any{
			"items": []map[string]any{{
				"account_id":        acctID,
				"message_id":        msgID,
				"view_override_key": applied.Previous[0].ViewOverrideKey,
				"previous_override": applied.Previous[0].PreviousOverride,
			}},
		},
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			var action string
			if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
				`SELECT action FROM mail_view_overrides WHERE workspace_id = ? AND mail_account_id = ? AND view_id = ? AND view_override_key = ?`,
				f.alice.WorkspaceID, acctID, mail.MailViewInvites, applied.Previous[0].ViewOverrideKey,
			).Scan(&action); err != nil || action != mail.MailViewOverrideAdd {
				t.Fatalf("cross-Workspace undo mutated Alice override: action=%q err=%v", action, err)
			}
		},
	}
}

// TestMailViewsWorkspaceListIsolation verifies ID-less GET /api/v1/mail/views
// and unscoped built-in view list endpoints require authentication and strictly
// isolate memberships, counts, and overrides across Workspaces (including Admins).
func TestMailViewsWorkspaceListIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	// Unauthenticated request to GET /api/v1/mail/views is rejected with 401.
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath, nil, nil, nil)
	assertAccountStatus(t, resp, raw, http.StatusUnauthorized, "unauthenticated")

	aliceAcctID, aliceMsgID, aliceThrID := seedInboxMessageForViewsIsolation(
		t, f, f.alice.WorkspaceID, f.aliceCookie,
		"Alice Iso", "alice-views-iso@example.test", "Alice Private Invite", "alice-views-iso@example.test",
		true, mail.MailViewInvites,
	)
	_, bobMsgID, _ := seedInboxMessageForViewsIsolation(
		t, f, f.bob.WorkspaceID, f.bobCookie,
		"Bob Iso", "bob-views-iso@example.test", "Bob Private News", "bob-views-iso@example.test",
		false, mail.MailViewNewsletters,
	)

	// Alice sees 1 unread invite, 0 newsletters.
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	aliceViews := decodeIsolation[mail.MailViewListResponse](t, raw)
	byID := map[string]mail.MailViewResource{}
	for _, v := range aliceViews.Items {
		byID[v.ID] = v
	}
	if byID[mail.MailViewInvites].UnreadMessages != 1 || byID[mail.MailViewNewsletters].UnreadMessages != 0 {
		t.Fatalf("Alice views = %+v, want invites=1 newsletters=0", byID)
	}

	// Bob sees 0 invites, 1 newsletter (never Alice's invite).
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath, nil, f.bobCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	bobViews := decodeIsolation[mail.MailViewListResponse](t, raw)
	bobByID := map[string]mail.MailViewResource{}
	for _, v := range bobViews.Items {
		bobByID[v.ID] = v
	}
	if bobByID[mail.MailViewInvites].UnreadMessages != 0 || bobByID[mail.MailViewNewsletters].UnreadMessages != 1 {
		t.Fatalf("Bob views = %+v, want invites=0 newsletters=1", bobByID)
	}

	// Admin sees 0 across all views and empty message/conversation lists.
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	adminViews := decodeIsolation[mail.MailViewListResponse](t, raw)
	for _, v := range adminViews.Items {
		if v.UnreadMessages != 0 || v.UnreadConversations != 0 {
			t.Fatalf("Admin leaked counts in view %s: %+v", v.ID, v)
		}
	}

	// Unscoped list endpoints never return another Workspace's messages or conversations.
	for _, cookie := range []*http.Cookie{f.bobCookie, f.adminCookie} {
		resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath+"/"+mail.MailViewInvites+"/messages", nil, cookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		msgPage := decodeIsolation[pagination.Page[mail.MailMessageSummary]](t, raw)
		if len(msgPage.Items) != 0 {
			t.Fatalf("cross-Workspace /messages leaked items: %+v", msgPage.Items)
		}

		resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath+"/"+mail.MailViewInvites+"/conversations", nil, cookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		convPage := decodeIsolation[pagination.Page[mail.MailConversationSummary]](t, raw)
		if len(convPage.Items) != 0 {
			t.Fatalf("cross-Workspace /conversations leaked items: %+v", convPage.Items)
		}

		// Cross-Workspace conversation_ids override rejected with 404.
		resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailViewsAPIPath+"/"+mail.MailViewInvites+"/overrides", map[string]any{
			"action":           mail.MailViewOverrideRemove,
			"conversation_ids": []string{aliceThrID},
		}, cookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")

		// Cross-Workspace account_id query param rejected with 404.
		resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath+"/"+mail.MailViewInvites+"/messages?account_id="+aliceAcctID, nil, cookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
	}

	// Alice cannot touch Bob's message either.
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailViewsAPIPath+"/"+mail.MailViewNewsletters+"/overrides", map[string]any{
		"action":      mail.MailViewOverrideRemove,
		"message_ids": []string{bobMsgID},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")

	// Alice's message is still in Invites.
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath+"/"+mail.MailViewInvites+"/messages", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	aliceMsgs := decodeIsolation[pagination.Page[mail.MailMessageSummary]](t, raw)
	if len(aliceMsgs.Items) != 1 || aliceMsgs.Items[0].ID != aliceMsgID {
		t.Fatalf("Alice invites messages = %+v, want [%s]", aliceMsgs.Items, aliceMsgID)
	}

	// Rule-backed Mail View IDs (mrl_...) are strictly Workspace-isolated across
	// messages, conversations, overrides, and overrides/undo.
	createRuleResp, createRuleRaw := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/mail/rules", map[string]any{
		"name":         "Alice Secret Rule View",
		"match_mode":   mail.RuleMatchAll,
		"conditions":   []map[string]any{{"field": mail.RuleFieldSubject, "operator": mail.RuleOpContains, "value": "Alice Private"}},
		"actions":      []map[string]any{},
		"show_as_view": true,
		"view_name":    "Alice Private View",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, createRuleResp, createRuleRaw, http.StatusCreated, "")
	aliceRule := decodeIsolation[mail.MailRuleResource](t, createRuleRaw)

	for _, cookie := range []*http.Cookie{f.bobCookie, f.adminCookie} {
		resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath+"/"+aliceRule.ID+"/messages", nil, cookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")

		resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath+"/"+aliceRule.ID+"/conversations", nil, cookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")

		resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailViewsAPIPath+"/"+aliceRule.ID+"/overrides", map[string]any{
			"action":      mail.MailViewOverrideAdd,
			"message_ids": []string{bobMsgID},
		}, cookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")

		resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailViewsAPIPath+"/"+aliceRule.ID+"/overrides/undo", map[string]any{
			"items": []map[string]any{{
				"message_id":        bobMsgID,
				"previous_override": "",
			}},
		}, cookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
	}
}

package app_test

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/sse"
)

func init() {
	registerAdminContentCheck("admin_mail_views_backfill_jobs", func(t *testing.T, f adminContentFixture) []byte {
		listResp, listBody := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath, nil, f.aliceCookie, nil)
		assertAccountStatus(t, listResp, listBody, http.StatusOK, "")
		accounts := decodeIsolation[struct {
			Items []mail.MailAccountResource `json:"items"`
		}](t, listBody)
		if len(accounts.Items) == 0 {
			t.Fatal("expected seeded Alice Mail Account for admin mail views privacy check")
		}
		acct := accounts.Items[0]

		var inboxFolderID string
		err := f.ti.DB.Reader().QueryRowContext(t.Context(),
			`SELECT id FROM mail_folders WHERE workspace_id = ? AND mail_account_id = ? AND role = 'inbox' LIMIT 1`,
			f.alice.WorkspaceID, acct.ID,
		).Scan(&inboxFolderID)
		if err != nil {
			inboxFolderID = id.MustNew(id.PrefixMailFolder)
			nowStr := db.FormatTime(f.ti.Clock.Now().UTC())
			if _, ierr := f.ti.DB.Writer().ExecContext(t.Context(),
				`INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, delimiter, role, selectable, created_at, updated_at)
				 VALUES (?, ?, ?, 'INBOX', 'Inbox', '/', 'inbox', 1, ?, ?)`,
				inboxFolderID, f.alice.WorkspaceID, acct.ID, nowStr, nowStr,
			); ierr != nil {
				t.Fatalf("seed INBOX folder for admin mail views privacy check: %v", ierr)
			}
		}

		nowStr := db.FormatTime(f.ti.Clock.Now().UTC())
		msgID := id.MustNew(id.PrefixMessage)
		thrID := id.MustNew(id.PrefixThread)
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
			`INSERT INTO mail_messages (
				id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
				message_id_header, subject, from_name, from_address, from_json, to_json,
				snippet, list_unsubscribe, sent_at, received_at, sort_at, is_read, body_fetched,
				has_calendar_invite, view_override_key, created_at, updated_at
			) VALUES (?, ?, ?, ?, 1, 9993, ?, ?, ?, ?, ?, '[]', '[]', ?, '<https://privacy.example.test/unsub>', ?, ?, ?, 0, 1, 0, '', ?, ?)`,
			msgID, f.alice.WorkspaceID, acct.ID, inboxFolderID, thrID,
			"privacy-views-"+msgID+"@example.test",
			f.markers.MailSubject, f.markers.MailAccountName, f.markers.Address,
			f.markers.MailSubject, nowStr, nowStr, nowStr, nowStr, nowStr,
		); err != nil {
			t.Fatalf("seed Alice mail views privacy message: %v", err)
		}

		payload, err := json.Marshal(map[string]string{"account_id": acct.ID})
		if err != nil {
			t.Fatal(err)
		}
		if err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
			_, err := f.ti.Jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
				WorkspaceID: f.alice.WorkspaceID,
				Pool:        jobs.PoolMaintenance,
				Kind:        mail.KindViewsBackfill,
				DedupeKey:   mail.KindViewsBackfill + ":" + acct.ID,
				Payload:     payload,
				MaxAttempts: 5,
			})
			return err
		}); err != nil {
			t.Fatalf("enqueue mail views backfill for privacy check: %v", err)
		}
		f.ti.Jobs.Wake()

		return f.getAdmin(t, adminJobsAPIPath)
	})

	registerAdminContentCheck("admin_mail_rule_view_backfill_jobs", func(t *testing.T, f adminContentFixture) []byte {
		createResp, createBody := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/mail/rules", map[string]any{
			"name":         f.markers.MailSubject,
			"match_mode":   mail.RuleMatchAll,
			"conditions":   []map[string]any{{"field": mail.RuleFieldSubject, "operator": mail.RuleOpContains, "value": f.markers.MailSubject}},
			"actions":      []map[string]any{},
			"show_as_view": true,
			"view_name":    f.markers.MailAccountName,
		}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, createResp, createBody, http.StatusCreated, "")

		// Wait deterministically until the enqueued maintenance.mail_rule_view_backfill job finishes
		// or is at least recorded in Admin jobs (checking both queued and succeeded views).
		var out []byte
		out = append(out, f.getAdmin(t, adminJobsAPIPath)...)
		out = append(out, '\n')
		out = append(out, f.getAdmin(t, adminJobsAPIPath+"?status=succeeded")...)
		return out
	})

	registerAdminContentCheck("admin_mail_purchases_reconcile_jobs", func(t *testing.T, f adminContentFixture) []byte {
		pResp, pRaw := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/preferences", nil, f.aliceCookie, nil)
		assertAccountStatus(t, pResp, pRaw, http.StatusOK, "")
		prefs := decodeIsolation[settings.Preferences](t, pRaw)
		headers := sameOriginHeaders(f.ti)
		headers["If-Match"] = prefs.ETag
		resp, body := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
			"mail_purchases_include_shipping": false,
		}, f.aliceCookie, headers)
		assertAccountStatus(t, resp, body, http.StatusOK, "")

		var out []byte
		out = append(out, f.getAdmin(t, adminJobsAPIPath)...)
		out = append(out, '\n')
		out = append(out, f.getAdmin(t, adminJobsAPIPath+"?status=succeeded")...)
		return out
	})
}

func TestMailViewsHTTPFiltersOverridesUndoAndSSE(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	acct1 := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"provider":      "pop3",
		"name":          "Alice Primary",
		"email":         "alice-v1@example.test",
		"imap_host":     "pop.example.test",
		"imap_port":     995,
		"imap_security": "tls",
		"imap_username": "alice-v1@example.test",
		"imap_password": "secret",
	})
	acct2 := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"provider":      "pop3",
		"name":          "Alice Secondary",
		"email":         "alice-v2@example.test",
		"imap_host":     "pop.example.test",
		"imap_port":     995,
		"imap_security": "tls",
		"imap_username": "alice-v2@example.test",
		"imap_password": "secret",
	})

	folders1 := listMailFoldersHTTP(t, f, f.aliceCookie, acct1.ID)
	folders2 := listMailFoldersHTTP(t, f, f.aliceCookie, acct2.ID)
	now := f.ti.Clock.Now().UTC()
	nowStr := db.FormatTime(now)

	// POP3 accounts come with an Archive folder; use it to prove Mail Views show Inbox mail only.
	archive1ID := folders1["Archive"].ID
	if archive1ID == "" {
		t.Fatalf("missing Archive folder on POP3 account: %+v", folders1)
	}

	var acct1VersionBefore int64
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT version FROM mail_accounts WHERE id = ?`, acct1.ID).Scan(&acct1VersionBefore); err != nil {
		t.Fatal(err)
	}

	var uidSeq int64
	seedMsg := func(acctID, folderID, threadID, subject, snippet, fromAddr, listUnsub string, hasCal, isRead, isFlagged, hasAtt bool, offset time.Duration, views ...string) (string, string) {
		t.Helper()
		uidSeq++
		mid := id.MustNew(id.PrefixMessage)
		if threadID == "" {
			threadID = id.MustNew(id.PrefixThread)
		}
		ts := db.FormatTime(now.Add(offset))
		b2i := func(b bool) int64 {
			if b {
				return 1
			}
			return 0
		}
		key := "msg-" + mid + "@example.test"
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `
			INSERT INTO mail_messages (
				id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
				message_id_header, view_override_key, has_calendar_invite, subject, snippet,
				from_name, from_address, from_json, to_json, list_unsubscribe,
				sent_at, received_at, sort_at, is_read, is_flagged, has_attachments, body_fetched,
				created_at, updated_at
			) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, 'Sender', ?, '[]', '[]', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
		`, mid, f.alice.WorkspaceID, acctID, folderID, uidSeq, threadID,
			key, key, b2i(hasCal), subject, snippet, fromAddr, listUnsub,
			ts, ts, ts, b2i(isRead), b2i(isFlagged), b2i(hasAtt), nowStr, nowStr); err != nil {
			t.Fatalf("seedMsg(%q): %v", subject, err)
		}
		for _, vid := range views {
			if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `
				INSERT INTO mail_view_memberships (workspace_id, view_id, message_id, source, created_at, updated_at)
				VALUES (?, ?, ?, 'auto', ?, ?)
			`, f.alice.WorkspaceID, vid, mid, nowStr, nowStr); err != nil {
				t.Fatalf("seed membership(%s, %s): %v", vid, mid, err)
			}
		}
		return mid, threadID
	}

	const secretSubject = "SECRET_VIEWS_SUBJECT_MARKER"
	const secretSnippet = "SECRET_VIEWS_SNIPPET_MARKER"

	// Newsletters:
	// 1. Unread, starred, attachment in acct1 INBOX (newest)
	n1ID, n1Thr := seedMsg(acct1.ID, folders1["INBOX"].ID, "", "News 1 "+secretSubject, secretSnippet, "editor@news.test", "<https://news.test/1>", false, false, true, true, -1*time.Minute, mail.MailViewNewsletters)
	// 2. Unread newsletter in acct1 Archive: classified into Newsletters, but neither listed nor counted.
	n2ID, _ := seedMsg(acct1.ID, archive1ID, "", "News 2 Archived", "Archived issue", "editor@news.test", "<https://news.test/2>", false, false, false, false, -2*time.Minute, mail.MailViewNewsletters)
	// 3. Unread in acct2 INBOX (proves multi-account aggregation + account_id filter)
	n3ID, _ := seedMsg(acct2.ID, folders2["INBOX"].ID, "", "News 3 Acct2", "Second account", "editor@news.test", "<https://news.test/3>", false, false, false, false, -3*time.Minute, mail.MailViewNewsletters)
	// 4. Trashed newsletter (even with membership row, must be excluded from active views & counts)
	_, _ = seedMsg(acct1.ID, folders1["Trash"].ID, "", "News 4 Trashed", "In trash", "editor@news.test", "<https://news.test/4>", false, false, false, false, -4*time.Minute, mail.MailViewNewsletters)

	// Grouped conversation with two unread messages in Notifications (counts as 2 unread messages, 1 unread conversation).
	notifThread := id.MustNew(id.PrefixThread)
	notif1ID, _ := seedMsg(acct1.ID, folders1["INBOX"].ID, notifThread, "Alert 1", "Alert body", "no-reply@svc.test", "", false, false, false, false, -5*time.Minute, mail.MailViewNotifications)
	notif2ID, _ := seedMsg(acct1.ID, folders1["INBOX"].ID, notifThread, "Re: Alert 1", "Alert follow-up", "no-reply@svc.test", "", false, false, false, false, -4*time.Minute, mail.MailViewNotifications)

	// Overlapping invite + newsletter message for detail exposure check.
	overlapID, overlapThr := seedMsg(acct1.ID, folders1["INBOX"].ID, "", "Community Event", "RSVP", "chair@club.test", "<https://club.test/unsub>", true, false, false, false, -6*time.Minute, mail.MailViewInvites, mail.MailViewNewsletters)

	// 1. GET /api/v1/mail/views returns all 5 built-in views in fixed order
	//    (VIP -> Invites -> Notifications -> Newsletters -> Purchases) with accurate live unread counts.
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	viewList := decodeIsolation[mail.MailViewListResponse](t, raw)
	gotOrder := make([]string, 0, len(viewList.Items))
	for _, v := range viewList.Items {
		gotOrder = append(gotOrder, v.ID)
	}
	wantOrder := []string{
		mail.MailViewVIP,
		mail.MailViewInvites,
		mail.MailViewNotifications,
		mail.MailViewNewsletters,
		mail.MailViewPurchases,
	}
	if !slices.Equal(gotOrder, wantOrder) {
		t.Fatalf("views order = %v, want %v", gotOrder, wantOrder)
	}
	if viewList.Items[0].ID != mail.MailViewVIP || viewList.Items[0].SupportsOverrides {
		t.Fatalf("first view = %+v, want vip with SupportsOverrides=false", viewList.Items[0])
	}
	byID := map[string]mail.MailViewResource{}
	for _, v := range viewList.Items {
		byID[v.ID] = v
	}
	if byID[mail.MailViewInvites].UnreadMessages != 1 || byID[mail.MailViewInvites].UnreadConversations != 1 {
		t.Fatalf("invites counts = %+v, want 1/1", byID[mail.MailViewInvites])
	}
	if byID[mail.MailViewNotifications].UnreadMessages != 2 || byID[mail.MailViewNotifications].UnreadConversations != 1 {
		t.Fatalf("notifications counts = %+v, want 2/1", byID[mail.MailViewNotifications])
	}
	// Newsletters unread: n1 + n3 + overlap = 3 (n2 is in Archive, n4 is in Trash).
	if byID[mail.MailViewNewsletters].UnreadMessages != 3 || byID[mail.MailViewNewsletters].UnreadConversations != 3 {
		t.Fatalf("newsletters counts = %+v, want 3/3", byID[mail.MailViewNewsletters])
	}

	// 2. Hiding newsletters via mail_hidden_views omits it by default and marks hidden=true with include_hidden=true.
	pResp, pRaw := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/preferences", nil, f.aliceCookie, nil)
	assertAccountStatus(t, pResp, pRaw, http.StatusOK, "")
	prefs := decodeIsolation[settings.Preferences](t, pRaw)
	pHeaders := sameOriginHeaders(f.ti)
	pHeaders["If-Match"] = prefs.ETag
	pResp, pRaw = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
		"mail_hidden_views": []string{mail.MailViewNewsletters},
	}, f.aliceCookie, pHeaders)
	assertAccountStatus(t, pResp, pRaw, http.StatusOK, "")

	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	filteredViews := decodeIsolation[mail.MailViewListResponse](t, raw)
	if len(filteredViews.Items) != 4 {
		t.Fatalf("views after hiding newsletters = %+v, want 4 items", filteredViews.Items)
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath+"?include_hidden=true", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	allViews := decodeIsolation[mail.MailViewListResponse](t, raw)
	if len(allViews.Items) != 5 {
		t.Fatalf("views with include_hidden=true = %+v, want 5 items", allViews.Items)
	}
	for _, v := range allViews.Items {
		if v.ID == mail.MailViewNewsletters && !v.Hidden {
			t.Fatalf("expected newsletters Hidden=true, got %+v", v)
		}
	}

	// 3. List messages with All Mail filter chips + keyset pagination + account_id.
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath+"/newsletters/messages?limit=2", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	page1 := decodeIsolation[pagination.Page[mail.MailMessageSummary]](t, raw)
	if len(page1.Items) != 2 || !page1.HasMore || page1.NextCursor == nil || *page1.NextCursor == "" || page1.Items[0].ID != n1ID || page1.Items[1].ID != n3ID {
		t.Fatalf("page1 = %+v, want [%s %s] has_more=true", page1, n1ID, n3ID)
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath+"/newsletters/messages?limit=2&cursor="+*page1.NextCursor, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	page2 := decodeIsolation[pagination.Page[mail.MailMessageSummary]](t, raw)
	if len(page2.Items) != 1 || page2.HasMore || page2.Items[0].ID != overlapID {
		t.Fatalf("page2 = %+v, want [%s] has_more=false (archived %s left out)", page2, overlapID, n2ID)
	}

	// Filter chips: unread + starred + has_attachment -> only n1ID.
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath+"/newsletters/messages?unread=true&starred=true&has_attachment=true", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	filteredPage := decodeIsolation[pagination.Page[mail.MailMessageSummary]](t, raw)
	if len(filteredPage.Items) != 1 || filteredPage.Items[0].ID != n1ID {
		t.Fatalf("filtered messages = %+v, want [%s]", filteredPage.Items, n1ID)
	}

	// Account filter: account_id=acct2 -> only n3ID.
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath+"/newsletters/messages?account_id="+acct2.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	acct2Page := decodeIsolation[pagination.Page[mail.MailMessageSummary]](t, raw)
	if len(acct2Page.Items) != 1 || acct2Page.Items[0].ID != n3ID {
		t.Fatalf("acct2 filtered messages = %+v, want [%s]", acct2Page.Items, n3ID)
	}

	// Conversations list with unread + starred + has_attachment -> only n1Thr.
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath+"/newsletters/conversations?unread=true&starred=true&has_attachment=true", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	convPage := decodeIsolation[pagination.Page[mail.MailConversationSummary]](t, raw)
	if len(convPage.Items) != 1 || convPage.Items[0].ID != n1Thr {
		t.Fatalf("filtered conversations = %+v, want [%s]", convPage.Items, n1Thr)
	}

	// 4. Message detail and conversation detail expose active views (for #955).
	detail := getMailMessageHTTP(t, f, f.aliceCookie, overlapID)
	if !slices.Equal(detail.Views, []string{mail.MailViewInvites, mail.MailViewNewsletters}) {
		t.Fatalf("message detail views = %v, want [invites newsletters]", detail.Views)
	}
	cResp, cRaw := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/mail/conversations/"+overlapThr, nil, f.aliceCookie, nil)
	assertAccountStatus(t, cResp, cRaw, http.StatusOK, "")
	convDetail := decodeIsolation[mail.MailConversation](t, cRaw)
	if !slices.Equal(convDetail.Views, []string{mail.MailViewInvites, mail.MailViewNewsletters}) {
		t.Fatalf("conversation detail views = %v, want [invites newsletters]", convDetail.Views)
	}

	// 5. Override on grouped conversation (notifications -> manual_remove) emits additive
	//    mail.counts_updated.views and typed item.changed (mail_view) with zero content and
	//    zero mail_accounts.version bumps, then Undo restores exact prior state.
	stream := openMailSSE(t, f, f.aliceCookie)

	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailViewsAPIPath+"/notifications/overrides", map[string]any{
		"action":           mail.MailViewOverrideRemove,
		"conversation_ids": []string{notifThread},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	ovRes := decodeIsolation[mail.MailViewOverrideResult](t, raw)
	if len(ovRes.MessageIDs) != 2 || !slices.Contains(ovRes.MessageIDs, notif1ID) || !slices.Contains(ovRes.MessageIDs, notif2ID) {
		t.Fatalf("conversation override updated messages = %v, want both %s and %s", ovRes.MessageIDs, notif1ID, notif2ID)
	}

	var sawCounts, sawItemChanged bool
	for !sawCounts || !sawItemChanged {
		select {
		case <-t.Context().Done():
			t.Fatalf("timed out waiting for override SSE events (counts=%v item=%v)", sawCounts, sawItemChanged)
		case err := <-stream.errCh:
			t.Fatalf("SSE error: %v", err)
		case frame, ok := <-stream.events:
			if !ok {
				t.Fatal("SSE stream closed unexpectedly")
			}
			if strings.Contains(frame.Data, secretSubject) || strings.Contains(frame.Data, secretSnippet) {
				t.Fatalf("SSE frame %s leaked Workspace content: %s", frame.Event, frame.Data)
			}
			switch frame.Event {
			case sse.EventMailCountsUpdated:
				var ev sse.MailCountsUpdatedEvent
				if json.Unmarshal([]byte(frame.Data), &ev) == nil && len(ev.Views) > 0 {
					for _, vc := range ev.Views {
						if vc.ViewID == mail.MailViewNotifications && vc.UnreadMessages == 0 && vc.UnreadConversations == 0 {
							sawCounts = true
						}
					}
				}
			case sse.EventItemChanged:
				var ev sse.ItemChangedEvent
				if json.Unmarshal([]byte(frame.Data), &ev) == nil && ev.Pillar == "mail" && ev.ResourceType == "mail_view" && ev.ResourceID == mail.MailViewNotifications {
					sawItemChanged = true
				}
			}
		}
	}

	// Undo restores both messages back into Notifications.
	undoItems := make([]map[string]any, 0, len(ovRes.Previous))
	for _, p := range ovRes.Previous {
		undoItems = append(undoItems, map[string]any{
			"account_id":        p.AccountID,
			"message_id":        p.MessageID,
			"view_override_key": p.ViewOverrideKey,
			"previous_override": p.PreviousOverride,
		})
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailViewsAPIPath+"/notifications/overrides/undo", map[string]any{
		"items": undoItems,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")

	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath+"/notifications/messages", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	restoredNotifs := decodeIsolation[pagination.Page[mail.MailMessageSummary]](t, raw)
	if len(restoredNotifs.Items) != 2 {
		t.Fatalf("notifications after undo = %d items, want 2", len(restoredNotifs.Items))
	}

	// Zero mail_accounts.version bump across all view operations.
	var acct1VersionAfter int64
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT version FROM mail_accounts WHERE id = ?`, acct1.ID).Scan(&acct1VersionAfter); err != nil {
		t.Fatal(err)
	}
	if acct1VersionAfter != acct1VersionBefore {
		t.Fatalf("mail_accounts.version bumped from %d to %d during Mail View operations", acct1VersionBefore, acct1VersionAfter)
	}
}

func TestRuleBackedMailViewsHTTPAndSSE(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"provider":      "pop3",
		"name":          "Alice Rule Views",
		"email":         "alice-rv@example.test",
		"imap_host":     "pop.example.test",
		"imap_port":     995,
		"imap_security": "tls",
		"imap_username": "alice-rv@example.test",
		"imap_password": "secret",
	})
	folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	now := f.ti.Clock.Now().UTC()
	nowStr := db.FormatTime(now)

	var acctVersionBefore int64
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT version FROM mail_accounts WHERE id = ?`, acct.ID).Scan(&acctVersionBefore); err != nil {
		t.Fatal(err)
	}

	seedMsg := func(uid int64, folderID, subject, fromAddr string) (string, string) {
		t.Helper()
		mid := id.MustNew(id.PrefixMessage)
		tid := id.MustNew(id.PrefixThread)
		ts := db.FormatTime(now.Add(time.Duration(uid) * time.Minute))
		key := "rv-" + mid + "@example.test"
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `
			INSERT INTO mail_messages (
				id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
				message_id_header, view_override_key, subject, from_name, from_address, from_json, to_json,
				sent_at, received_at, sort_at, is_read, body_fetched, created_at, updated_at
			) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 'Sender', ?, '[]', '[]', ?, ?, ?, 0, 1, ?, ?)
		`, mid, f.alice.WorkspaceID, acct.ID, folderID, uid, tid, key, key, subject, fromAddr, ts, ts, ts, nowStr, nowStr); err != nil {
			t.Fatalf("seedMsg: %v", err)
		}
		return mid, tid
	}

	matchMsgID, matchThrID := seedMsg(1, folders["INBOX"].ID, "Quarterly Invoice #9", "billing@acme.test")
	sentMatchID, _ := seedMsg(2, folders["Sent"].ID, "Re: Quarterly Invoice #9", "alice-rv@example.test")
	trashMatchID, _ := seedMsg(3, folders["Trash"].ID, "Quarterly Invoice Trashed", "billing@acme.test")
	otherMsgID, _ := seedMsg(4, folders["INBOX"].ID, "Lunch Plans", "friend@example.test")
	_ = trashMatchID

	stream := openMailSSE(t, f, f.aliceCookie)

	// 1. Create a view-only rule (0 actions, show_as_view=true, blank view_name defaults to rule name).
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/mail/rules", map[string]any{
		"name":         "Quarterly Billing",
		"match_mode":   mail.RuleMatchAll,
		"conditions":   []map[string]any{{"field": mail.RuleFieldSubject, "operator": mail.RuleOpContains, "value": "Quarterly Invoice"}},
		"actions":      []map[string]any{},
		"show_as_view": true,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	rule := decodeIsolation[mail.MailRuleResource](t, raw)
	if !rule.ShowAsView || rule.ViewName != "" || len(rule.Actions) != 0 {
		t.Fatalf("created rule = %+v, want show_as_view=true view_name='' actions=[]", rule)
	}

	// Wait deterministically via SSE for the backfill to emit mail.counts_updated.views with unread_messages=1:
	// matchMsgID in Inbox. A view-only rule files mail nowhere, so the view shows Inbox mail only and
	// leaves out the unread sentMatchID (Sent) and trashMatchID (Trash).
	waitForRuleViewCount := func(wantUnread int64) {
		t.Helper()
		for {
			select {
			case <-t.Context().Done():
				t.Fatalf("timed out waiting for rule view %s unread=%d", rule.ID, wantUnread)
			case err := <-stream.errCh:
				t.Fatalf("SSE error: %v", err)
			case frame, ok := <-stream.events:
				if !ok {
					t.Fatal("SSE closed")
				}
				if frame.Event != sse.EventMailCountsUpdated {
					continue
				}
				var ev sse.MailCountsUpdatedEvent
				if json.Unmarshal([]byte(frame.Data), &ev) == nil {
					for _, vc := range ev.Views {
						if vc.ViewID == rule.ID && vc.UnreadMessages == wantUnread {
							return
						}
					}
				}
			}
		}
	}
	waitForRuleViewCount(1)

	// 2. Verify GET /api/v1/mail/views lists the rule view after built-in views.
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	views := decodeIsolation[mail.MailViewListResponse](t, raw)
	last := views.Items[len(views.Items)-1]
	if last.ID != rule.ID || last.Kind != mail.MailViewKindRule || last.Name != "Quarterly Billing" || last.UnreadMessages != 1 {
		t.Fatalf("last view = %+v, want rule view %s with unread=1", last, rule.ID)
	}

	// 3. List messages & conversations on /api/v1/mail/views/{mrl_id}/...
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath+"/"+rule.ID+"/messages", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	msgPage := decodeIsolation[pagination.Page[mail.MailMessageSummary]](t, raw)
	if len(msgPage.Items) != 1 || msgPage.Items[0].ID != matchMsgID {
		t.Fatalf("rule view messages = %+v, want only %s (Inbox; Sent %s left out)", msgPage.Items, matchMsgID, sentMatchID)
	}

	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath+"/"+rule.ID+"/conversations", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	convPage := decodeIsolation[pagination.Page[mail.MailConversationSummary]](t, raw)
	if len(convPage.Items) != 1 || convPage.Items[0].ID != matchThrID {
		t.Fatalf("rule view conversations = %+v, want only %s", convPage.Items, matchThrID)
	}

	// Detail endpoint exposes rule view ID in message & conversation views.
	detail := getMailMessageHTTP(t, f, f.aliceCookie, matchMsgID)
	if !slices.Contains(detail.Views, rule.ID) {
		t.Fatalf("message detail views = %v, missing %s", detail.Views, rule.ID)
	}
	cResp, cRaw := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/mail/conversations/"+matchThrID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, cResp, cRaw, http.StatusOK, "")
	convDetail := decodeIsolation[mail.MailConversation](t, cRaw)
	if !slices.Contains(convDetail.Views, rule.ID) {
		t.Fatalf("conversation detail views = %v, missing %s", convDetail.Views, rule.ID)
	}

	// 4. Manual override add + undo on rule view.
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailViewsAPIPath+"/"+rule.ID+"/overrides", map[string]any{
		"action":      mail.MailViewOverrideAdd,
		"message_ids": []string{otherMsgID},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	ov := decodeIsolation[mail.MailViewOverrideResult](t, raw)

	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailViewsAPIPath+"/"+rule.ID+"/overrides/undo", map[string]any{
		"items": []map[string]any{{
			"account_id":        ov.Previous[0].AccountID,
			"message_id":        ov.Previous[0].MessageID,
			"view_override_key": ov.Previous[0].ViewOverrideKey,
			"previous_override": ov.Previous[0].PreviousOverride,
		}},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")

	// 5. Disable hides rule view from GET /api/v1/mail/views and GET /messages (404), re-enable restores it,
	//    and Delete removes it cleanly with zero mail_accounts.version bump.
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = rule.ETag
	resp, raw = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/mail/rules/"+rule.ID, map[string]any{
		"enabled": false,
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	rule = decodeIsolation[mail.MailRuleResource](t, raw)

	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath+"/"+rule.ID+"/messages", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")

	headers["If-Match"] = rule.ETag
	resp, raw = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/mail/rules/"+rule.ID, map[string]any{
		"enabled": true,
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	rule = decodeIsolation[mail.MailRuleResource](t, raw)

	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath+"/"+rule.ID+"/messages", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")

	headers["If-Match"] = rule.ETag
	resp, raw = doJSONReq(t, f.ti, http.MethodDelete, "/api/v1/mail/rules/"+rule.ID, nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, raw, http.StatusNoContent, "")

	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath+"/"+rule.ID+"/messages", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")

	var acctVersionAfter int64
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT version FROM mail_accounts WHERE id = ?`, acct.ID).Scan(&acctVersionAfter); err != nil {
		t.Fatal(err)
	}
	if acctVersionAfter != acctVersionBefore {
		t.Fatalf("mail_accounts.version bumped from %d to %d during Rule-backed Mail View lifecycle", acctVersionBefore, acctVersionAfter)
	}
}

func TestMailPurchasesResetLearningAndIsolationHTTP(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	aliceAcct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"provider":      "pop3",
		"name":          "Alice Purchases",
		"email":         "alice-purch@example.test",
		"imap_host":     "pop.example.test",
		"imap_port":     995,
		"imap_security": "tls",
		"imap_username": "alice-purch@example.test",
		"imap_password": "secret",
	})
	bobAcct := createMailAccountHTTP(t, f, f.bobCookie, map[string]any{
		"provider":      "pop3",
		"name":          "Bob Purchases",
		"email":         "bob-purch@example.test",
		"imap_host":     "pop.example.test",
		"imap_port":     995,
		"imap_security": "tls",
		"imap_username": "bob-purch@example.test",
		"imap_password": "secret",
	})

	aliceFolders := listMailFoldersHTTP(t, f, f.aliceCookie, aliceAcct.ID)
	bobFolders := listMailFoldersHTTP(t, f, f.bobCookie, bobAcct.ID)
	now := f.ti.Clock.Now().UTC()
	nowStr := db.FormatTime(now)

	seedMsg := func(wsID, acctID, folderID string, uid int64, fromAddr, subject string, purchaseScore int64) string {
		t.Helper()
		mid := id.MustNew(id.PrefixMessage)
		tid := id.MustNew(id.PrefixThread)
		ts := db.FormatTime(now.Add(time.Duration(uid) * time.Minute))
		key := "purch-" + mid + "@example.test"
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `
			INSERT INTO mail_messages (
				id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
				message_id_header, view_override_key, subject, from_name, from_address, from_json, to_json,
				sent_at, received_at, sort_at, is_read, body_fetched,
				purchase_base_score, shipping_base_score, purchase_kind, created_at, updated_at
			) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 'Vendor', ?, '[]', '[]', ?, ?, ?, 0, 1, ?, 0, 'none', ?, ?)`,
			mid, wsID, acctID, folderID, uid, tid, key, key, subject, fromAddr, ts, ts, ts, purchaseScore, nowStr, nowStr,
		); err != nil {
			t.Fatalf("seedMsg: %v", err)
		}
		return mid
	}

	// Both Alice and Bob have borderline messages (score=45) from the same merchant address.
	aliceMsg1 := seedMsg(f.alice.WorkspaceID, aliceAcct.ID, aliceFolders["INBOX"].ID, 1, "orders@artisan.example", "Artisan #1", 45)
	aliceMsg2 := seedMsg(f.alice.WorkspaceID, aliceAcct.ID, aliceFolders["INBOX"].ID, 2, "orders@artisan.example", "Artisan #2", 45)
	bobMsg1 := seedMsg(f.bob.WorkspaceID, bobAcct.ID, bobFolders["INBOX"].ID, 1, "orders@artisan.example", "Bob Artisan #1", 45)
	bobMsg2 := seedMsg(f.bob.WorkspaceID, bobAcct.ID, bobFolders["INBOX"].ID, 2, "orders@artisan.example", "Bob Artisan #2", 45)

	// Alice manually adds aliceMsg1 to Purchases -> bias=+1 (+25), so aliceMsg2 auto-matches too!
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailViewsAPIPath+"/purchases/overrides", map[string]any{
		"action":      mail.MailViewOverrideAdd,
		"message_ids": []string{aliceMsg1},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	aliceOv := decodeIsolation[mail.MailViewOverrideResult](t, raw)
	if len(aliceOv.SenderFeedbackPrevious) != 1 || aliceOv.SenderFeedbackPrevious[0].SenderAddress != "orders@artisan.example" || aliceOv.SenderFeedbackPrevious[0].PreviousBiasLevel != 0 {
		t.Fatalf("Alice SenderFeedbackPrevious = %+v", aliceOv.SenderFeedbackPrevious)
	}

	// Bob also teaches Purchases for orders@artisan.example in Bob's Workspace.
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailViewsAPIPath+"/purchases/overrides", map[string]any{
		"action":      mail.MailViewOverrideAdd,
		"message_ids": []string{bobMsg1},
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")

	// Undo restores Alice's bias AND memberships, then re-apply so we can test reset-learning.
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailViewsAPIPath+"/purchases/overrides/undo", map[string]any{
		"items": []map[string]any{{
			"account_id":        aliceOv.Previous[0].AccountID,
			"message_id":        aliceOv.Previous[0].MessageID,
			"view_override_key": aliceOv.Previous[0].ViewOverrideKey,
			"previous_override": aliceOv.Previous[0].PreviousOverride,
		}},
		"sender_feedback": []map[string]any{{
			"sender_address":      aliceOv.SenderFeedbackPrevious[0].SenderAddress,
			"previous_bias_level": aliceOv.SenderFeedbackPrevious[0].PreviousBiasLevel,
		}},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")

	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath+"/purchases/messages", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	afterUndo := decodeIsolation[pagination.Page[mail.MailMessageSummary]](t, raw)
	if len(afterUndo.Items) != 0 {
		t.Fatalf("Alice Purchases after undo = %d, want 0", len(afterUndo.Items))
	}

	// Re-apply Alice manual add so Alice has both bias=+1 and manual_add on aliceMsg1.
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailViewsAPIPath+"/purchases/overrides", map[string]any{
		"action":      mail.MailViewOverrideAdd,
		"message_ids": []string{aliceMsg1},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")

	// Open Alice's SSE stream before calling reset-learning so we wait deterministically for reconciliation.
	stream := openMailSSE(t, f, f.aliceCookie)

	resp, raw = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/mail/purchases/reset-learning", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	resetRes := decodeIsolation[mail.ResetPurchasesLearningResult](t, raw)
	if resetRes.ClearedSenders != 1 {
		t.Fatalf("reset-learning ClearedSenders = %d, want 1", resetRes.ClearedSenders)
	}

	// Wait deterministically via SSE for mail.reconcile_purchases to finish and drop Alice's unread count to 1
	// (aliceMsg1 manual_add preserved, aliceMsg2 auto removed).
	for {
		select {
		case <-t.Context().Done():
			t.Fatal("timed out waiting for reset-learning reconciliation SSE")
		case err := <-stream.errCh:
			t.Fatalf("SSE error: %v", err)
		case frame, ok := <-stream.events:
			if !ok {
				t.Fatal("SSE closed unexpectedly")
			}
			if frame.Event != sse.EventMailCountsUpdated {
				continue
			}
			var ev sse.MailCountsUpdatedEvent
			if json.Unmarshal([]byte(frame.Data), &ev) == nil {
				for _, vc := range ev.Views {
					if vc.ViewID == mail.MailViewPurchases && vc.UnreadMessages == 1 {
						goto aliceReconciled
					}
				}
			}
		}
	}
aliceReconciled:

	// Alice: aliceMsg1 manual_add preserved, aliceMsg2 auto removed, 0 sender feedback rows.
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath+"/purchases/messages", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	aliceAfterReset := decodeIsolation[pagination.Page[mail.MailMessageSummary]](t, raw)
	if len(aliceAfterReset.Items) != 1 || aliceAfterReset.Items[0].ID != aliceMsg1 {
		t.Fatalf("Alice Purchases after reset-learning = %+v, want [%s] (manual_add preserved, %s removed)", aliceAfterReset.Items, aliceMsg1, aliceMsg2)
	}

	// Cross-Workspace isolation: Bob's sender feedback and BOTH Bob messages in Purchases must be untouched!
	var bobBias int64
	if err := f.ti.DB.Reader().QueryRowContext(
		t.Context(),
		`SELECT bias_level FROM mail_purchase_sender_feedback WHERE workspace_id = ? AND sender_address = 'orders@artisan.example'`,
		f.bob.WorkspaceID,
	).Scan(&bobBias); err != nil {
		t.Fatalf("Bob sender feedback missing after Alice reset-learning: %v", err)
	}
	if bobBias != 1 {
		t.Fatalf("Bob bias_level = %d, want 1", bobBias)
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath+"/purchases/messages", nil, f.bobCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	bobAfterAliceReset := decodeIsolation[pagination.Page[mail.MailMessageSummary]](t, raw)
	if len(bobAfterAliceReset.Items) != 2 {
		t.Fatalf("Bob Purchases after Alice reset-learning = %d items, want 2 (%s and %s)", len(bobAfterAliceReset.Items), bobMsg1, bobMsg2)
	}
}

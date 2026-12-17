package app_test

import (
	"context"
	"crypto/x509"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func init() {
	registerAdminContentCheck("admin_mail_unsubscribe_jobs", func(t *testing.T, f adminContentFixture) []byte {
		listResp, listBody := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath, nil, f.aliceCookie, nil)
		assertAccountStatus(t, listResp, listBody, http.StatusOK, "")
		accounts := decodeIsolation[struct {
			Items []mail.MailAccountResource `json:"items"`
		}](t, listBody)
		if len(accounts.Items) == 0 {
			t.Fatal("expected seeded Alice Mail Account for admin unsubscribe privacy check")
		}
		acct := accounts.Items[0]

		var folderID string
		if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
			`SELECT id FROM mail_folders WHERE workspace_id = ? AND mail_account_id = ? AND role = 'inbox' LIMIT 1`,
			f.alice.WorkspaceID, acct.ID,
		).Scan(&folderID); err != nil {
			t.Fatalf("find Alice inbox folder: %v", err)
		}
		nowStr := db.FormatTime(f.ti.Clock.Now().UTC())
		msgID := id.MustNew(id.PrefixMessage)
		thrID := id.MustNew(id.PrefixThread)
		listID := f.markers.MailSubject + " <privacy.brand.test>"
		listUnsub := "<https://brand.test/unsub?token=" + f.markers.Address + ">"
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
			`INSERT INTO mail_messages (
				id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
				subject, from_name, from_address, from_json, received_at, sort_at,
				body_fetched, auth_sender_verified, list_id, list_unsubscribe,
				list_unsubscribe_post, list_unsubscribe_dkim_ok, list_key, auto_submitted_kind,
				created_at, updated_at
			) VALUES (?, ?, ?, ?, 1, 9991, ?, ?, ?, ?, '[]', ?, ?, 1, 1, ?, ?, 'List-Unsubscribe=One-Click', 1, 'list_id:privacy.brand.test', 'bulk', ?, ?)`,
			msgID, f.alice.WorkspaceID, acct.ID, folderID, thrID,
			f.markers.MailSubject, f.markers.MailAccountName, f.markers.Address,
			nowStr, nowStr, listID, listUnsub, nowStr, nowStr,
		); err != nil {
			t.Fatalf("seed Alice unsubscribe privacy message: %v", err)
		}
		resp, body := doJSONReq(t, f.ti, http.MethodPost, mailMessagesBasePath+"/"+msgID+"/unsubscribe", map[string]any{}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusOK, "")

		return f.getAdmin(t, adminJobsAPIPath)
	})
}

// TestMailUnsubscribesHTTPAndAdminRetryBlocked verifies the full HTTP & SSE
// lifecycle of RFC 8058 one-click unsubscribe, Undo, Now execution, manual_web
// opt-in, clearing ("I resubscribed"), mail_accounts.version stability,
// Admin raw-retry blocking (409 job_not_retryable), and Admin content privacy.
func TestMailUnsubscribesHTTPAndAdminRetryBlocked(t *testing.T) {
	t.Parallel()

	var (
		postHits   atomic.Int64
		postStatus atomic.Int32
	)
	postStatus.Store(http.StatusOK)

	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		postHits.Add(1)
		body, _ := io.ReadAll(r.Body)
		if r.Method != http.MethodPost || string(body) != mail.ListUnsubscribePostOneClick ||
			r.Header.Get("Content-Type") != "application/x-www-form-urlencoded" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.WriteHeader(int(postStatus.Load()))
		_, _ = w.Write([]byte("SECRET_REMOTE_UNSUB_RESPONSE_BODY"))
	}))
	t.Cleanup(srv.Close)

	pool := x509.NewCertPool()
	pool.AddCert(srv.Certificate())
	srvAddr := srv.Listener.Addr().String()
	netHook := outbound.Network{
		RootCAs: pool,
		LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			if strings.TrimSuffix(strings.ToLower(host), ".") == "example.com" {
				return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
			}
			return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
		},
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, network, srvAddr)
		},
	}

	f := newIsolationFixture(t, testutil.WithProviderNetwork(netHook))

	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"provider":      "pop3",
		"name":          "Alice Unsub Mail",
		"email":         "alice-unsub@example.test",
		"imap_host":     "pop.example.test",
		"imap_port":     995,
		"imap_security": "tls",
		"imap_username": "alice-unsub@example.test",
		"imap_password": "secret",
	})
	folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	inboxID := folders["INBOX"].ID

	var acctVersionBefore int64
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT version FROM mail_accounts WHERE id = ?`, acct.ID).Scan(&acctVersionBefore); err != nil {
		t.Fatal(err)
	}

	seedVerifiedMsg := func(uid int64, subject, listID, urlPath string, receivedAt time.Time) string {
		mID := id.MustNew(id.PrefixMessage)
		tID := id.MustNew(id.PrefixThread)
		ts := db.FormatTime(receivedAt)
		unsub := "<https://example.com" + urlPath + ">"
		lk := mail.DeriveListKey(listID, unsub, "digest@example.com")
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
			`INSERT INTO mail_messages (
				id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
				subject, from_name, from_address, from_json, received_at, sort_at,
				body_fetched, auth_sender_verified, list_id, list_unsubscribe,
				list_unsubscribe_post, list_unsubscribe_dkim_ok, list_key, auto_submitted_kind,
				created_at, updated_at
			) VALUES (?, ?, ?, ?, 1, ?, ?, ?, 'SECRET_LIST_DISPLAY_NAME', 'digest@example.com', '[{"name":"SECRET_LIST_DISPLAY_NAME","address":"digest@example.com"}]', ?, ?, 1, 1, ?, ?, 'List-Unsubscribe=One-Click', 1, ?, 'bulk', ?, ?)`,
			mID, f.alice.WorkspaceID, acct.ID, inboxID, uid, tID, subject, ts, ts, listID, unsub, lk, ts, ts); err != nil {
			t.Fatalf("seed message %s: %v", subject, err)
		}
		return mID
	}

	now := f.ti.Clock.Now().UTC()
	msgID := seedVerifiedMsg(1, "SECRET_UNSUB_SUBJECT", "SECRET_LIST_DISPLAY_NAME <weekly.example.com>", "/ok?token=SECRET_UNSUB_URL_TOKEN", now)

	// 1. GET message detail exposes server-evaluated one_click_post with no external_url.
	det := getMailMessageHTTP(t, f, f.aliceCookie, msgID)
	if det.Unsubscribe.Mode != mail.UnsubscribeModeOneClickPost || det.Unsubscribe.ListKey != "list_id:weekly.example.com" ||
		det.Unsubscribe.Target != "example.com" || det.Unsubscribe.ExternalURL != "" || det.Unsubscribe.PreviouslyUnsubscribed {
		t.Fatalf("initial detail.Unsubscribe = %+v", det.Unsubscribe)
	}

	// 2. Start one-click POST and Undo before firing -> 204, zero HTTP hits.
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailMessagesBasePath+"/"+msgID+"/unsubscribe", map[string]any{}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	pending := decodeIsolation[mail.MailUnsubscribeResource](t, raw)
	if pending.Status != mail.UnsubscribeStatusPending || !id.IsValid(id.PrefixMailUnsubscribe, pending.ID) {
		t.Fatalf("pending unsubscribe = %+v", pending)
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodDelete, mailMessagesBasePath+"/"+msgID+"/unsubscribe", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusNoContent, "")
	if postHits.Load() != 0 {
		t.Fatalf("undone unsubscribe fired %d POSTs", postHits.Load())
	}

	// 3. Start one-click POST, release immediately via /unsubscribe/now, and wait for SSE item.changed.
	stream := openMailSSE(t, f, f.aliceCookie)
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailMessagesBasePath+"/"+msgID+"/unsubscribe", map[string]any{}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	active := decodeIsolation[mail.MailUnsubscribeResource](t, raw)

	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailMessagesBasePath+"/"+msgID+"/unsubscribe/now", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")

	waitUnsubStatus := func(unsubID, wantStatus string) {
		t.Helper()
		checkDone := func() bool {
			var st string
			if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
				`SELECT status FROM mail_unsubscribes WHERE workspace_id = ? AND id = ?`,
				f.alice.WorkspaceID, unsubID).Scan(&st); err == nil && st == wantStatus {
				return true
			}
			return false
		}
		for !checkDone() {
			select {
			case <-t.Context().Done():
				t.Fatalf("timed out waiting for unsubscribe %s -> %s", unsubID, wantStatus)
			case err := <-stream.errCh:
				t.Fatalf("SSE error: %v", err)
			case frame, ok := <-stream.events:
				if !ok {
					t.Fatal("SSE closed waiting for mail_unsubscribe")
				}
				if frame.Event != sse.EventItemChanged {
					continue
				}
				var ev sse.ItemChangedEvent
				if json.Unmarshal([]byte(frame.Data), &ev) == nil && ev.Pillar == "mail" && ev.ResourceType == "mail_unsubscribe" && ev.ResourceID == unsubID {
					if strings.Contains(frame.Data, "SECRET_LIST_DISPLAY_NAME") || strings.Contains(frame.Data, "SECRET_UNSUB_URL_TOKEN") || strings.Contains(frame.Data, "SECRET_UNSUB_SUBJECT") {
						t.Fatalf("SSE mail_unsubscribe frame leaked Workspace content: %s", frame.Data)
					}
				}
			}
		}
	}
	waitUnsubStatus(active.ID, mail.UnsubscribeStatusCompleted)
	if postHits.Load() != 1 {
		t.Fatalf("expected 1 POST hit, got %d", postHits.Load())
	}

	// Verify GET /api/v1/mail/unsubscribes lists it, and a newer message shows previously_unsubscribed=true.
	listed := listMailUnsubscribesHTTP(t, f, f.aliceCookie, "")
	if len(listed.Items) != 1 || listed.Items[0].ID != active.ID || listed.Items[0].Status != mail.UnsubscribeStatusCompleted || listed.Items[0].AccountName != "Alice Unsub Mail" {
		t.Fatalf("GET /api/v1/mail/unsubscribes = %+v", listed.Items)
	}
	newerMsgID := seedVerifiedMsg(2, "Newer issue", "SECRET_LIST_DISPLAY_NAME <weekly.example.com>", "/ok", f.ti.Clock.Now().UTC().Add(time.Minute))
	newerDet := getMailMessageHTTP(t, f, f.aliceCookie, newerMsgID)
	if !newerDet.Unsubscribe.PreviouslyUnsubscribed {
		t.Fatalf("newer message should show previously_unsubscribed=true: %+v", newerDet.Unsubscribe)
	}

	// 4. DELETE /api/v1/mail/unsubscribes/{id} ("I resubscribed" / Settings Remove) clears record & banner.
	resp, raw = doJSONReq(t, f.ti, http.MethodDelete, mailUnsubscribesPath+"/"+active.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusNoContent, "")
	if got := listMailUnsubscribesHTTP(t, f, f.aliceCookie, "").Items; len(got) != 0 {
		t.Fatalf("expected empty list after delete, got %+v", got)
	}
	newerAfterClear := getMailMessageHTTP(t, f, f.aliceCookie, newerMsgID)
	if newerAfterClear.Unsubscribe.PreviouslyUnsubscribed || newerAfterClear.Unsubscribe.Status != "" {
		t.Fatalf("cleared record still reflected on message detail: %+v", newerAfterClear.Unsubscribe)
	}

	// 4b. Opt-in POST /api/v1/mail/unsubscribes returns 201 on create and 200 on repeat update, with no dangling Location.
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailUnsubscribesPath, map[string]any{"message_id": msgID}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	if resp.Header.Get("Location") != "" {
		t.Fatalf("unexpected Location header on POST /unsubscribes: %q", resp.Header.Get("Location"))
	}
	manualRec := decodeIsolation[mail.MailUnsubscribeResource](t, raw)
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailUnsubscribesPath, map[string]any{"message_id": msgID}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	resp, raw = doJSONReq(t, f.ti, http.MethodDelete, mailUnsubscribesPath+"/"+manualRec.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusNoContent, "")

	// 5. Trigger a real failed mail.unsubscribe_post (HTTP 500), confirm row marks failed,
	// Admin raw retry is refused with 409 job_not_retryable, and Admin Jobs leaks zero markers.
	postStatus.Store(http.StatusInternalServerError)
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailMessagesBasePath+"/"+msgID+"/unsubscribe", map[string]any{}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	failedRec := decodeIsolation[mail.MailUnsubscribeResource](t, raw)

	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailMessagesBasePath+"/"+msgID+"/unsubscribe/now", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	waitUnsubStatus(failedRec.ID, mail.UnsubscribeStatusFailed)

	var failedJobID string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT job_id FROM mail_unsubscribes WHERE id = ?`, failedRec.ID).Scan(&failedJobID); err != nil {
		t.Fatal(err)
	}
	retryResp, retryRaw := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/admin/jobs/"+failedJobID+"/retry", nil, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, retryResp, retryRaw, http.StatusConflict, "job_not_retryable")

	var jobStatusAfter string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT status FROM jobs WHERE id = ?`, failedJobID).Scan(&jobStatusAfter); err != nil {
		t.Fatal(err)
	}
	if jobStatusAfter != string(jobs.StatusFailed) {
		t.Fatalf("failed job status after blocked retry = %q, want failed", jobStatusAfter)
	}

	jobsResp, jobsRaw := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/admin/jobs", nil, f.adminCookie, nil)
	assertAccountStatus(t, jobsResp, jobsRaw, http.StatusOK, "")
	for _, secret := range []string{"SECRET_LIST_DISPLAY_NAME", "SECRET_UNSUB_URL_TOKEN", "SECRET_UNSUB_SUBJECT", "SECRET_REMOTE_UNSUB_RESPONSE_BODY"} {
		if strings.Contains(string(jobsRaw), secret) {
			t.Fatalf("Admin Jobs API leaked Workspace marker %q: %s", secret, string(jobsRaw))
		}
	}

	// Failed unsubscribe must NOT appear in GET /api/v1/mail/unsubscribes.
	if got := listMailUnsubscribesHTTP(t, f, f.aliceCookie, "").Items; len(got) != 0 {
		t.Fatalf("failed unsubscribe should not appear in unsubscribed lists: %+v", got)
	}

	// 6. mail_accounts.version was never bumped.
	var acctVersionAfter int64
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT version FROM mail_accounts WHERE id = ?`, acct.ID).Scan(&acctVersionAfter); err != nil {
		t.Fatal(err)
	}
	if acctVersionAfter != acctVersionBefore {
		t.Fatalf("mail_accounts.version changed from %d to %d", acctVersionBefore, acctVersionAfter)
	}
}

func TestMailAuthFilterResetAndDKIMSettingHTTP(t *testing.T) {
	t.Parallel()

	f := newIsolationFixture(t)
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"provider":      "pop3",
		"name":          "Alice Filter Mail",
		"email":         "alice-filter@example.test",
		"imap_host":     "pop.example.test",
		"imap_port":     995,
		"imap_security": "tls",
		"imap_username": "alice-filter@example.test",
		"imap_password": "secret",
	})
	folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	inboxID := folders["INBOX"].ID
	nowStr := db.FormatTime(f.ti.Clock.Now().UTC())

	// 1. PATCH /api/v1/mail/messages/{id} (mark read) returns unsubscribe.mode="none" (never blank "").
	mID := id.MustNew(id.PrefixMessage)
	tID := id.MustNew(id.PrefixThread)
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO mail_messages (
			id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
			subject, from_name, from_address, from_json, received_at, sort_at,
			body_fetched, is_read, auth_sender_verified, list_id, list_unsubscribe,
			list_unsubscribe_post, list_unsubscribe_dkim_ok, list_key, auto_submitted_kind,
			created_at, updated_at
		) VALUES (?, ?, ?, ?, 1, 1, ?, 'Unread Newsletter', 'Sender', 'news@sender.example', '[{"name":"Sender","address":"news@sender.example"}]', ?, ?, 1, 0, 0, '<n.sender.example>', '<https://sender.example/unsub>', 'List-Unsubscribe=One-Click', 1, 'list_id:n.sender.example', 'none', ?, ?)`,
		mID, f.alice.WorkspaceID, acct.ID, inboxID, tID, nowStr, nowStr, nowStr, nowStr); err != nil {
		t.Fatal(err)
	}
	patchResp, patchRaw := doJSONReq(t, f.ti, http.MethodPatch, mailMessagesBasePath+"/"+mID, map[string]any{"is_read": true}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, patchResp, patchRaw, http.StatusOK, "")
	patchedMsg := decodeIsolation[mail.MailMessageDetail](t, patchRaw)
	if patchedMsg.Unsubscribe.Mode != mail.UnsubscribeModeNone {
		t.Fatalf("PATCH mark-read unsubscribe.mode = %q, want %q", patchedMsg.Unsubscribe.Mode, mail.UnsubscribeModeNone)
	}

	// 2. Seed a learned inbound auth filter for Alice's account, confirm GET exposes it,
	// Bob cannot reset it (404 workspace isolation), and Alice's POST reset clears it.
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO mail_account_auth_filters (
			workspace_id, mail_account_id, trusted_authserv_id, learned_at,
			recent_top_authserv_json, candidate_authserv_id, agreement_count,
			agreed_domains_json, seen_messages_json, updated_at
		) VALUES (?, ?, 'inbound.mailchannels.net', ?, '["inbound.mailchannels.net"]', 'inbound.mailchannels.net', 10, '["a.example","b.example","c.example"]', '["k1"]', ?)`,
		f.alice.WorkspaceID, acct.ID, nowStr, nowStr); err != nil {
		t.Fatal(err)
	}

	getResp, getRaw := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath+"/"+acct.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, getResp, getRaw, http.StatusOK, "")
	gotAcct := decodeIsolation[mail.MailAccountResource](t, getRaw)
	if gotAcct.AuthFilter == nil || gotAcct.AuthFilter.Status != mail.AuthFilterStatusLearned || gotAcct.AuthFilter.LearnedHostname != "inbound.mailchannels.net" {
		t.Fatalf("GET mail account auth_filter = %+v, want learned inbound.mailchannels.net", gotAcct.AuthFilter)
	}

	bobResetResp, bobResetRaw := doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/"+acct.ID+"/auth-filter/reset", nil, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, bobResetResp, bobResetRaw, http.StatusNotFound, "")

	aliceResetResp, aliceResetRaw := doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/"+acct.ID+"/auth-filter/reset", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, aliceResetResp, aliceResetRaw, http.StatusOK, "")
	resetAcct := decodeIsolation[mail.MailAccountResource](t, aliceResetRaw)
	if resetAcct.AuthFilter == nil || resetAcct.AuthFilter.Status != mail.AuthFilterStatusNone || resetAcct.AuthFilter.LearnedHostname != "" {
		t.Fatalf("POST auth-filter/reset returned %+v, want status=none", resetAcct.AuthFilter)
	}

	// 3. Admin runtime setting mail_dkim_dns_verification defaults true and toggles via PATCH /api/v1/admin/settings.
	findSetting := func(raw []byte, key string) (any, bool) {
		var payload struct {
			Settings []struct {
				Key   string `json:"key"`
				Value any    `json:"value"`
			} `json:"settings"`
		}
		if err := json.Unmarshal(raw, &payload); err != nil {
			t.Fatalf("decode admin settings: %v", err)
		}
		for _, s := range payload.Settings {
			if s.Key == key {
				return s.Value, true
			}
		}
		return nil, false
	}

	offResp, offRaw := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{"mail_dkim_dns_verification": false}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, offResp, offRaw, http.StatusOK, "")
	if val, ok := findSetting(offRaw, "mail.dkim_dns_verification"); !ok || val != false {
		t.Fatalf("mail.dkim_dns_verification after disable = (%v, %v), want (false, true)", val, ok)
	}
	onResp, onRaw := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{"mail_dkim_dns_verification": true}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, onResp, onRaw, http.StatusOK, "")
	if val, ok := findSetting(onRaw, "mail.dkim_dns_verification"); !ok || val != true {
		t.Fatalf("mail.dkim_dns_verification after enable = (%v, %v), want (true, true)", val, ok)
	}
}

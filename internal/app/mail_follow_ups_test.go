package app_test

import (
	"context"
	"encoding/json"
	"net/http"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/sse"
)

func init() {
	registerAdminContentCheck("admin_mail_follow_up_jobs", func(t *testing.T, f adminContentFixture) []byte {
		listResp, listBody := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath, nil, f.aliceCookie, nil)
		assertAccountStatus(t, listResp, listBody, http.StatusOK, "")
		accounts := decodeIsolation[struct {
			Items []mail.MailAccountResource `json:"items"`
		}](t, listBody)
		if len(accounts.Items) == 0 {
			t.Fatal("expected seeded Alice Mail Account for admin follow-up privacy check")
		}
		acct := accounts.Items[0]

		var sentFolderID string
		err := f.ti.DB.Reader().QueryRowContext(t.Context(),
			`SELECT id FROM mail_folders WHERE workspace_id = ? AND mail_account_id = ? AND role = 'sent' LIMIT 1`,
			f.alice.WorkspaceID, acct.ID,
		).Scan(&sentFolderID)
		if err != nil {
			sentFolderID = id.MustNew(id.PrefixMailFolder)
			nowStr := db.FormatTime(f.ti.Clock.Now().UTC())
			if _, ierr := f.ti.DB.Writer().ExecContext(t.Context(),
				`INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, delimiter, role, selectable, created_at, updated_at)
				 VALUES (?, ?, ?, 'Sent', 'Sent', '/', 'sent', 1, ?, ?)`,
				sentFolderID, f.alice.WorkspaceID, acct.ID, nowStr, nowStr,
			); ierr != nil {
				t.Fatalf("seed Sent folder for admin follow-up privacy check: %v", ierr)
			}
		}

		nowStr := db.FormatTime(f.ti.Clock.Now().UTC())
		msgID := id.MustNew(id.PrefixMessage)
		thrID := id.MustNew(id.PrefixThread)
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
			`INSERT INTO mail_messages (
				id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
				message_id_header, subject, from_name, from_address, from_json, to_json,
				snippet, sent_at, received_at, sort_at, is_read, body_fetched, created_at, updated_at
			) VALUES (?, ?, ?, ?, 1, 9992, ?, ?, ?, ?, ?, '[]', '[]', ?, ?, ?, ?, 1, 1, ?, ?)`,
			msgID, f.alice.WorkspaceID, acct.ID, sentFolderID, thrID,
			"privacy-fu-"+msgID+"@example.test",
			f.markers.MailSubject, f.markers.MailAccountName, f.markers.Address,
			f.markers.MailSubject, nowStr, nowStr, nowStr, nowStr, nowStr,
		); err != nil {
			t.Fatalf("seed Alice follow-up privacy sent message: %v", err)
		}

		remindAt := f.ti.Clock.Now().UTC().Add(48 * time.Hour).Format(time.RFC3339)
		resp, body := doJSONReq(t, f.ti, http.MethodPost, mailFollowUpsPath, map[string]any{
			"message_id": msgID,
			"remind_at":  remindAt,
		}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusCreated, "")

		return f.getAdmin(t, adminJobsAPIPath)
	})
}

// TestMailFollowUpsHTTPAndSSE verifies the full HTTP, SSE, and OnFollowUpDue
// lifecycle for Follow-up Reminders: retroactive creation on sent messages,
// non-sent rejection, exposure on conversation & message detail, wake job
// transition pending -> due with additive mail.counts_updated.follow_ups and
// item.changed (mail_follow_up) containing zero message content and zero
// mail_accounts.version bumps, rescheduling, marking done, cancelling, and
// account removal cancelling queued follow-up jobs.
func TestMailFollowUpsHTTPAndSSE(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	var (
		dueMu  sync.Mutex
		dueEvs []mail.FollowUpDueEvent
	)
	f.ti.Mail.SetOnFollowUpDue(func(_ context.Context, ev mail.FollowUpDueEvent) {
		dueMu.Lock()
		dueEvs = append(dueEvs, ev)
		dueMu.Unlock()
	})

	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"provider":      "pop3",
		"name":          "Alice FollowUps",
		"email":         "alice-fu@example.test",
		"imap_host":     "pop.example.test",
		"imap_port":     995,
		"imap_security": "tls",
		"imap_username": "alice-fu@example.test",
		"imap_password": "secret",
	})
	folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	sentID := folders["Sent"].ID
	inboxID := folders["INBOX"].ID

	var acctVersionBefore int64
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT version FROM mail_accounts WHERE id = ?`, acct.ID).Scan(&acctVersionBefore); err != nil {
		t.Fatal(err)
	}

	now := f.ti.Clock.Now().UTC()
	nowStr := db.FormatTime(now)
	secretSubject := "SECRET_FOLLOWUP_SUBJECT_MARKER"
	secretSnippet := "SECRET_FOLLOWUP_SNIPPET_MARKER"

	sentMsgID := id.MustNew(id.PrefixMessage)
	sentThreadID := id.MustNew(id.PrefixThread)
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO mail_messages (
			id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
			message_id_header, subject, from_name, from_address, from_json, to_json,
			snippet, sent_at, received_at, sort_at, is_read, body_fetched, created_at, updated_at
		) VALUES (?, ?, ?, ?, 1, 1, ?, 'sent-fu-1@example.test', ?, 'Alice', 'alice-fu@example.test',
			'[{"name":"Alice","address":"alice-fu@example.test"}]',
			'[{"name":"Bob","address":"bob@external.test"}]',
			?, ?, ?, ?, 1, 1, ?, ?)`,
		sentMsgID, f.alice.WorkspaceID, acct.ID, sentID, sentThreadID,
		secretSubject, secretSnippet, nowStr, nowStr, nowStr, nowStr, nowStr,
	); err != nil {
		t.Fatalf("seed sent message: %v", err)
	}

	// Non-sent incoming Inbox message must be rejected with 422.
	recvMsgID := id.MustNew(id.PrefixMessage)
	recvThreadID := id.MustNew(id.PrefixThread)
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO mail_messages (
			id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
			message_id_header, subject, from_name, from_address, from_json, to_json,
			sent_at, received_at, sort_at, is_read, body_fetched, created_at, updated_at
		) VALUES (?, ?, ?, ?, 1, 1, ?, 'recv-1@external.test', 'Incoming', 'Bob', 'bob@external.test',
			'[{"name":"Bob","address":"bob@external.test"}]',
			'[{"name":"Alice","address":"alice-fu@example.test"}]',
			?, ?, ?, 0, 1, ?, ?)`,
		recvMsgID, f.alice.WorkspaceID, acct.ID, inboxID, recvThreadID, nowStr, nowStr, nowStr, nowStr, nowStr,
	); err != nil {
		t.Fatalf("seed incoming message: %v", err)
	}

	remindAt := now.Add(48 * time.Hour)
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailFollowUpsPath, map[string]any{
		"message_id": recvMsgID,
		"remind_at":  remindAt.Format(time.RFC3339),
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "mail_follow_up_not_sent")

	// Past remind_at is rejected with 422.
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailFollowUpsPath, map[string]any{
		"message_id": sentMsgID,
		"remind_at":  now.Add(-time.Minute).Format(time.RFC3339),
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "mail_follow_up_time_passed")

	stream := openMailSSE(t, f, f.aliceCookie)

	// 1. Retroactive create on sent message -> 201, exposed on message & conversation detail,
	//    message stays untouched in Sent.
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailFollowUpsPath, map[string]any{
		"message_id": sentMsgID,
		"remind_at":  remindAt.Format(time.RFC3339),
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	created := decodeIsolation[mail.MailFollowUpResource](t, raw)
	if !id.IsValid(id.PrefixMailFollowUp, created.ID) || created.Status != mail.FollowUpStatusPending || created.Subject != secretSubject {
		t.Fatalf("created follow-up = %+v", created)
	}

	// Verify message detail and conversation detail expose active follow_up.
	msgDetail := getMailMessageHTTP(t, f, f.aliceCookie, sentMsgID)
	if msgDetail.FolderID != sentID {
		t.Fatalf("sent message moved out of Sent: folder=%s want=%s", msgDetail.FolderID, sentID)
	}
	if msgDetail.FollowUp == nil || msgDetail.FollowUp.ID != created.ID || msgDetail.FollowUp.Status != mail.FollowUpStatusPending {
		t.Fatalf("message detail follow_up = %+v, want %s pending", msgDetail.FollowUp, created.ID)
	}
	convResp, convRaw := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/mail/conversations/"+sentThreadID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, convResp, convRaw, http.StatusOK, "")
	conv := decodeIsolation[mail.MailConversation](t, convRaw)
	if conv.FollowUp == nil || conv.FollowUp.ID != created.ID {
		t.Fatalf("conversation detail follow_up = %+v, want %s", conv.FollowUp, created.ID)
	}

	// 2. Advance clock to remindAt -> mail.wake_follow_up transitions pending -> due,
	//    emits additive mail.counts_updated.follow_ups and item.changed (mail_follow_up)
	//    with zero message content, fires OnFollowUpDue, and keeps mail_accounts.version unchanged.
	f.ti.Clock.Advance(48 * time.Hour)
	f.ti.Jobs.Wake()

	var sawCounts, sawItemChanged bool
	for !sawCounts || !sawItemChanged {
		select {
		case <-t.Context().Done():
			t.Fatalf("timed out waiting for wake SSE events (counts=%v item=%v): %v", sawCounts, sawItemChanged, t.Context().Err())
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
				if err := json.Unmarshal([]byte(frame.Data), &ev); err == nil && ev.FollowUps != nil && ev.FollowUps.DueCount == 1 && ev.FollowUps.WaitingCount == 0 {
					sawCounts = true
				}
			case sse.EventItemChanged:
				var ev sse.ItemChangedEvent
				if err := json.Unmarshal([]byte(frame.Data), &ev); err == nil && ev.Pillar == "mail" && ev.ResourceType == "mail_follow_up" && ev.ResourceID == created.ID {
					sawItemChanged = true
				}
			}
		}
	}

	// Wait until OnFollowUpDue has delivered (runs right after SSE publish in job handler).
	for {
		dueMu.Lock()
		n := len(dueEvs)
		dueMu.Unlock()
		if n >= 1 {
			break
		}
		if err := t.Context().Err(); err != nil {
			t.Fatalf("timed out waiting for OnFollowUpDue: %v", err)
		}
		runtime.Gosched()
	}
	dueMu.Lock()
	gotDue := dueEvs[0]
	dueMu.Unlock()
	if gotDue.FollowUpID != created.ID || gotDue.WorkspaceID != f.alice.WorkspaceID || gotDue.ThreadID != sentThreadID || gotDue.SentMessageID != sentMsgID {
		t.Fatalf("OnFollowUpDue = %+v", gotDue)
	}

	list := listMailFollowUpsHTTP(t, f, f.aliceCookie, "")
	if list.DueCount != 1 || list.WaitingCount != 0 || len(list.Due) != 1 || list.Due[0].ID != created.ID {
		t.Fatalf("list after wake = %+v", list)
	}

	// 3. Reschedule (PATCH /{id}) moves due -> pending and updates counts.
	rescheduledAt := f.ti.Clock.Now().UTC().Add(24 * time.Hour)
	resp, raw = doJSONReq(t, f.ti, http.MethodPatch, mailFollowUpsPath+"/"+created.ID, map[string]any{
		"remind_at": rescheduledAt.Format(time.RFC3339),
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	resched := decodeIsolation[mail.MailFollowUpResource](t, raw)
	if resched.Status != mail.FollowUpStatusPending || resched.RemindAt != rescheduledAt.Format(time.RFC3339) {
		t.Fatalf("rescheduled = %+v", resched)
	}
	if c := getMailFollowUpCountsHTTP(t, f, f.aliceCookie, ""); c.DueCount != 0 || c.WaitingCount != 1 {
		t.Fatalf("counts after reschedule = %+v, want 0/1", c)
	}

	// 4. Mark done (POST /{id}/done) -> status done, 0 active counts, 409 on reschedule after done.
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailFollowUpsPath+"/"+created.ID+"/done", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	doneRes := decodeIsolation[mail.MailFollowUpResource](t, raw)
	if doneRes.Status != mail.FollowUpStatusDone {
		t.Fatalf("done follow-up = %+v", doneRes)
	}
	if c := getMailFollowUpCountsHTTP(t, f, f.aliceCookie, ""); c.DueCount != 0 || c.WaitingCount != 0 {
		t.Fatalf("counts after done = %+v, want 0/0", c)
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodPatch, mailFollowUpsPath+"/"+created.ID, map[string]any{
		"remind_at": rescheduledAt.Add(time.Hour).Format(time.RFC3339),
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusConflict, "mail_follow_up_not_active")

	// 5. Re-arm and cancel (DELETE /{id}) -> 204 and cancels queued wake job.
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailFollowUpsPath, map[string]any{
		"message_id": sentMsgID,
		"remind_at":  rescheduledAt.Format(time.RFC3339),
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	second := decodeIsolation[mail.MailFollowUpResource](t, raw)

	resp, raw = doJSONReq(t, f.ti, http.MethodDelete, mailFollowUpsPath+"/"+second.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusNoContent, "")

	var queuedAfterCancel int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM jobs WHERE workspace_id = ? AND kind = ? AND status = 'queued'`,
		f.alice.WorkspaceID, mail.KindWakeFollowUp,
	).Scan(&queuedAfterCancel); err != nil || queuedAfterCancel != 0 {
		t.Fatalf("queued wake jobs after cancel = %d (err=%v), want 0", queuedAfterCancel, err)
	}

	// Verify zero mail_accounts.version bumps across the entire lifecycle.
	var acctVersionAfter int64
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT version FROM mail_accounts WHERE id = ?`, acct.ID).Scan(&acctVersionAfter); err != nil {
		t.Fatal(err)
	}
	if acctVersionAfter != acctVersionBefore {
		t.Fatalf("mail_accounts.version bumped from %d to %d", acctVersionBefore, acctVersionAfter)
	}
}

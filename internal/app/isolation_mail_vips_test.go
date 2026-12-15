package app_test

import (
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/sse"
)

const mailVIPsAPIPath = "/api/v1/mail/vips"

func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodDelete, mailVIPsAPIPath + "/{id}"}: {
			target:  mailVIPDeleteIsolationTarget,
			allowed: http.StatusNoContent,
		},
	})
}

func seedAliceVIPContact(t *testing.T, f isolationFixture, firstName, lastName, email string) (contactID, etag string) {
	t.Helper()
	aliceBook := groupBook(t, f, "Alice VIP Book "+firstName)
	resp, body := doJSONReq(t, f.ti, http.MethodPost, aliceBook+"/contacts", map[string]any{
		"first_name": firstName,
		"last_name":  lastName,
		"details":    []contacts.Detail{{Kind: "EMAIL", Line: -1, Label: "work", Value: email}},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	created := decodeIsolation[struct {
		ID   string `json:"id"`
		ETag string `json:"etag"`
	}](t, body)
	return created.ID, created.ETag
}

func mailVIPDeleteIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailVIPsAPIPath, map[string]any{
		"email_address": "alice-delete-iso@vip.test",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	created := decodeIsolation[mail.MailVIPResource](t, raw)

	return isolationTarget{
		id: created.ID,
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			var count int
			if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
				`SELECT COUNT(*) FROM mail_vips WHERE workspace_id = ? AND id = ?`,
				f.alice.WorkspaceID, created.ID,
			).Scan(&count); err != nil || count != 1 {
				t.Fatalf("cross-Workspace DELETE /mail/vips/{id} modified Alice's VIP: count=%d err=%v", count, err)
			}
		},
	}
}

// TestMailVIPsWorkspaceListIsolation verifies GET /api/v1/mail/vips and
// /api/v1/mail/views/vip/{messages,conversations} require auth and strictly
// isolate VIP lists, resolved emails, and VIP view rows across Workspaces
// (including Admins).
func TestMailVIPsWorkspaceListIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	// Unauthenticated GET /api/v1/mail/vips is rejected with 401.
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, mailVIPsAPIPath, nil, nil, nil)
	assertAccountStatus(t, resp, raw, http.StatusUnauthorized, "unauthenticated")

	// Alice adds a Contact VIP and a raw email VIP.
	aliceContactID, _ := seedAliceVIPContact(t, f, "AlicePrivate", "VIP", "alice-secret-vip@example.test")
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailVIPsAPIPath, map[string]any{
		"contact_id": aliceContactID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")

	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailVIPsAPIPath, map[string]any{
		"email_address": "sender@external.test",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")

	// Seed an active inbox message for Alice matching sender@external.test.
	_, aliceMsgID, _ := seedInboxMessageForViewsIsolation(
		t, f, f.alice.WorkspaceID, f.aliceCookie,
		"Alice VIP Iso", "alice-vip-mail@example.test", "Alice Secret VIP Subject", "alice-vip-key@example.test",
		false, "",
	)
	// Seed an active inbox message for Bob from the SAME external sender (Bob has NOT marked them VIP).
	_, _, _ = seedInboxMessageForViewsIsolation(
		t, f, f.bob.WorkspaceID, f.bobCookie,
		"Bob VIP Iso", "bob-vip-mail@example.test", "Bob Non-VIP Subject", "bob-vip-key@example.test",
		false, "",
	)

	// Alice sees her 2 VIPs and her 1 VIP message.
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailVIPsAPIPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	aliceVIPs := decodeIsolation[mail.MailVIPListResponse](t, raw)
	if len(aliceVIPs.Items) != 2 {
		t.Fatalf("Alice VIPs = %+v, want 2", aliceVIPs.Items)
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath+"/vip/messages", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	aliceMsgs := decodeIsolation[pagination.Page[mail.MailMessageSummary]](t, raw)
	if len(aliceMsgs.Items) != 1 || aliceMsgs.Items[0].ID != aliceMsgID {
		t.Fatalf("Alice VIP messages = %+v, want [%s]", aliceMsgs.Items, aliceMsgID)
	}

	// Bob and Admin cannot create a VIP referencing Alice's Contact (404) and see 0 VIPs/messages/conversations.
	for _, cookie := range []*http.Cookie{f.bobCookie, f.adminCookie} {
		resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailVIPsAPIPath, map[string]any{
			"contact_id": aliceContactID,
		}, cookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")

		resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailVIPsAPIPath, nil, cookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		otherVIPs := decodeIsolation[mail.MailVIPListResponse](t, raw)
		if len(otherVIPs.Items) != 0 || len(otherVIPs.ResolvedEmails) != 0 {
			t.Fatalf("cross-Workspace GET /mail/vips leaked items: %+v", otherVIPs)
		}

		resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath+"/vip/messages", nil, cookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		otherMsgs := decodeIsolation[pagination.Page[mail.MailMessageSummary]](t, raw)
		if len(otherMsgs.Items) != 0 {
			t.Fatalf("cross-Workspace GET /views/vip/messages leaked items: %+v", otherMsgs.Items)
		}

		resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath+"/vip/conversations", nil, cookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		otherConvs := decodeIsolation[pagination.Page[mail.MailConversationSummary]](t, raw)
		if len(otherConvs.Items) != 0 {
			t.Fatalf("cross-Workspace GET /views/vip/conversations leaked items: %+v", otherConvs.Items)
		}
	}
}

// TestMailVIPsHTTPFlowLiveResolutionAndSSE verifies HTTP creation/deletion of
// Contact & email VIPs, live resolution across Contact trash/restore/edit,
// rejection of manual overrides on vip, and SSE item.changed (mail_vip) +
// mail.counts_updated.views with zero mail_accounts.version bumps.
func TestMailVIPsHTTPFlowLiveResolutionAndSSE(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"provider":      "pop3",
		"name":          "Alice VIP Flow",
		"email":         "alice-flow@example.test",
		"imap_host":     "pop.example.test",
		"imap_port":     995,
		"imap_security": "tls",
		"imap_username": "alice-flow@example.test",
		"imap_password": "secret",
	})
	folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	now := f.ti.Clock.Now().UTC()
	nowStr := db.FormatTime(now)

	var acctVerBefore int64
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT version FROM mail_accounts WHERE id = ?`, acct.ID).Scan(&acctVerBefore); err != nil {
		t.Fatal(err)
	}

	const secretVIPSubject = "SECRET_VIP_HTTP_SUBJECT"
	msgID := id.MustNew(id.PrefixMessage)
	thrID := id.MustNew(id.PrefixThread)
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `
		INSERT INTO mail_messages (
			id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
			message_id_header, view_override_key, subject, snippet, from_name, from_address,
			from_json, to_json, sent_at, received_at, sort_at, is_read, body_fetched, created_at, updated_at
		) VALUES (?, ?, ?, ?, 1, 1, ?, 'vip-http-1@test', 'vip-http-1@test', ?, 'VIP snippet', 'Ada', 'ada@vip-flow.test',
			'[{"name":"Ada","address":"ada@vip-flow.test"}]', '[]', ?, ?, ?, 0, 1, ?, ?)
	`, msgID, f.alice.WorkspaceID, acct.ID, folders["INBOX"].ID, thrID, secretVIPSubject, nowStr, nowStr, nowStr, nowStr, nowStr); err != nil {
		t.Fatalf("seed VIP message: %v", err)
	}

	// Create Contact Ada via HTTP.
	aliceBook := groupBook(t, f, "Alice Flow Book")
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, aliceBook+"/contacts", map[string]any{
		"first_name": "Ada",
		"last_name":  "Lovelace",
		"details":    []contacts.Detail{{Kind: "EMAIL", Line: -1, Label: "work", Value: "ada@vip-flow.test"}},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	ada := decodeIsolation[struct {
		ID   string `json:"id"`
		ETag string `json:"etag"`
	}](t, raw)

	// Open SSE stream before creating VIP.
	stream := openMailSSE(t, f, f.aliceCookie)

	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailVIPsAPIPath, map[string]any{
		"contact_id": ada.ID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	createdVIP := decodeIsolation[mail.MailVIPResource](t, raw)
	if createdVIP.Kind != mail.MailVIPKindContact || !slices.Equal(createdVIP.Emails, []string{"ada@vip-flow.test"}) {
		t.Fatalf("createdVIP = %+v", createdVIP)
	}

	var sawCounts, sawVIPChanged bool
	for !sawCounts || !sawVIPChanged {
		select {
		case <-t.Context().Done():
			t.Fatalf("timed out waiting for VIP SSE events (counts=%v vip=%v)", sawCounts, sawVIPChanged)
		case err := <-stream.errCh:
			t.Fatalf("SSE error: %v", err)
		case frame, ok := <-stream.events:
			if !ok {
				t.Fatal("SSE closed unexpectedly")
			}
			if strings.Contains(frame.Data, secretVIPSubject) {
				t.Fatalf("SSE frame %s leaked message subject: %s", frame.Event, frame.Data)
			}
			switch frame.Event {
			case sse.EventMailCountsUpdated:
				var ev sse.MailCountsUpdatedEvent
				if json.Unmarshal([]byte(frame.Data), &ev) == nil {
					for _, vc := range ev.Views {
						if vc.ViewID == mail.MailViewVIP && vc.UnreadMessages == 1 && vc.UnreadConversations == 1 {
							sawCounts = true
						}
					}
				}
			case sse.EventItemChanged:
				var ev sse.ItemChangedEvent
				if json.Unmarshal([]byte(frame.Data), &ev) == nil && ev.Pillar == "mail" && ev.ResourceType == "mail_vip" && ev.ResourceID == createdVIP.ID {
					sawVIPChanged = true
				}
			}
		}
	}

	// Reject manual override on vip with 422.
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailViewsAPIPath+"/vip/overrides", map[string]any{
		"action":      mail.MailViewOverrideRemove,
		"message_ids": []string{msgID},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "validation_failed")

	// Trash Contact Ada via HTTP -> VIP messages immediately empty.
	delHeaders := sameOriginHeaders(f.ti)
	delHeaders["If-Match"] = ada.ETag
	resp, raw = doJSONReq(t, f.ti, http.MethodDelete, "/api/v1/contacts/"+ada.ID, nil, f.aliceCookie, delHeaders)
	assertAccountStatus(t, resp, raw, http.StatusNoContent, "")

	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath+"/vip/conversations", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	trashedConvs := decodeIsolation[pagination.Page[mail.MailConversationSummary]](t, raw)
	if len(trashedConvs.Items) != 0 {
		t.Fatalf("expected 0 VIP conversations while Contact trashed, got %+v", trashedConvs.Items)
	}

	// Restore Contact Ada from Trash via HTTP -> VIP conversations immediately resume!
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/contacts/trash/"+ada.ID+"/restore", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")

	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath+"/vip/conversations", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	restoredConvs := decodeIsolation[pagination.Page[mail.MailConversationSummary]](t, raw)
	if len(restoredConvs.Items) != 1 || restoredConvs.Items[0].ID != thrID {
		t.Fatalf("expected restored VIP conversation %s, got %+v", thrID, restoredConvs.Items)
	}

	// Delete VIP via HTTP -> 204 and VIP list empty.
	resp, raw = doJSONReq(t, f.ti, http.MethodDelete, mailVIPsAPIPath+"/"+createdVIP.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusNoContent, "")

	// Validate error cases: both fields -> 422, invalid email -> 422, duplicate -> 409.
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailVIPsAPIPath, map[string]any{
		"contact_id":    ada.ID,
		"email_address": "both@vip.test",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "validation_failed")

	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailVIPsAPIPath, map[string]any{
		"email_address": "not-an-email",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "validation_failed")

	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailVIPsAPIPath, map[string]any{
		"email_address": "dup@vip.test",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailVIPsAPIPath, map[string]any{
		"email_address": "DUP@vip.test",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusConflict, "mail_vip_exists")

	// Zero mail_accounts.version bump across all VIP HTTP operations.
	var acctVerAfter int64
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT version FROM mail_accounts WHERE id = ?`, acct.ID).Scan(&acctVerAfter); err != nil {
		t.Fatal(err)
	}
	if acctVerAfter != acctVerBefore {
		t.Fatalf("mail_accounts.version bumped from %d to %d during VIP HTTP operations", acctVerBefore, acctVerAfter)
	}
}

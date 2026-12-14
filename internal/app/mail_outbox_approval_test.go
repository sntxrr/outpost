package app_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	gomail "github.com/emersion/go-message/mail"

	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/sse"
)

func (s *mailSSEStream) waitItemChanged(t *testing.T, resourceType, resourceID, wantOp string) sse.ItemChangedEvent {
	t.Helper()
	for {
		select {
		case <-t.Context().Done():
			t.Fatalf("test context ended waiting for %s %s (%s): %v", resourceType, resourceID, wantOp, t.Context().Err())
		case err := <-s.errCh:
			t.Fatalf("SSE stream error: %v", err)
		case frame, ok := <-s.events:
			if !ok {
				t.Fatalf("SSE stream closed waiting for %s %s (%s)", resourceType, resourceID, wantOp)
			}
			if frame.Event != sse.EventItemChanged {
				continue
			}
			var ev sse.ItemChangedEvent
			if json.Unmarshal([]byte(frame.Data), &ev) != nil {
				continue
			}
			if ev.Pillar != "mail" || ev.ResourceType != resourceType {
				continue
			}
			if resourceID != "" && ev.ResourceID != resourceID {
				continue
			}
			if wantOp != "" && ev.Op != wantOp {
				continue
			}
			return ev
		}
	}
}

func (f composeFixture) approveOutbox(t *testing.T, outboxID, ifMatch string, body any, wantStatus int, wantCode string) mail.MailOutboxResource {
	t.Helper()
	h := f.headers()
	if ifMatch != "" {
		h["If-Match"] = ifMatch
	}
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailOutboxPath+"/"+outboxID+"/approve", body, f.aliceCookie, h)
	assertAccountStatus(t, resp, raw, wantStatus, wantCode)
	if wantStatus != http.StatusOK {
		return mail.MailOutboxResource{}
	}
	return decodeIsolation[mail.MailOutboxResource](t, raw)
}

func queryAuditLogsForTarget(t *testing.T, f composeFixture, action, targetID string) []string {
	t.Helper()
	rows, err := f.ti.DB.Reader().QueryContext(t.Context(),
		`SELECT metadata_json FROM audit_logs WHERE workspace_id = ? AND action = ? AND target_type = 'mail_outbox' AND target_id = ? ORDER BY created_at ASC, id ASC`,
		f.alice.WorkspaceID, action, targetID,
	)
	if err != nil {
		t.Fatalf("query audit_logs(%s, %s): %v", action, targetID, err)
	}
	defer func() { _ = rows.Close() }()
	var metas []string
	for rows.Next() {
		var m string
		if err := rows.Scan(&m); err != nil {
			t.Fatal(err)
		}
		metas = append(metas, m)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return metas
}

func countQueuedSendJobsForOutbox(t *testing.T, f composeFixture, outboxID string) int {
	t.Helper()
	var n int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM jobs WHERE workspace_id = ? AND kind = ? AND dedupe_key = ?`,
		f.alice.WorkspaceID, mail.KindSendMessage, mail.KindSendMessage+":"+outboxID,
	).Scan(&n); err != nil {
		t.Fatalf("count mail.send jobs: %v", err)
	}
	return n
}

func TestMailOutboxApprovalStageAndApproveDelivery(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)

	// Deliver an inbound message from known@partner.test so mail_correspondents records them.
	inboundRaw := []byte("From: Known Partner <known@partner.test>\r\n" +
		"To: Alice <alice@example.test>\r\n" +
		"Subject: Existing thread\r\n" +
		"Date: Tue, 01 Dec 2026 09:00:00 +0000\r\n" +
		"Message-ID: <known-msg-1@partner.test>\r\n" +
		"MIME-Version: 1.0\r\n" +
		"Content-Type: text/plain; charset=utf-8\r\n\r\n" +
		"Hello Alice!\r\n")
	if _, err := f.box.Deliver("INBOX", inboundRaw); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")

	// Set a 10-second Undo Send delay so ApproveOutbox holds the message until the clock advances.
	f.setUndoDelay(t, 10)

	staged, created, err := f.ti.Instance.Mail().StageMCPOutbox(t.Context(), mail.StageMCPOutboxInput{
		WorkspaceID:    f.alice.WorkspaceID,
		UserID:         f.alice.ID,
		AccountID:      f.account.ID,
		To:             []mail.MailAddress{{Name: "Known Partner", Address: "known@partner.test"}},
		Cc:             []mail.MailAddress{{Name: "Stranger Cc", Address: "stranger-cc@external.test"}},
		Bcc:            []mail.MailAddress{{Address: "hidden-bcc@external.test"}},
		Subject:        "Quarterly Update SecretSubject99",
		BodyHTML:       `<p>Hello team</p><script>alert("xss")</script><p>See details.</p>`,
		IdempotencyKey: "stage-key-1",
		SourceKind:     mail.MCPSourceKindConnection,
		SourceID:       "mcc_claude_desktop_01",
		SourceLabel:    "Claude Desktop Label99",
	})
	if err != nil || !created {
		t.Fatalf("StageMCPOutbox = (%+v, %v, %v), want created=true", staged, created, err)
	}
	if staged.Status != mail.OutboxPendingApproval || staged.DraftID != "" || staged.DeliverAt != "" || staged.Scheduled {
		t.Fatalf("staged outbox = %+v, want pending_approval with empty draft_id and deliver_at", staged)
	}
	if staged.MCPSourceKind != mail.MCPSourceKindConnection || staged.MCPSourceID != "mcc_claude_desktop_01" || staged.MCPSourceLabel != "Claude Desktop Label99" {
		t.Fatalf("staged attribution = (%q, %q, %q)", staged.MCPSourceKind, staged.MCPSourceID, staged.MCPSourceLabel)
	}

	// Staging must emit a mail_outbox SSE upsert and enqueue zero mail.send jobs.
	f.stream.waitItemChanged(t, "mail_outbox", staged.ID, "upsert")
	if n := countQueuedSendJobsForOutbox(t, f, staged.ID); n != 0 {
		t.Fatalf("queued mail.send jobs for pending_approval = %d, want 0", n)
	}
	if n := len(f.fake.SMTPMessages()); n != 0 {
		t.Fatalf("SMTP received %d messages before approval, want 0", n)
	}

	// Retrying StageMCPOutbox with the same workspace-scoped idempotency_key returns the same stable ID.
	retryOut, retryCreated, err := f.ti.Instance.Mail().StageMCPOutbox(t.Context(), mail.StageMCPOutboxInput{
		WorkspaceID:    f.alice.WorkspaceID,
		UserID:         f.alice.ID,
		AccountID:      f.account.ID,
		To:             []mail.MailAddress{{Address: "known@partner.test"}},
		Subject:        "Different retry payload",
		BodyText:       "Ignored on retry",
		IdempotencyKey: "stage-key-1",
		SourceKind:     mail.MCPSourceKindConnection,
		SourceID:       "mcc_claude_desktop_01",
		SourceLabel:    "Claude Desktop Label99",
	})
	if err != nil || retryCreated || retryOut.ID != staged.ID {
		t.Fatalf("idempotent retry = (%+v, %v, %v), want existing ID %s with created=false", retryOut, retryCreated, err, staged.ID)
	}

	// A different MCP credential reusing the same workspace idempotency_key is refused with ErrIdempotencyConflict.
	if _, _, err := f.ti.Instance.Mail().StageMCPOutbox(t.Context(), mail.StageMCPOutboxInput{
		WorkspaceID:    f.alice.WorkspaceID,
		UserID:         f.alice.ID,
		AccountID:      f.account.ID,
		To:             []mail.MailAddress{{Address: "known@partner.test"}},
		Subject:        "Other credential collision",
		BodyText:       "Should be refused",
		IdempotencyKey: "stage-key-1",
		SourceKind:     mail.MCPSourceKindToken,
		SourceID:       "mct_other_cred",
		SourceLabel:    "Other Credential",
	}); !errors.Is(err, mail.ErrIdempotencyConflict) {
		t.Fatalf("cross-credential idempotency reuse err = %v, want ErrIdempotencyConflict", err)
	}

	// Inspect enriched GET /api/v1/mail/outbox/{id} and GET /api/v1/mail/outbox.
	got := f.outbox(t, staged.ID)
	if got.Status != mail.OutboxPendingApproval || got.From == nil || got.From.Address != "alice@example.test" {
		t.Fatalf("enriched GetOutbox = %+v", got)
	}
	if len(got.To) != 1 || got.To[0].Address != "known@partner.test" ||
		len(got.Cc) != 1 || got.Cc[0].Address != "stranger-cc@external.test" ||
		len(got.Bcc) != 1 || got.Bcc[0].Address != "hidden-bcc@external.test" {
		t.Fatalf("enriched recipients = to:%+v cc:%+v bcc:%+v", got.To, got.Cc, got.Bcc)
	}
	if strings.Contains(got.BodyHTML, "<script") || !strings.Contains(got.BodyHTML, "Hello team") || !strings.Contains(got.BodyText, "Hello team") {
		t.Fatalf("enriched body preview = html:%q text:%q", got.BodyHTML, got.BodyText)
	}
	if !got.HasFirstTimeRecipients || !slices.Equal(got.FirstTimeRecipients, []string{"stranger-cc@external.test", "hidden-bcc@external.test"}) {
		t.Fatalf("first-time recipients = (%v, %v), want [stranger-cc@external.test hidden-bcc@external.test]", got.HasFirstTimeRecipients, got.FirstTimeRecipients)
	}
	list := f.outboxList(t)
	if len(list) != 1 || list[0].ID != staged.ID || !list[0].HasFirstTimeRecipients || list[0].MCPSourceLabel != "Claude Desktop Label99" {
		t.Fatalf("enriched ListOutbox = %+v", list)
	}

	// pending_approval rows must be excluded from Scheduled and rejected by send-now.
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/mail/scheduled", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	schedPage := decodeIsolation[mail.MailScheduledPage](t, raw)
	if schedPage.TotalCount != 0 || len(schedPage.Items) != 0 {
		t.Fatalf("scheduled page included pending_approval: %+v", schedPage)
	}
	f.sendNow(t, staged.ID, http.StatusConflict, "outbox_pending_approval")

	// Verify mcp.outbox_queued audit log uses opaque IDs only (no label, subject, or recipient addresses).
	queuedAudits := queryAuditLogsForTarget(t, f, mail.AuditActionMCPOutboxQueued, staged.ID)
	if len(queuedAudits) != 1 {
		t.Fatalf("mcp.outbox_queued audit count = %d, want 1", len(queuedAudits))
	}
	for _, forbidden := range []string{"Claude Desktop Label99", "SecretSubject99", "known@partner.test", "stranger-cc@external.test", "hidden-bcc@external.test"} {
		if strings.Contains(queuedAudits[0], forbidden) {
			t.Fatalf("mcp.outbox_queued audit metadata leaked %q: %s", forbidden, queuedAudits[0])
		}
	}
	if !strings.Contains(queuedAudits[0], "mcc_claude_desktop_01") || !strings.Contains(queuedAudits[0], f.account.ID) {
		t.Fatalf("mcp.outbox_queued audit metadata missing opaque IDs: %s", queuedAudits[0])
	}

	// Advance clock by 2 minutes before approving to prove Date: is refreshed on approval.
	f.ti.Clock.Advance(2 * time.Minute)
	approveTime := f.ti.Clock.Now().UTC()

	approved := f.approveOutbox(t, staged.ID, staged.ETag, nil, http.StatusOK, "")
	if approved.Status != mail.OutboxQueued || approved.ETag == staged.ETag {
		t.Fatalf("approved outbox = %+v, want queued with incremented ETag", approved)
	}
	deliverAt, err := time.Parse(time.RFC3339Nano, approved.DeliverAt)
	if err != nil || deliverAt.Sub(approveTime) != 10*time.Second {
		t.Fatalf("approved deliver_at = %q (approveTime=%s), want +10s Undo Send delay", approved.DeliverAt, approveTime)
	}
	f.stream.waitItemChanged(t, "mail_outbox", staged.ID, "upsert")

	// Second approve call must fail and never enqueue a second job.
	f.approveOutbox(t, staged.ID, approved.ETag, nil, http.StatusConflict, "outbox_not_pending_approval")
	if n := countQueuedSendJobsForOutbox(t, f, staged.ID); n != 1 {
		t.Fatalf("mail.send job count after approve = %d, want 1", n)
	}
	if n := len(f.fake.SMTPMessages()); n != 0 {
		t.Fatalf("SMTP received %d messages during Undo Send delay, want 0", n)
	}

	// Verify mcp.outbox_approved audit log (opaque IDs only).
	approvedAudits := queryAuditLogsForTarget(t, f, mail.AuditActionMCPOutboxApproved, staged.ID)
	if len(approvedAudits) != 1 {
		t.Fatalf("mcp.outbox_approved audit count = %d, want 1", len(approvedAudits))
	}
	for _, forbidden := range []string{"Claude Desktop Label99", "SecretSubject99", "stranger-cc@external.test"} {
		if strings.Contains(approvedAudits[0], forbidden) {
			t.Fatalf("mcp.outbox_approved audit metadata leaked %q: %s", forbidden, approvedAudits[0])
		}
	}

	// Advance clock past Undo Send delay -> fakemail receives the exact approved message with refreshed Date.
	f.ti.Clock.Advance(11 * time.Second)
	f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")

	smtpMsgs := f.fake.SMTPMessages()
	if len(smtpMsgs) != 1 {
		t.Fatalf("SMTP received %d messages, want 1", len(smtpMsgs))
	}
	delivered := smtpMsgs[0]
	slices.Sort(delivered.To)
	if delivered.From != "alice@example.test" || !slices.Equal(delivered.To, []string{"hidden-bcc@external.test", "known@partner.test", "stranger-cc@external.test"}) {
		t.Fatalf("delivered envelope = from:%q to:%v", delivered.From, delivered.To)
	}
	if bytes.Contains(delivered.Data, []byte("hidden-bcc@external.test")) || bytes.Contains(delivered.Data, []byte("<script")) {
		t.Fatalf("delivered MIME leaked Bcc or script tag")
	}
	mr, err := gomail.CreateReader(bytes.NewReader(delivered.Data))
	if err != nil {
		t.Fatalf("parse delivered MIME: %v", err)
	}
	sentDate, err := mr.Header.Date()
	_ = mr.Close()
	if err != nil {
		t.Fatalf("delivered Date header: %v", err)
	}
	if sentDate.UTC().Truncate(time.Second) != approveTime.UTC().Truncate(time.Second) {
		t.Fatalf("delivered Date = %s, want refreshed approval time %s", sentDate.UTC(), approveTime.UTC())
	}

	// Sent copy is appended to IMAP Sent with \Seen.
	sentBox, err := f.box.Messages("Sent")
	if err != nil || len(sentBox) != 1 || !slices.Contains(sentBox[0].Flags, imap.FlagSeen) {
		t.Fatalf("Sent mailbox = (%d, %v), want 1 \\Seen message", len(sentBox), err)
	}

	// record_mail_correspondents_outbox trigger recorded the newly sent recipients so a
	// follow-up staged email to stranger-cc@external.test is no longer flagged as first-time.
	followUp, _, err := f.ti.Instance.Mail().StageMCPOutbox(t.Context(), mail.StageMCPOutboxInput{
		WorkspaceID: f.alice.WorkspaceID,
		UserID:      f.alice.ID,
		AccountID:   f.account.ID,
		To:          []mail.MailAddress{{Address: "stranger-cc@external.test"}},
		Subject:     "Follow-up",
		BodyText:    "Thanks!",
		SourceKind:  mail.MCPSourceKindToken,
		SourceID:    "mct_token_01",
		SourceLabel: "CLI Bot",
	})
	if err != nil {
		t.Fatalf("follow-up StageMCPOutbox: %v", err)
	}
	if followUp.HasFirstTimeRecipients || len(followUp.FirstTimeRecipients) != 0 {
		t.Fatalf("follow-up still flagged first-time recipients: %+v", followUp.FirstTimeRecipients)
	}
}

func TestMailOutboxApprovalAuthCSRFVersionAndValidityChecks(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	f.setUndoDelay(t, 10)

	stageOne := func(subject, identityID string) mail.MailOutboxResource {
		t.Helper()
		o, created, err := f.ti.Instance.Mail().StageMCPOutbox(t.Context(), mail.StageMCPOutboxInput{
			WorkspaceID: f.alice.WorkspaceID,
			UserID:      f.alice.ID,
			AccountID:   f.account.ID,
			IdentityID:  identityID,
			To:          []mail.MailAddress{{Address: "bob@example.test"}},
			Subject:     subject,
			BodyText:    "Body for " + subject,
			SourceKind:  mail.MCPSourceKindToken,
			SourceID:    "mct_guard_test",
			SourceLabel: "Guard Bot",
		})
		if err != nil || !created {
			t.Fatalf("StageMCPOutbox(%q) = (%+v, %v, %v)", subject, o, created, err)
		}
		return o
	}

	o := stageOne("Auth and CSRF check", "")

	// 1. Unauthenticated -> 401.
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailOutboxPath+"/"+o.ID+"/approve", nil, nil, f.headers("If-Match", o.ETag))
	assertAccountStatus(t, resp, raw, http.StatusUnauthorized, "unauthenticated")

	// 2. OAuth Bearer token (non-session) -> 403 session_required.
	status, tokens := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.aliceCookie, "workspace:read workspace:write"))
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("mint OAuth token = (%d, %+v)", status, tokens)
	}
	bearerHeaders := bearer(tokens.Access)
	bearerHeaders["If-Match"] = o.ETag
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailOutboxPath+"/"+o.ID+"/approve", nil, nil, bearerHeaders)
	assertAccountStatus(t, resp, raw, http.StatusForbidden, "session_required")

	// 3. Session cookie missing Origin/Sec-Fetch-Site -> 403 CSRF.
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailOutboxPath+"/"+o.ID+"/approve", nil, f.aliceCookie, map[string]string{"If-Match": o.ETag})
	assertAccountStatus(t, resp, raw, http.StatusForbidden, "csrf_failed")

	// 4. Session cookie with cross-site Origin -> 403 CSRF.
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailOutboxPath+"/"+o.ID+"/approve", nil, f.aliceCookie, map[string]string{
		"Origin":   "https://evil.example.test",
		"If-Match": o.ETag,
	})
	assertAccountStatus(t, resp, raw, http.StatusForbidden, "csrf_failed")

	// 5. Missing If-Match and body.etag -> 428 if_match_required.
	f.approveOutbox(t, o.ID, "", nil, http.StatusPreconditionRequired, "if_match_required")

	// 6. Wildcard If-Match: * must be refused with 412 version_conflict.
	f.approveOutbox(t, o.ID, "*", nil, http.StatusPreconditionFailed, "version_conflict")

	// 7. Stale ETag -> 412 version_conflict with current_etag extension.
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailOutboxPath+"/"+o.ID+"/approve", nil, f.aliceCookie, f.headers("If-Match", fmt.Sprintf(`"%s-999"`, o.ID)))
	assertAccountStatus(t, resp, raw, http.StatusPreconditionFailed, "version_conflict")
	var conflictResp struct {
		CurrentETag string `json:"current_etag"`
	}
	if err := json.Unmarshal(raw, &conflictResp); err != nil || conflictResp.CurrentETag != o.ETag {
		t.Fatalf("version_conflict current_etag = %q, want %q (%s)", conflictResp.CurrentETag, o.ETag, raw)
	}

	// 8. Mismatched If-Match header vs body.etag -> 422 validation_failed.
	f.approveOutbox(t, o.ID, o.ETag, map[string]string{"etag": fmt.Sprintf(`"%s-999"`, o.ID)}, http.StatusUnprocessableEntity, "validation_failed")

	// 9. Approve using body.etag (without If-Match header), then Undo Send during Undo delay.
	approved := f.approveOutbox(t, o.ID, "", map[string]string{"etag": o.ETag}, http.StatusOK, "")
	if approved.Status != mail.OutboxQueued {
		t.Fatalf("approved via body.etag = %+v, want queued", approved)
	}
	undone := f.undo(t, o.ID, http.StatusOK, "")
	if !id.IsValid(id.PrefixMailDraft, undone.ID) || undone.Subject != "Auth and CSRF check" {
		t.Fatalf("undone approved message = %+v", undone)
	}
	f.stream.waitJob(t, "", mail.KindSendMessage, "cancelled")
	if n := len(f.fake.SMTPMessages()); n != 0 {
		t.Fatalf("SMTP received %d messages after Undo Send, want 0", n)
	}

	// 10. Removed Sending Identity must block ApproveOutbox cleanly.
	identResp, identRaw := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/mail/identities", map[string]any{
		"account_id":   f.account.ID,
		"email":        "alias@example.test",
		"display_name": "Alice Alias",
	}, f.aliceCookie, f.headers())
	assertAccountStatus(t, identResp, identRaw, http.StatusCreated, "")
	aliasIdent := decodeIsolation[mail.MailIdentityResource](t, identRaw)

	aliasOutbox := stageOne("Alias removed before approval", aliasIdent.ID)
	delResp, delRaw := doJSONReq(t, f.ti, http.MethodDelete, "/api/v1/mail/identities/"+aliasIdent.ID, nil, f.aliceCookie, f.headers("If-Match", aliasIdent.ETag))
	assertAccountStatus(t, delResp, delRaw, http.StatusNoContent, "")

	f.approveOutbox(t, aliasOutbox.ID, aliasOutbox.ETag, nil, http.StatusUnprocessableEntity, "validation_failed")
	if still := f.outbox(t, aliasOutbox.ID); still.Status != mail.OutboxPendingApproval {
		t.Fatalf("outbox after removed-identity refusal = %+v, want still pending_approval", still)
	}
	if n := countQueuedSendJobsForOutbox(t, f, aliasOutbox.ID); n != 0 {
		t.Fatalf("mail.send job count after removed-identity refusal = %d, want 0", n)
	}
}

func TestMailOutboxApprovalReplyThreadingAllowlistAndCap(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)

	// Deliver a multi-recipient message to reply to.
	origRaw := []byte("From: Carol <carol@example.test>\r\n" +
		"To: Alice <alice@example.test>, Dave <dave@example.test>\r\n" +
		"Cc: Erin <erin@example.test>\r\n" +
		"Subject: Design Review\r\n" +
		"Date: Tue, 01 Dec 2026 10:00:00 +0000\r\n" +
		"Message-ID: <root-design-1@example.test>\r\n" +
		"References: <ancestor-0@example.test>\r\n" +
		"MIME-Version: 1.0\r\n" +
		"Content-Type: text/plain; charset=utf-8\r\n\r\n" +
		"Please review the latest draft.\r\n")
	if _, err := f.box.Deliver("INBOX", origRaw); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	inbox := listMailFoldersHTTP(t, f.isolationFixture, f.aliceCookie, f.account.ID)["INBOX"]
	page := listMailMessagesHTTP(t, f.isolationFixture, f.aliceCookie, "folder_id="+inbox.ID)
	if len(page.Items) != 1 {
		t.Fatalf("INBOX messages = %d, want 1", len(page.Items))
	}
	origMsg := page.Items[0]

	// Create a secondary identity and verify AllowedIdentityIDs enforcement.
	identResp, identRaw := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/mail/identities", map[string]any{
		"account_id":   f.account.ID,
		"email":        "projects@example.test",
		"display_name": "Alice Projects",
	}, f.aliceCookie, f.headers())
	assertAccountStatus(t, identResp, identRaw, http.StatusCreated, "")
	projectsIdent := decodeIsolation[mail.MailIdentityResource](t, identRaw)

	// Disallowed identity fails with ErrIdentityNotAllowed.
	if _, _, err := f.ti.Instance.Mail().StageMCPOutbox(t.Context(), mail.StageMCPOutboxInput{
		WorkspaceID:        f.alice.WorkspaceID,
		UserID:             f.alice.ID,
		AccountID:          f.account.ID,
		AllowedIdentityIDs: []string{projectsIdent.ID},
		To:                 []mail.MailAddress{{Address: "carol@example.test"}},
		Subject:            "Blocked primary",
		BodyText:           "Nope",
		SourceKind:         mail.MCPSourceKindConnection,
		SourceID:           "mcc_allowlist",
		SourceLabel:        "Allowlisted Client",
	}); !errors.Is(err, mail.ErrIdentityNotAllowed) {
		t.Fatalf("StageMCPOutbox disallowed identity err = %v, want ErrIdentityNotAllowed", err)
	}

	// Threaded reply-all using the allowed identity sets In-Reply-To, References, Subject, and To/Cc.
	replyOut, created, err := f.ti.Instance.Mail().StageMCPOutbox(t.Context(), mail.StageMCPOutboxInput{
		WorkspaceID:        f.alice.WorkspaceID,
		UserID:             f.alice.ID,
		IdentityID:         projectsIdent.ID,
		AllowedIdentityIDs: []string{projectsIdent.ID},
		ReplyToMessageID:   origMsg.ID,
		ReplyAll:           true,
		IncludeQuote:       true,
		BodyText:           "Looks good to me!",
		SourceKind:         mail.MCPSourceKindConnection,
		SourceID:           "mcc_allowlist",
		SourceLabel:        "Allowlisted Client",
	})
	if err != nil || !created {
		t.Fatalf("StageMCPOutbox reply = (%+v, %v, %v)", replyOut, created, err)
	}
	if replyOut.Subject != "Re: Design Review" || replyOut.From == nil || replyOut.From.Address != "projects@example.test" {
		t.Fatalf("reply outbox = %+v", replyOut)
	}
	if len(replyOut.To) != 1 || replyOut.To[0].Address != "carol@example.test" {
		t.Fatalf("reply To = %+v, want carol@example.test", replyOut.To)
	}
	if len(replyOut.Cc) != 2 {
		t.Fatalf("reply Cc = %+v, want dave + erin", replyOut.Cc)
	}

	// Approve and verify delivered SMTP message has proper In-Reply-To and References headers.
	f.approveOutbox(t, replyOut.ID, replyOut.ETag, nil, http.StatusOK, "")
	f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")
	smtpMsgs := f.fake.SMTPMessages()
	if len(smtpMsgs) != 1 {
		t.Fatalf("SMTP received %d messages, want 1", len(smtpMsgs))
	}
	parsed, err := mail.ParseMIME(smtpMsgs[0].Data)
	if err != nil {
		t.Fatalf("ParseMIME reply: %v", err)
	}
	if parsed.InReplyTo != "root-design-1@example.test" ||
		!slices.Equal(parsed.References, []string{"ancestor-0@example.test", "root-design-1@example.test"}) {
		t.Fatalf("delivered threading = in_reply_to:%q references:%v", parsed.InReplyTo, parsed.References)
	}

	// Test the 25-pending_approval-item cap per Workspace.
	var lastStaged mail.MailOutboxResource
	for i := 1; i <= mail.MaxPendingApprovalOutboxPerWorkspace; i++ {
		o, created, err := f.ti.Instance.Mail().StageMCPOutbox(t.Context(), mail.StageMCPOutboxInput{
			WorkspaceID:    f.alice.WorkspaceID,
			UserID:         f.alice.ID,
			AccountID:      f.account.ID,
			To:             []mail.MailAddress{{Address: "carol@example.test"}},
			Subject:        fmt.Sprintf("Cap item %d", i),
			BodyText:       "Body",
			IdempotencyKey: fmt.Sprintf("cap-key-%d", i),
			SourceKind:     mail.MCPSourceKindToken,
			SourceID:       "mct_cap_test",
			SourceLabel:    "Cap Bot",
		})
		if err != nil || !created {
			t.Fatalf("stage cap item %d = (%+v, %v, %v)", i, o, created, err)
		}
		lastStaged = o
	}

	// Retrying item #25 with its idempotency_key still succeeds at the cap.
	dup25, created25, err := f.ti.Instance.Mail().StageMCPOutbox(t.Context(), mail.StageMCPOutboxInput{
		WorkspaceID:    f.alice.WorkspaceID,
		UserID:         f.alice.ID,
		AccountID:      f.account.ID,
		To:             []mail.MailAddress{{Address: "carol@example.test"}},
		Subject:        "Cap item 25 retry",
		BodyText:       "Body",
		IdempotencyKey: "cap-key-25",
		SourceKind:     mail.MCPSourceKindToken,
		SourceID:       "mct_cap_test",
		SourceLabel:    "Cap Bot",
	})
	if err != nil || created25 || dup25.ID != lastStaged.ID {
		t.Fatalf("retry item #25 at cap = (%+v, %v, %v), want %s", dup25, created25, err, lastStaged.ID)
	}

	// Item #26 is refused with ErrOutboxApprovalLimitReached.
	if _, _, err := f.ti.Instance.Mail().StageMCPOutbox(t.Context(), mail.StageMCPOutboxInput{
		WorkspaceID:    f.alice.WorkspaceID,
		UserID:         f.alice.ID,
		AccountID:      f.account.ID,
		To:             []mail.MailAddress{{Address: "carol@example.test"}},
		Subject:        "Cap item 26",
		BodyText:       "Over cap",
		IdempotencyKey: "cap-key-26",
		SourceKind:     mail.MCPSourceKindToken,
		SourceID:       "mct_cap_test",
		SourceLabel:    "Cap Bot",
	}); !errors.Is(err, mail.ErrOutboxApprovalLimitReached) {
		t.Fatalf("item #26 err = %v, want ErrOutboxApprovalLimitReached", err)
	}

	// Verify live revocation hook seam preserves label while marking mcp_source_revoked=true.
	f.ti.Instance.Mail().SetMCPSourceRevocationChecker(func(_ context.Context, _ string, refs []mail.MCPSourceRef) (map[mail.MCPSourceRef]bool, error) {
		out := make(map[mail.MCPSourceRef]bool, len(refs))
		for _, r := range refs {
			if r.ID == "mct_cap_test" {
				out[r] = true
			}
		}
		return out, nil
	})
	revokedView := f.outbox(t, lastStaged.ID)
	if !revokedView.MCPSourceRevoked || revokedView.MCPSourceLabel != "Cap Bot" {
		t.Fatalf("revoked outbox view = (revoked=%v label=%q), want (true, Cap Bot)", revokedView.MCPSourceRevoked, revokedView.MCPSourceLabel)
	}

	// Discarding one item frees a slot so a new message can be staged.
	f.discardOutbox(t, lastStaged.ID, http.StatusNoContent, "")
	if _, created, err := f.ti.Instance.Mail().StageMCPOutbox(t.Context(), mail.StageMCPOutboxInput{
		WorkspaceID: f.alice.WorkspaceID,
		UserID:      f.alice.ID,
		AccountID:   f.account.ID,
		To:          []mail.MailAddress{{Address: "carol@example.test"}},
		Subject:     "After discard slot freed",
		BodyText:    "Fits now",
		SourceKind:  mail.MCPSourceKindToken,
		SourceID:    "mct_cap_test",
		SourceLabel: "Cap Bot",
	}); err != nil || !created {
		t.Fatalf("stage after freeing cap slot = (%v, %v)", created, err)
	}
}

func TestMailOutboxApprovalEditAsDraftAndDiscard(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)

	// Stage a message and click Edit as draft (POST /api/v1/mail/outbox/{id}/undo).
	editTarget, created, err := f.ti.Instance.Mail().StageMCPOutbox(t.Context(), mail.StageMCPOutboxInput{
		WorkspaceID: f.alice.WorkspaceID,
		UserID:      f.alice.ID,
		AccountID:   f.account.ID,
		To:          []mail.MailAddress{{Name: "Bob", Address: "bob@example.test"}},
		Cc:          []mail.MailAddress{{Address: "cc@example.test"}},
		Bcc:         []mail.MailAddress{{Address: "bcc@example.test"}},
		Subject:     "EditMe SecretSubject42",
		BodyHTML:    `<p>Drafted by assistant</p><script>alert("xss")</script>`,
		SourceKind:  mail.MCPSourceKindConnection,
		SourceID:    "mcc_edit_test",
		SourceLabel: "Edit Assistant Label42",
	})
	if err != nil || !created {
		t.Fatalf("StageMCPOutbox edit target = (%+v, %v, %v)", editTarget, created, err)
	}
	f.stream.waitItemChanged(t, "mail_outbox", editTarget.ID, "upsert")

	draft := f.undo(t, editTarget.ID, http.StatusOK, "")
	if !id.IsValid(id.PrefixMailDraft, draft.ID) || draft.AccountID != f.account.ID ||
		draft.Subject != "EditMe SecretSubject42" || draft.BodyHTML != "<p>Drafted by assistant</p>" ||
		strings.Contains(draft.BodyHTML, "<script") ||
		len(draft.To) != 1 || draft.To[0].Address != "bob@example.test" ||
		len(draft.Cc) != 1 || draft.Cc[0].Address != "cc@example.test" ||
		len(draft.Bcc) != 1 || draft.Bcc[0].Address != "bcc@example.test" {
		t.Fatalf("restored draft = %+v", draft)
	}
	f.assertOutboxGone(t, editTarget.ID)
	f.stream.waitItemChanged(t, "mail_outbox", editTarget.ID, "delete")
	f.stream.waitItemChanged(t, "mail_draft", draft.ID, "upsert")

	editAudits := queryAuditLogsForTarget(t, f, mail.AuditActionMCPOutboxEdited, editTarget.ID)
	if len(editAudits) != 1 {
		t.Fatalf("mcp.outbox_edited audit count = %d, want 1", len(editAudits))
	}
	if !strings.Contains(editAudits[0], draft.ID) || !strings.Contains(editAudits[0], "mcc_edit_test") {
		t.Fatalf("mcp.outbox_edited metadata missing opaque IDs: %s", editAudits[0])
	}
	for _, forbidden := range []string{"EditMe SecretSubject42", "Edit Assistant Label42", "bob@example.test"} {
		if strings.Contains(editAudits[0], forbidden) {
			t.Fatalf("mcp.outbox_edited metadata leaked %q: %s", forbidden, editAudits[0])
		}
	}

	// Stage a second message and click Discard (DELETE /api/v1/mail/outbox/{id}).
	discardTarget, created, err := f.ti.Instance.Mail().StageMCPOutbox(t.Context(), mail.StageMCPOutboxInput{
		WorkspaceID: f.alice.WorkspaceID,
		UserID:      f.alice.ID,
		AccountID:   f.account.ID,
		To:          []mail.MailAddress{{Address: "bob@example.test"}},
		Subject:     "DiscardMe SecretSubject77",
		BodyText:    "Throw this away",
		SourceKind:  mail.MCPSourceKindToken,
		SourceID:    "mct_discard_test",
		SourceLabel: "Discard Bot Label77",
	})
	if err != nil || !created {
		t.Fatalf("StageMCPOutbox discard target = (%+v, %v, %v)", discardTarget, created, err)
	}
	f.stream.waitItemChanged(t, "mail_outbox", discardTarget.ID, "upsert")

	f.discardOutbox(t, discardTarget.ID, http.StatusNoContent, "")
	f.assertOutboxGone(t, discardTarget.ID)
	f.stream.waitItemChanged(t, "mail_outbox", discardTarget.ID, "delete")

	discardAudits := queryAuditLogsForTarget(t, f, mail.AuditActionMCPOutboxDiscarded, discardTarget.ID)
	if len(discardAudits) != 1 {
		t.Fatalf("mcp.outbox_discarded audit count = %d, want 1", len(discardAudits))
	}
	if !strings.Contains(discardAudits[0], "mct_discard_test") || !strings.Contains(discardAudits[0], f.account.ID) {
		t.Fatalf("mcp.outbox_discarded metadata missing opaque IDs: %s", discardAudits[0])
	}
	for _, forbidden := range []string{"DiscardMe SecretSubject77", "Discard Bot Label77", "bob@example.test"} {
		if strings.Contains(discardAudits[0], forbidden) {
			t.Fatalf("mcp.outbox_discarded metadata leaked %q: %s", forbidden, discardAudits[0])
		}
	}
	if n := len(f.fake.SMTPMessages()); n != 0 {
		t.Fatalf("SMTP received %d messages for edited/discarded items, want 0", n)
	}
}

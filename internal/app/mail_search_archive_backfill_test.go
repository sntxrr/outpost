package app_test

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func init() {
	registerAdminContentCheck("admin_mail_search_archive_backfill_jobs", func(t *testing.T, f adminContentFixture) []byte {
		// Seed an already-indexed message plus an unfetched duplicate copy
		// carrying Alice's private markers on Alice's seeded IMAP Mail Account,
		// run maintenance.mail_search_archive_backfill to completion (resolved
		// locally via Message-ID dedupe with zero outbound network), and verify
		// GET /api/v1/admin/jobs leaks zero Workspace content.
		listResp, listBody := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath, nil, f.aliceCookie, nil)
		assertAccountStatus(t, listResp, listBody, http.StatusOK, "")
		accounts := decodeIsolation[struct {
			Items []mail.MailAccountResource `json:"items"`
		}](t, listBody)
		if len(accounts.Items) == 0 {
			t.Fatal("expected seeded Alice Mail Account for admin content privacy check")
		}
		acct := accounts.Items[0]

		var folderID string
		var uidValidity int64
		if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
			`SELECT id, uidvalidity FROM mail_folders WHERE workspace_id = ? AND mail_account_id = ? AND selectable = 1 AND role NOT IN ('trash', 'spam') LIMIT 1`,
			f.alice.WorkspaceID, acct.ID,
		).Scan(&folderID, &uidValidity); err != nil {
			t.Fatalf("find Alice folder: %v", err)
		}
		nowStr := db.FormatTime(time.Date(2024, 1, 10, 12, 0, 0, 0, time.UTC))
		srcID := id.MustNew(id.PrefixMessage)
		dupID := id.MustNew(id.PrefixMessage)
		sharedMsgID := "privacy-backfill-" + srcID + "@example.test"
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `
			INSERT INTO mail_messages (
				id, workspace_id, mail_account_id, folder_id, uidvalidity, uid,
				thread_id, message_id_header, subject, from_name, from_address,
				received_at, sort_at, size_bytes, text_body, snippet, raw_blob_sha256,
				body_fetched, archived_text, created_at, updated_at
			) VALUES
			(?, ?, ?, ?, ?, 9101, ?, ?, ?, ?, ?, ?, ?, 512, ?, ?, 'privacy-src-sha', 1, 0, ?, ?),
			(?, ?, ?, ?, ?, 9102, ?, ?, ?, ?, ?, ?, ?, 512, '', '', '', 0, 0, ?, ?)
		`,
			srcID, f.alice.WorkspaceID, acct.ID, folderID, uidValidity,
			"thr_"+srcID, sharedMsgID, f.markers.MailSubject,
			f.markers.MailAccountName, f.markers.Address, nowStr, nowStr,
			f.markers.MailSubject+" "+f.markers.SearchQuery, f.markers.MailSubject, nowStr, nowStr,
			dupID, f.alice.WorkspaceID, acct.ID, folderID, uidValidity,
			"thr_"+dupID, sharedMsgID, f.markers.MailSubject,
			f.markers.MailAccountName, f.markers.Address, nowStr, nowStr, nowStr, nowStr,
		); err != nil {
			t.Fatalf("seed privacy backfill messages: %v", err)
		}

		stream := openMailSSE(t, f.isolationFixture, f.aliceCookie)

		patchOnResp, patchOnBody := doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+acct.ID, map[string]any{
			"search_all_mail": true,
		}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, patchOnResp, patchOnBody, http.StatusOK, "")

		stream.waitJob(t, "", mail.KindSearchArchiveBackfill, "succeeded")
		return f.getAdmin(t, adminJobsAPIPath)
	})
}

func buildHTTPMultipartArchivedEmail(subject, msgID, plainBody, htmlBody, filename string, attData []byte) []byte {
	var buf bytes.Buffer
	buf.WriteString("From: Steve <steve@example.test>\r\n")
	buf.WriteString("To: alice@example.test\r\n")
	buf.WriteString("Subject: " + subject + "\r\n")
	buf.WriteString("Date: Mon, 01 Jan 2024 10:00:00 +0000\r\n")
	buf.WriteString("Message-ID: <" + msgID + ">\r\n")
	buf.WriteString("MIME-Version: 1.0\r\n")
	buf.WriteString("Content-Type: multipart/mixed; boundary=\"http-mix\"\r\n\r\n")
	buf.WriteString("--http-mix\r\n")
	buf.WriteString("Content-Type: multipart/alternative; boundary=\"http-alt\"\r\n\r\n")
	buf.WriteString("--http-alt\r\n")
	buf.WriteString("Content-Type: text/plain; charset=utf-8\r\n\r\n")
	buf.WriteString(plainBody + "\r\n")
	buf.WriteString("--http-alt\r\n")
	buf.WriteString("Content-Type: text/html; charset=utf-8\r\n\r\n")
	buf.WriteString(htmlBody + "\r\n")
	buf.WriteString("--http-alt--\r\n")
	buf.WriteString("--http-mix\r\n")
	buf.WriteString("Content-Type: application/pdf; name=\"" + filename + "\"\r\n")
	buf.WriteString("Content-Disposition: attachment; filename=\"" + filename + "\"\r\n")
	buf.WriteString("Content-Transfer-Encoding: base64\r\n\r\n")
	buf.WriteString(base64.StdEncoding.EncodeToString(attData) + "\r\n")
	buf.WriteString("--http-mix--\r\n")
	return buf.Bytes()
}

// TestMailSearchArchiveBackfillEndToEndHTTP verifies the full HTTP/SSE flow for
// #819:
//   - enabling search_all_mail streams live job.updated SSE progress events
//     (strictly IDs and counts) without bumping mail_accounts.version or
//     triggering 412 ETag conflicts on sibling Settings PATCHes,
//   - an archived out-of-window message is found by GET /api/v1/mail/search
//     with zero raw blob stored in mail_blobs/disk,
//   - GET /api/v1/mail/messages/{id} returns stored text_body without hitting
//     IMAP or writing a blob, while /html and /parts/{part_id} trigger
//     on-demand IMAP download via EnsureMessageBody and clear archived_text = 0.
func TestMailSearchArchiveBackfillEndToEndHTTP(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	imapBox, err := fake.AddAccount("alice@example.test", "pw")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}

	oldDate := time.Date(2024, 1, 1, 10, 0, 0, 0, time.UTC)
	deliverRaw(t, imapBox, "INBOX", buildHTTPMultipartArchivedEmail(
		"Archived Quarterly Review",
		"http-arch-html@example.test",
		"Archived plain body containing xylophone token for search.",
		"<html><body><p>Archived HTML body containing <b>xylophone</b> token.</p></body></html>",
		"report.pdf",
		[]byte("%PDF-1.4 report bytes"),
	), oldDate)
	deliverRaw(t, imapBox, "INBOX", buildHTTPMultipartArchivedEmail(
		"Archived Attachment Only Trigger",
		"http-arch-part@example.test",
		"Second archived message containing marimba token.",
		"<html><body><p>Second archived HTML.</p></body></html>",
		"deck.pdf",
		[]byte("%PDF-1.4 deck bytes"),
	), oldDate.Add(-time.Hour))

	f := newSingleUserFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)

	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Alice IMAP",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "pw",
	})

	syncResp, syncBody := doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/"+acct.ID+"/sync", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, syncResp, syncBody, http.StatusAccepted, "")
	stream.waitJob(t, "", mail.KindSyncAccount, "succeeded")

	// Before enabling search_all_mail, searching for the old body token finds 0 hits.
	preSearchResp, preSearchBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/mail/search?q=xylophone", nil, f.aliceCookie, nil)
	assertAccountStatus(t, preSearchResp, preSearchBody, http.StatusOK, "")
	preHits := decodeIsolation[struct {
		Items []mail.MailSearchHit `json:"items"`
	}](t, preSearchBody)
	if len(preHits.Items) != 0 {
		t.Fatalf("expected 0 search hits before archive backfill, got %d", len(preHits.Items))
	}

	// Reload account to capture pre-backfill ETag.
	getResp, getBody := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath+"/"+acct.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, getResp, getBody, http.StatusOK, "")
	acct = decodeIsolation[mail.MailAccountResource](t, getBody)

	// Enable search_all_mail via PATCH and wait on the live job.updated SSE completion event.
	onHeaders := sameOriginHeaders(f.ti)
	onHeaders["If-Match"] = acct.ETag
	onResp, onBody := doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+acct.ID, map[string]any{
		"search_all_mail": true,
	}, f.aliceCookie, onHeaders)
	assertAccountStatus(t, onResp, onBody, http.StatusOK, "")
	afterOn := decodeIsolation[mail.MailAccountResource](t, onBody)

	doneEv := stream.waitJob(t, "", mail.KindSearchArchiveBackfill, "succeeded")
	var wsProg struct {
		AccountID    string `json:"account_id"`
		Status       string `json:"status"`
		IndexedCount int64  `json:"indexed_count"`
		TotalCount   int64  `json:"total_count"`
	}
	if err := json.Unmarshal(doneEv.Progress, &wsProg); err != nil {
		t.Fatalf("unmarshal job.updated progress %s: %v", string(doneEv.Progress), err)
	}
	if wsProg.AccountID != acct.ID || wsProg.Status != mail.SearchArchiveStatusCompleted || wsProg.IndexedCount != 2 || wsProg.TotalCount != 2 {
		t.Fatalf("unexpected SSE job.updated progress: %+v", wsProg)
	}
	// Verify SSE payload contains zero subject/body/email PII.
	rawProg := string(doneEv.Progress)
	for _, forbidden := range []string{"xylophone", "Quarterly", "alice@example.test", "steve@example.test"} {
		if strings.Contains(rawProg, forbidden) {
			t.Fatalf("job.updated progress leaked %q: %s", forbidden, rawProg)
		}
	}

	// Sibling Settings PATCH using afterOn.ETag MUST succeed (backfill progress
	// updates must never bump mail_accounts.version or cause 412).
	sibHeaders := sameOriginHeaders(f.ti)
	sibHeaders["If-Match"] = afterOn.ETag
	sibResp, sibBody := doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+acct.ID, map[string]any{
		"name": "Alice Renamed After Backfill",
	}, f.aliceCookie, sibHeaders)
	assertAccountStatus(t, sibResp, sibBody, http.StatusOK, "")

	// Zero rows in mail_blobs after backfill!
	var blobCount int64
	if err := f.ti.DB.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM mail_blobs WHERE workspace_id = ?`, f.alice.WorkspaceID).Scan(&blobCount); err != nil {
		t.Fatal(err)
	}
	if blobCount != 0 {
		t.Fatalf("mail_blobs count after HTTP backfill = %d, want 0", blobCount)
	}

	// GET /api/v1/mail/search now finds the archived out-of-window message!
	searchResp, searchBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/mail/search?q=xylophone", nil, f.aliceCookie, nil)
	assertAccountStatus(t, searchResp, searchBody, http.StatusOK, "")
	hits := decodeIsolation[struct {
		Items []mail.MailSearchHit `json:"items"`
	}](t, searchBody)
	if len(hits.Items) != 1 {
		t.Fatalf("search hits = %d, want 1 (%s)", len(hits.Items), string(searchBody))
	}
	htmlMsgID := hits.Items[0].ID

	// GET /api/v1/mail/messages/{id} returns stored text_body WITHOUT writing any blob!
	msgResp, msgBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/mail/messages/"+htmlMsgID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, msgResp, msgBody, http.StatusOK, "")
	detail := decodeIsolation[mail.MailMessageDetail](t, msgBody)
	if !strings.Contains(detail.TextBody, "xylophone") || !detail.BodyFetched {
		t.Fatalf("GetMessage detail = %+v", detail)
	}
	if err := f.ti.DB.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM mail_blobs WHERE workspace_id = ?`, f.alice.WorkspaceID).Scan(&blobCount); err != nil {
		t.Fatal(err)
	}
	if blobCount != 0 {
		t.Fatalf("GET /messages/{id} wrote %d blobs, want 0", blobCount)
	}

	// GET /api/v1/mail/messages/{id}/html triggers EnsureMessageBody on-demand download and clears archived_text = 0!
	htmlResp, htmlBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/mail/messages/"+htmlMsgID+"/html", nil, f.aliceCookie, nil)
	assertAccountStatus(t, htmlResp, htmlBody, http.StatusOK, "")
	if !strings.Contains(string(htmlBody), "xylophone") {
		t.Fatalf("HTML response missing expected content: %s", string(htmlBody))
	}
	afterHTMLRow, err := f.ti.DB.Queries().GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: f.alice.WorkspaceID, ID: htmlMsgID})
	if err != nil {
		t.Fatal(err)
	}
	if afterHTMLRow.ArchivedText != 0 {
		t.Fatalf("after /html archived_text = %d, want 0", afterHTMLRow.ArchivedText)
	}

	// Find second message and verify /parts/{part_id} triggers EnsureMessageBody on-demand download and clears archived_text = 0!
	search2Resp, search2Body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/mail/search?q=marimba", nil, f.aliceCookie, nil)
	assertAccountStatus(t, search2Resp, search2Body, http.StatusOK, "")
	hits2 := decodeIsolation[struct {
		Items []mail.MailSearchHit `json:"items"`
	}](t, search2Body)
	if len(hits2.Items) != 1 {
		t.Fatalf("search2 hits = %d, want 1", len(hits2.Items))
	}
	partMsgID := hits2.Items[0].ID

	msg2Resp, msg2Body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/mail/messages/"+partMsgID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, msg2Resp, msg2Body, http.StatusOK, "")
	detail2 := decodeIsolation[mail.MailMessageDetail](t, msg2Body)
	if len(detail2.Attachments) == 0 {
		t.Fatalf("expected attachment metadata from BODYSTRUCTURE on archived message: %+v", detail2)
	}

	partResp, partBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/mail/messages/"+partMsgID+"/parts/"+detail2.Attachments[0].PartID, nil, f.aliceCookie, nil)
	if partResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /parts status = %d: %s", partResp.StatusCode, string(partBody))
	}
	if string(partBody) != "%PDF-1.4 deck bytes" {
		t.Fatalf("GET /parts body = %q, want %q", string(partBody), "%PDF-1.4 deck bytes")
	}
	afterPartRow, err := f.ti.DB.Queries().GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: f.alice.WorkspaceID, ID: partMsgID})
	if err != nil {
		t.Fatal(err)
	}
	if afterPartRow.ArchivedText != 0 {
		t.Fatalf("after /parts archived_text = %d, want 0", afterPartRow.ArchivedText)
	}
}

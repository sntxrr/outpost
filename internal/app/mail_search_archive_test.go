package app_test

import (
	"context"
	"net/http"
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
	registerAdminContentCheck("admin_mail_search_archive_purge_jobs", func(t *testing.T, f adminContentFixture) []byte {
		// Look up Alice's planted IMAP Mail Account and trigger a real
		// maintenance.mail_search_archive_purge job on a message containing
		// Alice's private subject and address markers, then verify the Admin
		// Jobs endpoint exposes zero Workspace content markers.
		listResp, listBody := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath, nil, f.aliceCookie, nil)
		assertAccountStatus(t, listResp, listBody, http.StatusOK, "")
		var accounts struct {
			Items []mail.MailAccountResource `json:"items"`
		}
		accounts = decodeIsolation[struct {
			Items []mail.MailAccountResource `json:"items"`
		}](t, listBody)
		if len(accounts.Items) == 0 {
			t.Fatal("expected seeded Alice Mail Account for admin content privacy check")
		}
		acct := accounts.Items[0]

		var folderID string
		if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
			`SELECT id FROM mail_folders WHERE workspace_id = ? AND mail_account_id = ? LIMIT 1`,
			f.alice.WorkspaceID, acct.ID,
		).Scan(&folderID); err != nil {
			t.Fatalf("find Alice folder: %v", err)
		}
		nowStr := db.FormatTime(time.Date(2024, 1, 15, 12, 0, 0, 0, time.UTC))
		msgID := id.MustNew(id.PrefixMessage)
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `
			INSERT INTO mail_messages (
				id, workspace_id, mail_account_id, folder_id, uidvalidity, uid,
				thread_id, message_id_header, subject, from_name, from_address,
				received_at, sort_at, text_body, snippet, raw_blob_sha256,
				body_fetched, archived_text, created_at, updated_at
			) VALUES (?, ?, ?, ?, 1, 9001, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'archive-privacy-sha', 1, 1, ?, ?)
		`, msgID, f.alice.WorkspaceID, acct.ID, folderID,
			"thr_"+msgID, msgID+"@example.test", f.markers.MailSubject,
			f.markers.MailAccountName, f.markers.Address, nowStr, nowStr,
			f.markers.MailSubject+" "+f.markers.SearchQuery, f.markers.MailSubject, nowStr, nowStr,
		); err != nil {
			t.Fatalf("seed archived marker message: %v", err)
		}

		// Subscribe to Alice's SSE stream before toggling OFF so we wait on
		// the observable job.updated completion event with zero sleeps.
		stream := openMailSSE(t, f.isolationFixture, f.aliceCookie)

		patchOnResp, patchOnBody := doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+acct.ID, map[string]any{
			"search_all_mail": true,
		}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, patchOnResp, patchOnBody, http.StatusOK, "")

		patchOffResp, patchOffBody := doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+acct.ID, map[string]any{
			"search_all_mail": false,
		}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, patchOffResp, patchOffBody, http.StatusOK, "")

		stream.waitJob(t, "", mail.KindSearchArchivePurge, "succeeded")
		return f.getAdmin(t, adminJobsAPIPath)
	})
}

// TestMailSearchAllSettingAndPurgeHTTP verifies the HTTP contract for
// search_all_mail and search_archive on MailAccountResource and
// PATCH /api/v1/mail/accounts/{id}:
//   - IMAP accounts expose search_all_mail=false and read-only search_archive
//     progress; POP3 accounts omit search_archive and reject search_all_mail
//     updates with 422,
//   - empty PATCH body still returns 422 while search_all_mail-only PATCH
//     succeeds,
//   - updating mail_search_archive_state progress never bumps
//     mail_accounts.version or causes 412 Precondition Failed on sibling
//     Settings PATCH requests carrying If-Match, and
//   - turning search_all_mail off runs the batched purge job clearing only
//     archived_text = 1 rows while preserving naturally aged-out mail.
func TestMailSearchAllSettingAndPurgeHTTP(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test", "pop.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	imapBox, err := fake.AddAccount("alice@example.test", "pw")
	if err != nil {
		t.Fatalf("AddAccount(imap): %v", err)
	}
	if _, err := fake.AddAccount("pop@example.test", "pw"); err != nil {
		t.Fatalf("AddAccount(pop3): %v", err)
	}

	// Deliver one old message (outside the default 90d local-copy window) and
	// one recent message (inside the window) so sync reconciles them naturally.
	deliverRaw(t, imapBox, "INBOX", []byte(
		"From: Sender <s@example.test>\r\nTo: alice@example.test\r\nSubject: Archived Header\r\n"+
			"Date: Mon, 01 Jan 2024 00:00:00 +0000\r\nMessage-ID: <arch@example.test>\r\n"+
			"Content-Type: text/plain; charset=utf-8\r\n\r\nArchived body text\r\n",
	), time.Date(2024, 1, 1, 0, 0, 0, 0, time.UTC))
	deliverRaw(t, imapBox, "INBOX", []byte(
		"From: Sender <s@example.test>\r\nTo: alice@example.test\r\nSubject: Aged Out Header\r\n"+
			"Date: Fri, 20 Nov 2026 09:00:00 +0000\r\nMessage-ID: <aged@example.test>\r\n"+
			"Content-Type: text/plain; charset=utf-8\r\n\r\nAged out body text\r\n",
	), localCopyRecent)

	f := newSingleUserFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test", "pop.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)

	imapAcct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "IMAP Account",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "pw",
	})
	pop3Acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "POP3 Account",
		"email":         "pop@example.test",
		"provider":      "pop3",
		"imap_host":     "pop.example.test",
		"imap_port":     995,
		"imap_security": "tls",
		"imap_username": "pop@example.test",
		"imap_password": "pw",
	})

	// Trigger initial sync of the IMAP account and wait for it to finish so
	// both real messages exist in SQLite before testing archive purge.
	syncResp, syncBody := doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/"+imapAcct.ID+"/sync", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, syncResp, syncBody, http.StatusAccepted, "")
	stream.waitJob(t, "", mail.KindSyncAccount, "succeeded")
	// Reload imapAcct to pick up its current ETag after sync.
	reloadResp, reloadBody := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath+"/"+imapAcct.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, reloadResp, reloadBody, http.StatusOK, "")
	imapAcct = decodeIsolation[mail.MailAccountResource](t, reloadBody)

	// 1. Default GET representation for IMAP vs POP3.
	if imapAcct.SearchAllMail {
		t.Fatalf("IMAP default search_all_mail = true, want false")
	}
	if imapAcct.SearchArchive == nil || imapAcct.SearchArchive.Status != mail.SearchArchiveStatusIdle ||
		imapAcct.SearchArchive.IndexedCount != 0 || imapAcct.SearchArchive.TotalCount != 0 {
		t.Fatalf("IMAP default search_archive = %+v, want idle 0/0", imapAcct.SearchArchive)
	}
	if pop3Acct.SearchAllMail || pop3Acct.SearchArchive != nil {
		t.Fatalf("POP3 search_all_mail=%v search_archive=%+v, want false/nil", pop3Acct.SearchAllMail, pop3Acct.SearchArchive)
	}

	// 2. Reject search_all_mail updates on POP3 accounts (both true and false).
	for _, val := range []bool{true, false} {
		resp, body := doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+pop3Acct.ID, map[string]any{
			"search_all_mail": val,
		}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")
	}

	// 3. Empty PATCH body still fails validation.
	emptyResp, emptyBody := doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+imapAcct.ID, map[string]any{}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, emptyResp, emptyBody, http.StatusUnprocessableEntity, "validation_failed")

	// 4. Enable search_all_mail via single-field PATCH with If-Match.
	onHeaders := sameOriginHeaders(f.ti)
	onHeaders["If-Match"] = imapAcct.ETag
	onResp, onBody := doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+imapAcct.ID, map[string]any{
		"search_all_mail": true,
	}, f.aliceCookie, onHeaders)
	assertAccountStatus(t, onResp, onBody, http.StatusOK, "")
	afterOn := decodeIsolation[mail.MailAccountResource](t, onBody)
	if !afterOn.SearchAllMail || afterOn.SearchArchive == nil || afterOn.SearchArchive.Status != mail.SearchArchiveStatusRunning {
		t.Fatalf("unexpected account after ON: %+v", afterOn)
	}
	if afterOn.ETag == imapAcct.ETag {
		t.Fatalf("expected ETag to advance on search_all_mail toggle: %q", afterOn.ETag)
	}

	// 5. Simulate background backfill progress updates in mail_search_archive_state:
	//    GET must reflect updated progress while keeping the EXACT same ETag,
	//    and a sibling Settings PATCH with If-Match: afterOn.ETag must succeed
	//    without 412 Precondition Failed!
	wsID := f.alice.WorkspaceID
	nowStr := db.FormatTime(f.ti.Clock.Now().UTC())
	if err := f.ti.DB.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		n, err := q.UpdateMailSearchArchiveProgress(ctx, sqlcgen.UpdateMailSearchArchiveProgressParams{
			Status:             mail.SearchArchiveStatusRunning,
			IndexedCount:       42,
			TotalCount:         120,
			CursorReceivedAt:   "2025-06-01T00:00:00.000000Z",
			CursorMessageID:    "msg_cursor",
			DailyBytesUsed:     512000,
			DailyBudgetDay:     "2026-11-26",
			UpdatedAt:          nowStr,
			WorkspaceID:        wsID,
			MailAccountID:      imapAcct.ID,
			ExpectedGeneration: 1,
		})
		if err != nil {
			return err
		}
		if n != 1 {
			t.Fatalf("UpdateMailSearchArchiveProgress affected %d rows, want 1", n)
		}
		return nil
	}); err != nil {
		t.Fatalf("update progress: %v", err)
	}

	getResp, getBody := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath+"/"+imapAcct.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, getResp, getBody, http.StatusOK, "")
	duringBackfill := decodeIsolation[mail.MailAccountResource](t, getBody)
	if duringBackfill.ETag != afterOn.ETag {
		t.Fatalf("progress update bumped ETag: got %q, want %q", duringBackfill.ETag, afterOn.ETag)
	}
	if duringBackfill.SearchArchive == nil ||
		duringBackfill.SearchArchive.Status != mail.SearchArchiveStatusRunning ||
		duringBackfill.SearchArchive.IndexedCount != 42 ||
		duringBackfill.SearchArchive.TotalCount != 120 {
		t.Fatalf("GET did not expose updated search_archive progress: %+v", duringBackfill.SearchArchive)
	}

	// List endpoint also exposes the updated search_archive progress.
	listResp, listBody := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, listResp, listBody, http.StatusOK, "")
	listPage := decodeIsolation[struct {
		Items []mail.MailAccountResource `json:"items"`
	}](t, listBody)
	var foundIMAP, foundPOP3 bool
	for _, it := range listPage.Items {
		switch it.ID {
		case imapAcct.ID:
			foundIMAP = true
			if !it.SearchAllMail || it.SearchArchive == nil || it.SearchArchive.IndexedCount != 42 || it.SearchArchive.TotalCount != 120 {
				t.Fatalf("LIST IMAP account missing progress: %+v", it)
			}
		case pop3Acct.ID:
			foundPOP3 = true
			if it.SearchAllMail || it.SearchArchive != nil {
				t.Fatalf("LIST POP3 account unexpectedly has archive state: %+v", it)
			}
		}
	}
	if !foundIMAP || !foundPOP3 {
		t.Fatalf("LIST missing accounts: imap=%v pop3=%v", foundIMAP, foundPOP3)
	}

	// Sibling Settings PATCH with the pre-progress ETag succeeds (no 412!).
	renameHeaders := sameOriginHeaders(f.ti)
	renameHeaders["If-Match"] = afterOn.ETag
	renameResp, renameBody := doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+imapAcct.ID, map[string]any{
		"name": "Renamed During Backfill",
	}, f.aliceCookie, renameHeaders)
	assertAccountStatus(t, renameResp, renameBody, http.StatusOK, "")
	renamed := decodeIsolation[mail.MailAccountResource](t, renameBody)
	if renamed.Name != "Renamed During Backfill" || renamed.SearchArchive == nil || renamed.SearchArchive.IndexedCount != 42 {
		t.Fatalf("unexpected account after rename during backfill: %+v", renamed)
	}

	// 6. Store archived_text = 1 on the old headers-only message via the
	//    generation-guarded StoreArchivedMailMessageText query while leaving
	//    the recent prefetched message at archived_text = 0, then turn
	//    search_all_mail OFF and wait on the SSE job.updated event.
	var archivedMsgID, agedOutMsgID string
	if err := f.ti.DB.Reader().QueryRowContext(ctx,
		`SELECT id FROM mail_messages WHERE workspace_id = ? AND mail_account_id = ? AND message_id_header = 'arch@example.test'`,
		wsID, imapAcct.ID,
	).Scan(&archivedMsgID); err != nil {
		t.Fatalf("find old message: %v", err)
	}
	if err := f.ti.DB.Reader().QueryRowContext(ctx,
		`SELECT id FROM mail_messages WHERE workspace_id = ? AND mail_account_id = ? AND message_id_header = 'aged@example.test'`,
		wsID, imapAcct.ID,
	).Scan(&agedOutMsgID); err != nil {
		t.Fatalf("find recent message: %v", err)
	}
	if err := f.ti.DB.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		n, err := q.StoreArchivedMailMessageText(ctx, sqlcgen.StoreArchivedMailMessageTextParams{
			TextBody:           "Archived body text",
			Snippet:            "Archived snip",
			RawBlobSha256:      "arch-sha",
			UpdatedAt:          nowStr,
			WorkspaceID:        wsID,
			MailAccountID:      imapAcct.ID,
			ID:                 archivedMsgID,
			ExpectedGeneration: 1,
		})
		if err != nil {
			return err
		}
		if n != 1 {
			t.Fatalf("StoreArchivedMailMessageText affected %d rows, want 1", n)
		}
		return nil
	}); err != nil {
		t.Fatalf("store archived text: %v", err)
	}

	offHeaders := sameOriginHeaders(f.ti)
	offHeaders["If-Match"] = renamed.ETag
	offResp, offBody := doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+imapAcct.ID, map[string]any{
		"search_all_mail": false,
	}, f.aliceCookie, offHeaders)
	assertAccountStatus(t, offResp, offBody, http.StatusOK, "")
	afterOff := decodeIsolation[mail.MailAccountResource](t, offBody)
	if afterOff.SearchAllMail {
		t.Fatal("expected search_all_mail = false after OFF PATCH")
	}

	stream.waitJob(t, "", mail.KindSearchArchivePurge, "succeeded")

	finalResp, finalBody := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath+"/"+imapAcct.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, finalResp, finalBody, http.StatusOK, "")
	finalAcct := decodeIsolation[mail.MailAccountResource](t, finalBody)
	if finalAcct.SearchAllMail || finalAcct.SearchArchive == nil ||
		finalAcct.SearchArchive.Status != mail.SearchArchiveStatusIdle ||
		finalAcct.SearchArchive.IndexedCount != 0 || finalAcct.SearchArchive.TotalCount != 0 {
		t.Fatalf("unexpected account state after purge completed: %+v", finalAcct)
	}

	archivedRow, err := f.ti.DB.Queries().GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: wsID, ID: archivedMsgID})
	if err != nil {
		t.Fatal(err)
	}
	if archivedRow.TextBody != "" || archivedRow.Snippet != "" || archivedRow.BodyFetched != 0 ||
		archivedRow.RawBlobSha256 != "" || archivedRow.ArchivedText != 0 || archivedRow.Subject != "Archived Header" {
		t.Fatalf("archived row after HTTP purge unexpected: %+v", archivedRow)
	}

	agedRow, err := f.ti.DB.Queries().GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: wsID, ID: agedOutMsgID})
	if err != nil {
		t.Fatal(err)
	}
	if agedRow.TextBody != "Aged out body text" || agedRow.BodyFetched != 1 || agedRow.ArchivedText != 0 {
		t.Fatalf("cached message was mutated by HTTP purge: %+v", agedRow)
	}
}

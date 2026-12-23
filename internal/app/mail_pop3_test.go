package app_test

import (
	"net/http"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// A POP3 account downloads into local folders that the folder list, the
// message list and search all show, and its server retention is set over
// the API.
func TestMailPOP3SyncsIntoLocalFoldersHTTP(t *testing.T) {
	t.Parallel()
	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"pop.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	box, err := fake.AddAccount("alice@example.test", "pop3-pw")
	if err != nil {
		t.Fatal(err)
	}
	for _, subject := range []string{"Harbour schedule", "Lighthouse rota"} {
		box.DeliverPOP3Message(fakemail.SeedMessage{
			From: "Samira <samira@studio.example>", To: []string{"alice@example.test"},
			Subject: subject, Body: "The quokka ferry leaves at noon.",
		})
	}

	f := newSingleUserFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "pop.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"provider":      "pop3",
		"name":          "Alice POP3",
		"email":         "alice@example.test",
		"imap_host":     "pop.example.test",
		"imap_port":     995,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "pop3-pw",
	})
	if acct.Protocol != "pop3" || acct.POP3 == nil || acct.POP3.Retention != "keep" || acct.POP3.DeleteOnEmptyTrash {
		t.Fatalf("new POP3 account = %+v, want protocol pop3 leaving mail on the server", acct)
	}
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	for _, name := range []string{"INBOX", "Sent", "Drafts", "Archive", "Trash"} {
		if _, ok := folders[name]; !ok {
			t.Fatalf("folders = %v, want local %s", folders, name)
		}
	}
	page := listMailMessagesHTTP(t, f, f.aliceCookie, "folder_id="+folders["INBOX"].ID)
	if len(page.Items) != 2 {
		t.Fatalf("inbox = %+v, want both POP3 messages", page.Items)
	}
	assertSearchSubjects(t, f, f.aliceCookie, "quokka", "Harbour schedule", "Lighthouse rota")
	if n := len(box.POP3Messages()); n != 2 {
		t.Fatalf("server has %d messages after the default sync, want both left there", n)
	}

	// Retention over the API: a stale ETag is refused, the current one saves.
	path := mailAccountsPath + "/" + acct.ID + "/pop3"
	body := map[string]any{"retention": "immediate", "retention_days": 30, "delete_on_empty_trash": false}
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = `"stale"`
	resp, raw := doJSONReq(t, f.ti, http.MethodPatch, path, body, f.aliceCookie, headers)
	assertAccountStatus(t, resp, raw, http.StatusPreconditionFailed, "")
	headers["If-Match"] = acct.ETag
	resp, raw = doJSONReq(t, f.ti, http.MethodPatch, path, body, f.aliceCookie, headers)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	if got := decodeIsolation[mail.MailAccountResource](t, raw); got.POP3 == nil || got.POP3.Retention != "immediate" {
		t.Fatalf("after PATCH pop3 = %+v", got.POP3)
	}

	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	if msgs := box.POP3Messages(); len(msgs) != 0 {
		t.Fatalf("server keeps %d messages after an immediate-retention sync", len(msgs))
	}
	if !strings.HasSuffix(strings.Join(fake.POP3Log(), ","), "QUIT") {
		t.Fatalf("session did not end with QUIT: %v", fake.POP3Log())
	}
	assertSearchSubjects(t, f, f.aliceCookie, "quokka", "Harbour schedule", "Lighthouse rota")
}

// TestMailPOP3TrashClearsFlagsAndUndoHTTP checks over HTTP that moving a
// flagged unread POP3 message to Trash marks it read, clears its flag, reports
// both in Moved, and restores both on Undo.
func TestMailPOP3TrashClearsFlagsAndUndoHTTP(t *testing.T) {
	t.Parallel()
	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"pop.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	box, err := fake.AddAccount("alice@example.test", "pop3-pw")
	if err != nil {
		t.Fatal(err)
	}
	box.DeliverPOP3Message(fakemail.SeedMessage{
		From: "Samira <samira@studio.example>", To: []string{"alice@example.test"},
		Subject: "Flagged POP3 note", Body: "Remember the buoy lights.",
	})

	f := newSingleUserFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "pop.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"provider":      "pop3",
		"name":          "Alice POP3",
		"email":         "alice@example.test",
		"imap_host":     "pop.example.test",
		"imap_port":     995,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "pop3-pw",
	})
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	msg := subjectsInFolder(t, f, f.aliceCookie, folders["INBOX"].ID)["Flagged POP3 note"]
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{"action": "flag", "message_ids": []string{msg.ID}})

	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailActionsPath, map[string]any{
		"action":      "trash",
		"message_ids": []string{msg.ID},
		"folder_id":   folders["INBOX"].ID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	res := decodeIsolation[mail.MailMessageActionResult](t, raw)
	if len(res.Moved) != 1 || res.Moved[0].MessageID != msg.ID || res.Moved[0].FromFolderID != folders["INBOX"].ID || !res.Moved[0].WasUnread || !res.Moved[0].WasFlagged {
		t.Fatalf("POP3 trash moved = %+v, want WasUnread=true WasFlagged=true from INBOX", res.Moved)
	}
	inTrash := subjectsInFolder(t, f, f.aliceCookie, folders["Trash"].ID)["Flagged POP3 note"]
	if !inTrash.IsRead || inTrash.IsFlagged {
		t.Fatalf("POP3 Trash message = %+v, want read=true flagged=false", inTrash)
	}
	folders = listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	if folders["Trash"].TotalCount != 1 || folders["Trash"].UnreadCount != 0 {
		t.Fatalf("POP3 Trash counts = %d/%d, want 1/0", folders["Trash"].TotalCount, folders["Trash"].UnreadCount)
	}

	// Undo: move back, mark_unread, flag.
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{
		"action":                "move",
		"message_ids":           []string{msg.ID},
		"destination_folder_id": folders["INBOX"].ID,
	})
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{"action": "mark_unread", "message_ids": []string{msg.ID}})
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{"action": "flag", "message_ids": []string{msg.ID}})

	restored := subjectsInFolder(t, f, f.aliceCookie, folders["INBOX"].ID)["Flagged POP3 note"]
	if restored.IsRead || !restored.IsFlagged {
		t.Fatalf("POP3 restored INBOX message = %+v, want read=false flagged=true", restored)
	}
}

// TestMailPOP3TrashSpamUsageHTTP verifies combined POP3 Trash + Spam storage
// accounting across /api/v1/mail/accounts and /api/v1/mail/folders, 75% / 100%
// thresholds, Empty Trash / Empty Spam updates, and that mail is never
// auto-deleted or blocked from moving to Trash/Spam above 100%.
func TestMailPOP3TrashSpamUsageHTTP(t *testing.T) {
	t.Parallel()
	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"pop.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	box, err := fake.AddAccount("alice@example.test", "pop3-pw")
	if err != nil {
		t.Fatal(err)
	}
	for _, subject := range []string{"Trash chunk", "Spam chunk", "Over cap move"} {
		box.DeliverPOP3Message(fakemail.SeedMessage{
			From: "Samira <samira@studio.example>", To: []string{"alice@example.test"},
			Subject: subject, Body: "POP3 storage cap test body for " + subject,
		})
	}

	f := newSingleUserFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "pop.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"provider":      "pop3",
		"name":          "Alice POP3",
		"email":         "alice@example.test",
		"imap_host":     "pop.example.test",
		"imap_port":     995,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "pop3-pw",
	})
	if acct.POP3 == nil || acct.POP3.TrashUsage == nil || acct.POP3.TrashUsage.CapBytes != mail.DefaultPOP3TrashCapBytes || acct.POP3.TrashUsage.UsedBytes != 0 || acct.POP3.TrashUsage.Level != mail.POP3TrashUsageLevelNormal {
		t.Fatalf("new POP3 account trash_usage = %+v, want 0/500MiB/normal", acct.POP3)
	}
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	// Create a local Spam folder and assign it RoleSpam.
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailFoldersPath, map[string]any{
		"account_id": acct.ID,
		"name":       "Spam",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	spamFolder := decodeIsolation[mail.MailFolderResource](t, raw)

	resp, raw = doJSONReq(t, f.ti, http.MethodPut, mailAccountsPath+"/"+acct.ID+"/folder-roles", map[string]any{
		"overrides": []map[string]any{{"role": "spam", "folder_id": spamFolder.ID}},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")

	folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	inboxMsgs := subjectsInFolder(t, f, f.aliceCookie, folders["INBOX"].ID)

	setMsgSize := func(msgID string, bytes int64) {
		t.Helper()
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
			`UPDATE mail_messages SET size_bytes = ? WHERE id = ?`, bytes, msgID); err != nil {
			t.Fatalf("update size_bytes: %v", err)
		}
	}
	setMsgSize(inboxMsgs["Trash chunk"].ID, 250<<20)
	setMsgSize(inboxMsgs["Spam chunk"].ID, 150<<20)
	setMsgSize(inboxMsgs["Over cap move"].ID, 120<<20)

	// Move Trash chunk (250 MiB) to Trash and Spam chunk (150 MiB) to Spam -> 400 MiB (warning).
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{"action": "trash", "message_ids": []string{inboxMsgs["Trash chunk"].ID}})
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{"action": "spam", "message_ids": []string{inboxMsgs["Spam chunk"].ID}})

	assertAccountAndFoldersUsage := func(wantTrash, wantSpam, wantUsed int64, wantLevel string) {
		t.Helper()
		resp, raw := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath+"/"+acct.ID, nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		gotAcct := decodeIsolation[mail.MailAccountResource](t, raw)
		if gotAcct.POP3 == nil || gotAcct.POP3.TrashUsage == nil {
			t.Fatalf("GET account missing pop3.trash_usage: %+v", gotAcct.POP3)
		}
		u := gotAcct.POP3.TrashUsage
		if u.TrashBytes != wantTrash || u.SpamBytes != wantSpam || u.UsedBytes != wantUsed || u.CapBytes != mail.DefaultPOP3TrashCapBytes || u.Level != wantLevel {
			t.Fatalf("account trash_usage = %+v, want trash=%d spam=%d used=%d level=%q", u, wantTrash, wantSpam, wantUsed, wantLevel)
		}
		gotFolders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
		for _, name := range []string{"Trash", "Spam"} {
			fu := gotFolders[name].POP3TrashUsage
			if fu == nil || *fu != *u {
				t.Fatalf("folder %s pop3_trash_usage = %+v, want %+v", name, fu, u)
			}
		}
		if gotFolders["INBOX"].POP3TrashUsage != nil {
			t.Fatalf("INBOX unexpectedly had pop3_trash_usage: %+v", gotFolders["INBOX"].POP3TrashUsage)
		}
	}

	assertAccountAndFoldersUsage(250<<20, 150<<20, 400<<20, mail.POP3TrashUsageLevelWarning)

	// Moving Over cap move (120 MiB) to Trash pushes combined storage to 520 MiB (exceeded) and is NEVER blocked.
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{"action": "trash", "message_ids": []string{inboxMsgs["Over cap move"].ID}})
	assertAccountAndFoldersUsage(370<<20, 150<<20, 520<<20, mail.POP3TrashUsageLevelExceeded)

	// Moving Over cap move to Spam while already above 100% is also never blocked.
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{
		"action":                "move",
		"message_ids":           []string{inboxMsgs["Over cap move"].ID},
		"destination_folder_id": folders["Spam"].ID,
	})
	assertAccountAndFoldersUsage(250<<20, 270<<20, 520<<20, mail.POP3TrashUsageLevelExceeded)

	// Empty Trash drops Trash usage to 0 while leaving Spam intact.
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailFoldersPath+"/"+folders["Trash"].ID+"/empty", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	emptyRes := decodeIsolation[mail.EmptyMailFolderResult](t, raw)
	if emptyRes.Folder.POP3TrashUsage == nil || emptyRes.Folder.POP3TrashUsage.UsedBytes != 270<<20 || emptyRes.Folder.POP3TrashUsage.Level != mail.POP3TrashUsageLevelNormal {
		t.Fatalf("empty Trash result pop3_trash_usage = %+v, want 270MiB normal", emptyRes.Folder.POP3TrashUsage)
	}
	assertAccountAndFoldersUsage(0, 270<<20, 270<<20, mail.POP3TrashUsageLevelNormal)

	// Empty Spam drops combined usage to 0.
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailFoldersPath+"/"+folders["Spam"].ID+"/empty", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	assertAccountAndFoldersUsage(0, 0, 0, mail.POP3TrashUsageLevelNormal)
}

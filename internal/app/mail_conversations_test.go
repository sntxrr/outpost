package app_test

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const mailConversationsPath = "/api/v1/mail/conversations"

type mailConversationsPage struct {
	Items      []mail.MailConversationSummary `json:"items"`
	NextCursor *string                        `json:"next_cursor"`
	HasMore    bool                           `json:"has_more"`
}

func listMailConversationsHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, query string) mailConversationsPage {
	t.Helper()
	path := mailConversationsPath
	if query != "" {
		path += "?" + query
	}
	resp, body := doJSONReq(t, f.ti, http.MethodGet, path, nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var page mailConversationsPage
	if err := json.Unmarshal(body, &page); err != nil {
		t.Fatalf("decode mail conversations page: %v", err)
	}
	return page
}

func getMailConversationHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, threadID, query string) mail.MailConversation {
	t.Helper()
	path := mailConversationsPath + "/" + threadID
	if query != "" {
		path += "?" + query
	}
	resp, body := doJSONReq(t, f.ti, http.MethodGet, path, nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	return decodeIsolation[mail.MailConversation](t, body)
}

// TestMailConversationsHTTP syncs a reply thread spread over Inbox, Sent,
// Archive and Trash from a real IMAP server and reads it back as one
// conversation, then pages through the conversation list while new mail
// arrives.
func TestMailConversationsHTTP(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	acctIMAP, err := fake.AddAccount("alice@example.test", "conversations-pw")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}
	for name, use := range map[string]imap.MailboxAttr{"Sent": imap.MailboxAttrSent, "Archive": imap.MailboxAttrArchive, "Trash": imap.MailboxAttrTrash} {
		if err := acctIMAP.CreateMailbox(name, use); err != nil {
			t.Fatalf("CreateMailbox %s: %v", name, err)
		}
	}
	base := time.Date(2026, 11, 30, 8, 0, 0, 0, time.UTC)
	deliver := func(mailbox string, minutes int, from, subject string, headers map[string]string, flags ...imap.Flag) {
		t.Helper()
		if _, err := acctIMAP.DeliverMessage(mailbox, fakemail.SeedMessage{
			From: from, To: []string{"alice@example.test"}, Subject: subject, Body: subject + " body",
			Date: base.Add(time.Duration(minutes) * time.Minute), Headers: headers, Flags: flags,
		}); err != nil {
			t.Fatalf("DeliverMessage %q: %v", subject, err)
		}
	}
	// Three messages that stand alone, then the trip conversation: Samira's
	// first message (also archived), Alice's reply in Sent, Samira's answer,
	// and a deleted follow-up in Trash.
	for i, subject := range []string{"Standalone A", "Standalone B", "Standalone C"} {
		deliver("INBOX", i*10, "news@example.test", subject, map[string]string{"Message-ID": "<standalone-" + subject[len(subject)-1:] + "@example.test>"})
	}
	trip1 := map[string]string{"Message-ID": "<trip-1@studio.example>"}
	deliver("INBOX", 60, "Samira <samira@studio.example>", "Ridge trip", trip1, imap.FlagSeen)
	deliver("Archive", 60, "Samira <samira@studio.example>", "Ridge trip", trip1, imap.FlagSeen)
	deliver("Sent", 70, "Alice <alice@example.test>", "Re: Ridge trip", map[string]string{
		"Message-ID": "<trip-2@example.test>", "In-Reply-To": "<trip-1@studio.example>", "References": "<trip-1@studio.example>",
	}, imap.FlagSeen)
	deliver("INBOX", 80, "Samira <samira@studio.example>", "Re: Ridge trip", map[string]string{
		"Message-ID": "<trip-3@studio.example>", "In-Reply-To": "<trip-2@example.test>",
		"References": "<trip-1@studio.example> <trip-2@example.test>",
	})
	deliver("Trash", 90, "Samira <samira@studio.example>", "Re: Ridge trip", map[string]string{
		"Message-ID": "<trip-4@studio.example>", "In-Reply-To": "<trip-3@studio.example>",
		"References": "<trip-1@studio.example> <trip-2@example.test> <trip-3@studio.example>",
	})

	f := newSingleUserFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name": "Personal", "email": "alice@example.test",
		"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
		"imap_username": "alice@example.test", "imap_password": "conversations-pw",
	})
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	// Page 1 of the Inbox: the trip conversation, shown at Samira's answer,
	// then the newest standalone message.
	page1 := listMailConversationsHTTP(t, f, f.aliceCookie, "view=all_inboxes&limit=2")
	if len(page1.Items) != 2 || !page1.HasMore || page1.NextCursor == nil {
		t.Fatalf("page1 = %+v, want 2 items and a next cursor", page1)
	}
	trip := page1.Items[0]
	if !id.IsValid(id.PrefixThread, trip.ID) {
		t.Fatalf("trip conversation ID %q is not a thr_ ID", trip.ID)
	}
	if trip.Subject != "Ridge trip" || trip.Snippet != "Re: Ridge trip body" {
		t.Fatalf("trip row subject/snippet = %q/%q", trip.Subject, trip.Snippet)
	}
	// Inbox, Sent and the archived copy are three messages; the Trash one is left out.
	if trip.MessageCount != 3 || trip.UnreadCount != 1 || trip.IsRead {
		t.Fatalf("trip row counts = %d messages, %d unread, read=%v; want 3, 1, false", trip.MessageCount, trip.UnreadCount, trip.IsRead)
	}
	if len(trip.Participants) != 2 || trip.Participants[0].Address != "samira@studio.example" || trip.Participants[1].Address != "alice@example.test" {
		t.Fatalf("trip participants = %+v, want Samira then Alice", trip.Participants)
	}
	if page1.Items[1].Subject != "Standalone C" || page1.Items[1].MessageCount != 1 {
		t.Fatalf("page1[1] = %+v, want Standalone C on its own", page1.Items[1])
	}

	// Reading the conversation: each message once, newest first, with the
	// copies of Samira's first message together.
	conv := getMailConversationHTTP(t, f, f.aliceCookie, trip.ID, "")
	if conv.Subject != "Ridge trip" || len(conv.Messages) != 3 {
		t.Fatalf("conversation = %q with %d messages, want Ridge trip with 3", conv.Subject, len(conv.Messages))
	}
	wantOrder := []string{"Re: Ridge trip", "Re: Ridge trip", "Ridge trip"}
	for i, m := range conv.Messages {
		if m.Subject != wantOrder[i] || m.ThreadID != trip.ID {
			t.Fatalf("message %d = %q in %q, want %q in %q", i, m.Subject, m.ThreadID, wantOrder[i], trip.ID)
		}
	}
	if got := len(conv.Messages[2].CopyIDs); got != 2 {
		t.Fatalf("first message has %d copies, want 2 (Inbox and Archive)", got)
	}
	if conv.Messages[2].FolderID == "" || conv.Messages[1].From == nil || conv.Messages[1].From.Address != "alice@example.test" {
		t.Fatalf("unexpected conversation messages: %+v", conv.Messages)
	}
	if conv.Messages[0].IsSent || !conv.Messages[1].IsSent || conv.Messages[2].IsSent {
		t.Fatalf("conversation IsSent = [%v, %v, %v], want [false, true, false]",
			conv.Messages[0].IsSent, conv.Messages[1].IsSent, conv.Messages[2].IsSent)
	}
	withTrash := getMailConversationHTTP(t, f, f.aliceCookie, trip.ID, "include_trash=true")
	if len(withTrash.Messages) != 4 {
		t.Fatalf("include_trash conversation has %d messages, want 4", len(withTrash.Messages))
	}

	// Sent shows the same conversation, at Alice's reply.
	var sentID string
	resp, body := doJSONReq(t, f.ti, http.MethodGet, mailFoldersPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var folders struct {
		Items []mail.MailFolderResource `json:"items"`
	}
	if err := json.Unmarshal(body, &folders); err != nil {
		t.Fatalf("decode folders: %v", err)
	}
	for _, folder := range folders.Items {
		if folder.Role == mail.RoleSent {
			sentID = folder.ID
		}
	}
	sent := listMailConversationsHTTP(t, f, f.aliceCookie, "folder_id="+sentID)
	if len(sent.Items) != 1 || sent.Items[0].ID != trip.ID || sent.Items[0].Snippet != "Re: Ridge trip body" || sent.Items[0].From.Address != "alice@example.test" {
		t.Fatalf("Sent conversations = %+v, want the trip conversation at Alice's reply", sent.Items)
	}

	// A reply to Standalone C arrives mid-scroll. It moves that conversation
	// to the top, so the next page neither repeats it nor skips the rest.
	deliver("INBOX", 120, "news@example.test", "Re: Standalone C", map[string]string{
		"Message-ID": "<standalone-reply@example.test>", "In-Reply-To": "<standalone-C@example.test>",
	})
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	page2 := listMailConversationsHTTP(t, f, f.aliceCookie, "view=all_inboxes&limit=2&cursor="+*page1.NextCursor)
	if len(page2.Items) != 2 || page2.HasMore || page2.Items[0].Subject != "Standalone B" || page2.Items[1].Subject != "Standalone A" {
		t.Fatalf("page2 = %+v, want Standalone B then A and no more", page2)
	}
	fresh := listMailConversationsHTTP(t, f, f.aliceCookie, "view=all_inboxes&limit=10")
	if len(fresh.Items) != 4 || fresh.Items[0].ID != page1.Items[1].ID || fresh.Items[0].MessageCount != 2 {
		t.Fatalf("fresh list = %+v, want Standalone C's conversation on top with 2 messages", fresh.Items)
	}
	if fresh.Items[1].ID != trip.ID {
		t.Fatalf("trip conversation ID changed across syncs: %q -> %q", trip.ID, fresh.Items[1].ID)
	}

	// The flat list carries each message's conversation.
	flat := listMailMessagesHTTP(t, f, f.aliceCookie, "view=all_inboxes&limit=10")
	for _, m := range flat.Items {
		if !id.IsValid(id.PrefixThread, m.ThreadID) {
			t.Fatalf("message %q has thread_id %q", m.Subject, m.ThreadID)
		}
	}

	// Unknown and malformed conversation IDs are 404s.
	for _, missing := range []string{id.MustNew(id.PrefixThread), "not-a-thread"} {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, mailConversationsPath+"/"+missing, nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	}
}

// TestMailConversationsIsSentHTTP verifies server-computed is_sent over HTTP
// for Sending Identity list echoes, dual Inbox+Sent copies, and spoofed-From
// spam-only exclusion.
func TestMailConversationsIsSentHTTP(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	acctIMAP, err := fake.AddAccount("alice@example.test", "sent-flags-pw")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}
	for name, use := range map[string]imap.MailboxAttr{"Sent": imap.MailboxAttrSent, "Spam": imap.MailboxAttrJunk} {
		if err := acctIMAP.CreateMailbox(name, use); err != nil {
			t.Fatalf("CreateMailbox %s: %v", name, err)
		}
	}
	base := time.Date(2026, 11, 30, 9, 0, 0, 0, time.UTC)
	deliver := func(mailbox string, minutes int, from, subject string, headers map[string]string) {
		t.Helper()
		if _, err := acctIMAP.DeliverMessage(mailbox, fakemail.SeedMessage{
			From: from, To: []string{"alice@example.test"}, Subject: subject, Body: subject + " body",
			Date: base.Add(time.Duration(minutes) * time.Minute), Headers: headers, Flags: []imap.Flag{imap.FlagSeen},
		}); err != nil {
			t.Fatalf("DeliverMessage %q: %v", subject, err)
		}
	}

	// Thread 1: incoming message, dual Inbox+Sent self-sent copy (unconfigured alias),
	// and a mailing-list echo in INBOX from a configured Sending Identity.
	deliver("INBOX", 0, "Samira <samira@studio.example>", "Design review", map[string]string{"Message-ID": "<rev-1@studio.example>"})
	dualHdrs := map[string]string{"Message-ID": "<rev-2@example.test>", "In-Reply-To": "<rev-1@studio.example>", "References": "<rev-1@studio.example>"}
	deliver("INBOX", 10, "External Alias <ext-alias@other.example>", "Re: Design review", dualHdrs)
	deliver("Sent", 10, "External Alias <ext-alias@other.example>", "Re: Design review", dualHdrs)
	deliver("INBOX", 20, "Alice Team <alice.team@example.test>", "Re: Design review", map[string]string{
		"Message-ID": "<rev-3@list.example>", "In-Reply-To": "<rev-2@example.test>", "References": "<rev-1@studio.example> <rev-2@example.test>",
	})

	// Thread 2: spoofed-From phishing email living exclusively in Spam.
	deliver("Spam", 30, "Alice <alice@example.test>", "Urgent wire", map[string]string{"Message-ID": "<spoof-1@spam.example>"})

	f := newSingleUserFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name": "Personal", "email": "alice@example.test",
		"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
		"imap_username": "alice@example.test", "imap_password": "sent-flags-pw",
	})
	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailIdentitiesPath, map[string]any{
		"account_id":   acct.ID,
		"email":        "alice.team@example.test",
		"display_name": "Alice Team",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")

	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	inboxConvs := listMailConversationsHTTP(t, f, f.aliceCookie, "view=all_inboxes&limit=10")
	if len(inboxConvs.Items) != 1 {
		t.Fatalf("inbox conversations = %d, want 1", len(inboxConvs.Items))
	}
	conv := getMailConversationHTTP(t, f, f.aliceCookie, inboxConvs.Items[0].ID, "")
	if len(conv.Messages) != 3 {
		t.Fatalf("thread messages = %d, want 3", len(conv.Messages))
	}
	// Newest first: [Sending Identity echo, dual Inbox+Sent copy, incoming Samira].
	if !conv.Messages[0].IsSent || !conv.Messages[1].IsSent || conv.Messages[2].IsSent {
		t.Fatalf("thread IsSent = [%v, %v, %v], want [true, true, false]",
			conv.Messages[0].IsSent, conv.Messages[1].IsSent, conv.Messages[2].IsSent)
	}
	if len(conv.Messages[1].CopyIDs) != 2 {
		t.Fatalf("dual copy Count = %d, want 2", len(conv.Messages[1].CopyIDs))
	}

	var spamID string
	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailFoldersPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var folders struct {
		Items []mail.MailFolderResource `json:"items"`
	}
	if err := json.Unmarshal(body, &folders); err != nil {
		t.Fatalf("decode folders: %v", err)
	}
	for _, folder := range folders.Items {
		if folder.Role == mail.RoleSpam {
			spamID = folder.ID
		}
	}
	spamConvs := listMailConversationsHTTP(t, f, f.aliceCookie, "folder_id="+spamID)
	if len(spamConvs.Items) != 1 {
		t.Fatalf("spam conversations = %d, want 1", len(spamConvs.Items))
	}
	spamConv := getMailConversationHTTP(t, f, f.aliceCookie, spamConvs.Items[0].ID, "include_trash=true")
	if len(spamConv.Messages) != 1 || spamConv.Messages[0].IsSent {
		t.Fatalf("spam conversation = %+v, want 1 message with IsSent=false", spamConv.Messages)
	}
}

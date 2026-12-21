package app_test

import (
	"crypto/ecdh"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/webpush"
)

func setMailDesktopNotificationsHTTP(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, enabled bool) {
	t.Helper()
	resp, raw := doJSONReq(t, ti, http.MethodGet, "/api/v1/me/preferences", nil, cookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	prefs := decodeIsolation[struct {
		ETag string `json:"etag"`
	}](t, raw)
	h := sameOriginHeaders(ti)
	h["If-Match"] = prefs.ETag
	resp, raw = doJSONReq(t, ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
		"mail_desktop_notifications": enabled,
	}, cookie, h)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
}

func decodeMailPushPayload(t *testing.T, priv *ecdh.PrivateKey, auth []byte, req capturedPushRequest, forbiddenContent ...string) webpush.Payload {
	t.Helper()
	plain := decryptPushCiphertext(t, priv, auth, req.Body)
	for _, secret := range forbiddenContent {
		if secret == "" {
			continue
		}
		if strings.Contains(string(plain), secret) || strings.Contains(string(req.Body), secret) {
			t.Fatalf("push payload leaked message content %q: plain=%q", secret, plain)
		}
	}
	var got webpush.Payload
	if err := json.Unmarshal(plain, &got); err != nil {
		t.Fatalf("decode decrypted push payload %q: %v", plain, err)
	}
	if got.Type != webpush.EventTypeMail ||
		wire.ValidateReference(got.Reference) != nil ||
		wire.ValidateCollapseID(got.CollapseID) != nil {
		t.Fatalf("unexpected mail push payload: %+v", got)
	}
	if strings.Contains(string(plain), "msg_") {
		t.Fatalf("mail push payload leaked legacy message ID: %q", plain)
	}
	return got
}

func TestWebPushNewMailIMAPHTTP(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	aliceFake, err := fake.AddAccount("alice@example.test", "alice-pw")
	if err != nil {
		t.Fatal(err)
	}
	if err := aliceFake.CreateMailbox("Archive"); err != nil {
		t.Fatal(err)
	}
	aliceExcludedFake, err := fake.AddAccount("alice-work@example.test", "alice-work-pw")
	if err != nil {
		t.Fatal(err)
	}

	// Seed initial messages before Outpost connects.
	initUID, err := aliceFake.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Samira <samira@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: "Seeded before sync",
		Body:    "Initial backfill message.",
		Headers: map[string]string{"Message-ID": "<imap-init-1@studio.example>"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := aliceFake.DeliverMessage("Archive", fakemail.SeedMessage{
		From:    "Samira <samira@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: "Older archived mail",
		Body:    "Lives in Archive initially.",
		Headers: map[string]string{"Message-ID": "<imap-arch-old@studio.example>"},
	}); err != nil {
		t.Fatal(err)
	}

	pushHosts := []string{"fcm.googleapis.com"}
	fakePush := newFakePushService(t, pushHosts, nil)
	mergedNet := fakePush.mergeNetwork(fake.ProviderNetwork(true, "imap.example.test"), pushHosts)

	dataDir := t.TempDir()
	f := newIsolationFixture(t,
		testutil.WithDataDir(dataDir),
		testutil.WithProviderNetwork(mergedNet),
	)

	// Enable desktop mail notifications for Alice and register push subscriptions for Alice and Bob.
	setMailDesktopNotificationsHTTP(t, f.ti, f.aliceCookie, true)
	setMailDesktopNotificationsHTTP(t, f.ti, f.bobCookie, true)

	_, alicePriv, aliceAuth := createTestPushSubscriptionHTTP(t, f.ti, f.aliceCookie, "https://fcm.googleapis.com/fcm/send/alice-imap", "Alice Chrome")
	_, _, _ = createTestPushSubscriptionHTTP(t, f.ti, f.bobCookie, "https://fcm.googleapis.com/fcm/send/bob-imap", "Bob Chrome")

	resp, body := doJSONReq(t, f.ti, http.MethodGet, pushVAPIDKeyPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	vapidPub := decodeIsolation[struct {
		PublicKey string `json:"public_key"`
	}](t, body).PublicKey

	stream := openMailSSE(t, f, f.aliceCookie)

	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Personal",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "alice-pw",
	})
	excludedAcct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Work",
		"email":         "alice-work@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice-work@example.test",
		"imap_password": "alice-work-pw",
	})
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+excludedAcct.ID, map[string]any{
		"include_in_all_inboxes": false,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Add an alias Sending Identity on Alice's Personal account.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/mail/identities", map[string]any{
		"account_id": acct.ID,
		"email":      "alice-alias@example.test",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")

	// 1. Initial sync imports existing messages without sending any pushes.
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, excludedAcct.ID, "succeeded")

	folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	if _, err := aliceFake.WaitConnections(t.Context(), func(s fakemail.ConnStats) bool { return s.Idling == 1 }); err != nil {
		t.Fatalf("wait for IDLE on alice: %v", err)
	}

	// 2. Real new mail delivered live via IDLE sends ONE zero-content push to Alice only.
	if _, err := aliceFake.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Ada Lovelace <ada@external.example>",
		To:      []string{"alice@example.test"},
		Subject: "Confidential Q4 Numbers",
		Body:    "Private body text.",
		Headers: map[string]string{"Message-ID": "<imap-live-1@external.example>"},
	}); err != nil {
		t.Fatal(err)
	}
	reqs := fakePush.waitForPath(t, "/fcm/send/alice-imap", 1)
	if len(reqs) != 1 {
		t.Fatalf("expected exactly 1 push after first live arrival (none for initial sync), got %d", len(reqs))
	}
	verifyVAPIDHeaderForTest(t, reqs[0].Authorization, vapidPub, "https://fcm.googleapis.com")
	p1 := decodeMailPushPayload(t, alicePriv, aliceAuth, reqs[0], "Ada Lovelace", "Confidential Q4 Numbers", "Private body")

	// Service worker fetches notification details with Alice's session; Bob gets 404.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+p1.Reference+"?type=mail", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	detail1 := decodeIsolation[httpapi.PushNotificationDetail](t, body)
	if detail1.Type != webpush.EventTypeMail ||
		detail1.Reference != p1.Reference ||
		detail1.CollapseID != p1.CollapseID ||
		detail1.TargetKind != "mail_thread" ||
		detail1.Title != "Ada Lovelace" ||
		detail1.Body != "Confidential Q4 Numbers" ||
		!strings.HasPrefix(detail1.URL, "/mail?message=") {
		t.Fatalf("unexpected mail push detail: %+v", detail1)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+p1.Reference+"?type=mail", nil, f.bobCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// 3. Ordinary count changes and non-qualifying events must NOT send pushes:
	//    - Marking an existing message read & unread locally
	//    - Marking an existing message read & unread remotely
	//    - Moving an existing archived message to INBOX locally
	//    - Another client copying an existing archived message to INBOX (same Message-ID)
	//    - New mail in Archive (non-Inbox)
	//    - New mail in INBOX already marked \Seen
	//    - New mail in INBOX sent by Alice (primary address) or her alias identity
	//    - New mail in excluded account's INBOX
	inboxMsgs := subjectsInFolder(t, f, f.aliceCookie, folders["INBOX"].ID)
	seededMsg := inboxMsgs["Seeded before sync"]
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{
		"action":      "mark_read",
		"message_ids": []string{seededMsg.ID},
		"folder_id":   folders["INBOX"].ID,
	})
	stream.waitJob(t, "", mail.KindStoreFlags, "succeeded")
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{
		"action":      "mark_unread",
		"message_ids": []string{seededMsg.ID},
		"folder_id":   folders["INBOX"].ID,
	})
	stream.waitJob(t, "", mail.KindStoreFlags, "succeeded")

	if err := aliceFake.SetFlags("INBOX", []imap.UID{initUID}, imap.StoreFlagsAdd, imap.FlagSeen); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	if err := aliceFake.SetFlags("INBOX", []imap.UID{initUID}, imap.StoreFlagsDel, imap.FlagSeen); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	// Move existing archived message into INBOX locally via Outpost.
	archMsgs := subjectsInFolder(t, f, f.aliceCookie, folders["Archive"].ID)
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{
		"action":                "move",
		"message_ids":           []string{archMsgs["Older archived mail"].ID},
		"destination_folder_id": folders["INBOX"].ID,
	})
	stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	// Deliver non-qualifying messages: seen, self-sent primary, self-sent alias, Archive, remote duplicate, excluded account.
	for _, m := range []struct {
		acct *fakemail.Account
		box  string
		msg  fakemail.SeedMessage
	}{
		{aliceFake, "INBOX", fakemail.SeedMessage{From: "Ada <ada@external.example>", Subject: "Already read", Flags: []imap.Flag{imap.FlagSeen}, Headers: map[string]string{"Message-ID": "<imap-seen@external.example>"}}},
		{aliceFake, "INBOX", fakemail.SeedMessage{From: "Alice <alice@example.test>", Subject: "Self primary", Headers: map[string]string{"Message-ID": "<imap-self-1@example.test>"}}},
		{aliceFake, "INBOX", fakemail.SeedMessage{From: "Alice Alias <alice-alias@example.test>", Subject: "Self alias", Headers: map[string]string{"Message-ID": "<imap-self-2@example.test>"}}},
		{aliceFake, "Archive", fakemail.SeedMessage{From: "Ada <ada@external.example>", Subject: "Archive only", Headers: map[string]string{"Message-ID": "<imap-archive@external.example>"}}},
		{aliceFake, "INBOX", fakemail.SeedMessage{From: "Samira <samira@studio.example>", Subject: "Older archived mail", Headers: map[string]string{"Message-ID": "<imap-arch-old@studio.example>"}}},
		{aliceExcludedFake, "INBOX", fakemail.SeedMessage{From: "Boss <boss@work.example>", Subject: "Excluded work mail", Headers: map[string]string{"Message-ID": "<imap-excl@work.example>"}}},
	} {
		if _, err := m.acct.DeliverMessage(m.box, m.msg); err != nil {
			t.Fatal(err)
		}
	}
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, excludedAcct.ID, "succeeded")

	// 4. Disable mail_desktop_notifications -> new arrival must NOT push.
	setMailDesktopNotificationsHTTP(t, f.ti, f.aliceCookie, false)
	if _, err := aliceFake.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Ada <ada@external.example>",
		Subject: "While pref off",
		Headers: map[string]string{"Message-ID": "<imap-pref-off@external.example>"},
	}); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	// Re-enable mail_desktop_notifications, then Admin turns Web Push off -> new arrival must NOT push.
	setMailDesktopNotificationsHTTP(t, f.ti, f.aliceCookie, true)
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"web_push_enabled": false,
	}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	if _, err := aliceFake.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Ada <ada@external.example>",
		Subject: "While admin switch off",
		Headers: map[string]string{"Message-ID": "<imap-admin-off@external.example>"},
	}); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	// Turn Admin Web Push back on and send a sentinel real arrival: total pushes must be exactly 2 (first + sentinel).
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"web_push_enabled": true,
	}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	if _, err := aliceFake.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Grace Hopper <grace@external.example>",
		Subject: "Sentinel arrival",
		Headers: map[string]string{"Message-ID": "<imap-sentinel@external.example>"},
	}); err != nil {
		t.Fatal(err)
	}
	reqs = fakePush.waitForPath(t, "/fcm/send/alice-imap", 2)
	if len(reqs) != 2 {
		t.Fatalf("expected exactly 2 pushes (initial live + sentinel), got %d", len(reqs))
	}
	p2 := decodeMailPushPayload(t, alicePriv, aliceAuth, reqs[1], "Grace Hopper", "Sentinel arrival")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+p2.Reference+"?type=mail", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	detail2 := decodeIsolation[httpapi.PushNotificationDetail](t, body)
	if detail2.Title != "Grace Hopper" || detail2.Body != "Sentinel arrival" {
		t.Fatalf("sentinel push detail = %+v, want Grace Hopper / Sentinel arrival", detail2)
	}

	// Verify Bob never received any of Alice's pushes.
	if gotBob := fakePush.count(); gotBob != 2 {
		t.Fatalf("total fakePush requests = %d, want 2 (none for Bob or suppressed events)", gotBob)
	}

	// 5. Restart the Instance on the same dataDir: re-sync sends ZERO duplicates,
	//    while genuinely new mail arriving after restart sends ONE push.
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatalf("close instance before restart: %v", err)
	}
	restarted := testutil.NewTestInstance(t,
		testutil.WithDataDir(dataDir),
		testutil.WithProviderNetwork(mergedNet),
	)
	fRestart := isolationFixture{ti: restarted, alice: f.alice, aliceCookie: f.aliceCookie}
	restartStream := openMailSSE(t, fRestart, f.aliceCookie)

	triggerMailSyncAndWaitSSE(t, fRestart, restartStream, f.aliceCookie, acct.ID, "succeeded")

	if _, err := aliceFake.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Linus <linus@external.example>",
		Subject: "Post-restart arrival",
		Headers: map[string]string{"Message-ID": "<imap-post-restart@external.example>"},
	}); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, fRestart, restartStream, f.aliceCookie, acct.ID, "succeeded")

	reqs = fakePush.waitForPath(t, "/fcm/send/alice-imap", 3)
	if len(reqs) != 3 || fakePush.count() != 3 {
		t.Fatalf("expected exactly 3 pushes total after restart + 1 new mail, got path=%d total=%d", len(reqs), fakePush.count())
	}
	p3 := decodeMailPushPayload(t, alicePriv, aliceAuth, reqs[2], "Linus", "Post-restart arrival")
	resp, body = doJSONReq(t, restarted, http.MethodGet, pushNotificationsPath+"/"+p3.Reference+"?type=mail", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	detail3 := decodeIsolation[httpapi.PushNotificationDetail](t, body)
	if detail3.Title != "Linus" || detail3.Body != "Post-restart arrival" {
		t.Fatalf("post-restart push detail = %+v, want Linus / Post-restart arrival", detail3)
	}

	// 6. Burst cap: 5 new messages arriving together in one sync batch queue at
	//    most webpush.MaxMailPushesPerBatch (3) pushes for the 3 newest messages.
	for i := 1; i <= 5; i++ {
		if _, err := aliceFake.DeliverMessage("INBOX", fakemail.SeedMessage{
			From:    fmt.Sprintf("Burst Sender %d <burst%d@external.example>", i, i),
			Subject: fmt.Sprintf("Burst message %d", i),
			Headers: map[string]string{"Message-ID": fmt.Sprintf("<imap-burst-%d@external.example>", i)},
		}); err != nil {
			t.Fatal(err)
		}
	}
	triggerMailSyncAndWaitSSE(t, fRestart, restartStream, f.aliceCookie, acct.ID, "succeeded")
	reqs = fakePush.waitForPath(t, "/fcm/send/alice-imap", 3+webpush.MaxMailPushesPerBatch)
	if len(reqs) != 3+webpush.MaxMailPushesPerBatch || fakePush.count() != 3+webpush.MaxMailPushesPerBatch {
		t.Fatalf("burst push count = path:%d total:%d, want %d", len(reqs), fakePush.count(), 3+webpush.MaxMailPushesPerBatch)
	}
	burstSubjects := make([]string, 0, webpush.MaxMailPushesPerBatch)
	for _, r := range reqs[3:] {
		p := decodeMailPushPayload(t, alicePriv, aliceAuth, r, "Burst message", "Burst Sender")
		resp, body = doJSONReq(t, restarted, http.MethodGet, pushNotificationsPath+"/"+p.Reference+"?type=mail", nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		burstSubjects = append(burstSubjects, decodeIsolation[httpapi.PushNotificationDetail](t, body).Body)
	}
	slices.Sort(burstSubjects)
	wantBurst := []string{"Burst message 3", "Burst message 4", "Burst message 5"}
	if !slices.Equal(burstSubjects, wantBurst) {
		t.Fatalf("burst pushed subjects = %v, want newest 3 %v", burstSubjects, wantBurst)
	}
}

func TestWebPushNewMailPOP3HTTP(t *testing.T) {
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
		From:    "Samira <samira@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: "POP3 initial mail",
		Body:    "Already on server before initial sync.",
		Headers: map[string]string{"Message-ID": "<pop3-http-init@studio.example>"},
	})

	pushHosts := []string{"fcm.googleapis.com"}
	fakePush := newFakePushService(t, pushHosts, nil)
	mergedNet := fakePush.mergeNetwork(fake.ProviderNetwork(true, "pop.example.test"), pushHosts)

	f := newIsolationFixture(t, testutil.WithProviderNetwork(mergedNet))
	setMailDesktopNotificationsHTTP(t, f.ti, f.aliceCookie, true)
	_, alicePriv, aliceAuth := createTestPushSubscriptionHTTP(t, f.ti, f.aliceCookie, "https://fcm.googleapis.com/fcm/send/alice-pop3", "Alice POP3 Chrome")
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

	// 1. Initial sync and repeat keep-retention sync send ZERO pushes.
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	// 2. Local triage (mark read/unread, move to Archive and back) sends ZERO pushes.
	folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	initMsg := subjectsInFolder(t, f, f.aliceCookie, folders["INBOX"].ID)["POP3 initial mail"]
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{
		"action":      "mark_read",
		"message_ids": []string{initMsg.ID},
		"folder_id":   folders["INBOX"].ID,
	})
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{
		"action":      "mark_unread",
		"message_ids": []string{initMsg.ID},
		"folder_id":   folders["INBOX"].ID,
	})
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{
		"action":      "archive",
		"message_ids": []string{initMsg.ID},
		"folder_id":   folders["INBOX"].ID,
	})
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{
		"action":                "move",
		"message_ids":           []string{initMsg.ID},
		"destination_folder_id": folders["INBOX"].ID,
	})

	// 3. Self-sent POP3 message does NOT push (run in its own sync before the
	//    real arrival so any erroneous push would be enqueued before the sentinel).
	box.DeliverPOP3Message(fakemail.SeedMessage{
		From:    "Alice <alice@example.test>",
		To:      []string{"alice@example.test"},
		Subject: "POP3 self sent",
		Body:    "Should not push.",
		Headers: map[string]string{"Message-ID": "<pop3-http-self@example.test>"},
	})
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	// Genuine new external POP3 mail DOES push.
	box.DeliverPOP3Message(fakemail.SeedMessage{
		From:    "Ada Lovelace <ada@external.example>",
		To:      []string{"alice@example.test"},
		Subject: "POP3 fresh arrival",
		Body:    "Genuinely new message over POP3.",
		Headers: map[string]string{"Message-ID": "<pop3-http-new@external.example>"},
	})
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	reqs := fakePush.waitForPath(t, "/fcm/send/alice-pop3", 1)
	if len(reqs) != 1 || fakePush.count() != 1 {
		t.Fatalf("expected exactly 1 POP3 push, got path=%d total=%d", len(reqs), fakePush.count())
	}
	var pushJobCount int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM jobs WHERE kind = ?`, webpush.JobKindDeliverPush).Scan(&pushJobCount); err != nil {
		t.Fatalf("count webpush jobs: %v", err)
	}
	if pushJobCount != 1 {
		t.Fatalf("total webpush.deliver jobs = %d, want 1", pushJobCount)
	}
	payload := decodeMailPushPayload(t, alicePriv, aliceAuth, reqs[0], "Ada Lovelace", "POP3 fresh arrival")
	resp, body := doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+payload.Reference+"?type=mail", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	detail := decodeIsolation[httpapi.PushNotificationDetail](t, body)
	if detail.Type != webpush.EventTypeMail || detail.Title != "Ada Lovelace" || detail.Body != "POP3 fresh arrival" || !strings.HasPrefix(detail.URL, "/mail?message=") {
		t.Fatalf("unexpected POP3 push detail: %+v", detail)
	}
}

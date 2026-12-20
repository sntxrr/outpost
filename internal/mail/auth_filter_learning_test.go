package mail

import (
	"context"
	"crypto/rsa"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func TestAuthFilterStateBoundaries(t *testing.T) {
	t.Parallel()

	nowStr := "2026-12-16T12:00:00Z"

	t.Run("requires 10 agreements across 3 distinct domains and 90 percent dominance", func(t *testing.T) {
		var st authFilterState
		domains := []string{"alpha.example", "beta.example", "gamma.example"}

		// 9 agreements across 3 domains -> still learning.
		for i := range 9 {
			_, promoted, _ := st.applyObservation(authFilterObservation{
				messageKey:    fmt.Sprintf("m-%d", i),
				topAuthserv:   "inbound.mailchannels.net",
				agreedDomains: []string{domains[i%3]},
			}, nowStr)
			if promoted {
				t.Fatalf("promoted early at observation %d", i+1)
			}
		}
		if st.trustedAuthservID != "" || st.agreementCount != 9 || len(st.agreedDomains) != 3 {
			t.Fatalf("after 9 agreements: %+v", st)
		}

		// Duplicate message key does not advance count.
		changed, promoted, _ := st.applyObservation(authFilterObservation{
			messageKey:    "m-0",
			topAuthserv:   "inbound.mailchannels.net",
			agreedDomains: []string{"delta.example"},
		}, nowStr)
		if changed || promoted || st.agreementCount != 9 {
			t.Fatalf("duplicate messageKey should be ignored: changed=%v promoted=%v count=%d", changed, promoted, st.agreementCount)
		}

		// 10th agreement promotes.
		_, promoted, _ = st.applyObservation(authFilterObservation{
			messageKey:    "m-9",
			topAuthserv:   "inbound.mailchannels.net",
			agreedDomains: []string{"alpha.example"},
		}, nowStr)
		if !promoted || st.trustedAuthservID != "inbound.mailchannels.net" {
			t.Fatalf("expected promotion on 10th agreement: promoted=%v state=%+v", promoted, st)
		}
	})

	t.Run("does not promote with only 2 distinct domains even at 15 agreements", func(t *testing.T) {
		var st authFilterState
		for i := range 15 {
			_, promoted, _ := st.applyObservation(authFilterObservation{
				messageKey:    fmt.Sprintf("two-dom-%d", i),
				topAuthserv:   "inbound.mailchannels.net",
				agreedDomains: []string{fmt.Sprintf("dom%d.example", i%2)},
			}, nowStr)
			if promoted {
				t.Fatalf("should not promote with only 2 distinct domains (step %d)", i+1)
			}
		}
		if st.trustedAuthservID != "" {
			t.Fatalf("expected empty trustedAuthservID, got %q", st.trustedAuthservID)
		}

		// Adding a 3rd domain immediately promotes.
		_, promoted, _ := st.applyObservation(authFilterObservation{
			messageKey:    "two-dom-third",
			topAuthserv:   "inbound.mailchannels.net",
			agreedDomains: []string{"dom2.example"},
		}, nowStr)
		if !promoted || st.trustedAuthservID != "inbound.mailchannels.net" {
			t.Fatalf("expected promotion once 3rd domain agrees: %+v", st)
		}
	})

	t.Run("headerless mail dilutes dominance below 90 percent", func(t *testing.T) {
		var st authFilterState
		// 2 headerless messages + 10 attacker-signed messages -> 10/12 = 83.3% < 90%.
		for i := range 2 {
			st.applyObservation(authFilterObservation{
				messageKey:  fmt.Sprintf("nohdr-%d", i),
				topAuthserv: "",
			}, nowStr)
		}
		for i := range 10 {
			_, promoted, _ := st.applyObservation(authFilterObservation{
				messageKey:    fmt.Sprintf("atk-%d", i),
				topAuthserv:   "evil.attacker.example",
				agreedDomains: []string{fmt.Sprintf("d%d.example", i%4)},
			}, nowStr)
			if promoted {
				t.Fatalf("headerless dilution failed at step %d: window=%v", i+1, st.recentTopAuthserv)
			}
		}
		if st.trustedAuthservID != "" {
			t.Fatalf("attacker should not promote below 90%% dominance: %+v", st)
		}
	})

	t.Run("one contradiction resets candidate and demotes learned filter", func(t *testing.T) {
		var st authFilterState
		// Build up 8 agreements, then hit 1 contradiction -> resets candidate to 0.
		for i := range 8 {
			st.applyObservation(authFilterObservation{
				messageKey:    fmt.Sprintf("c-%d", i),
				topAuthserv:   "candidate.example",
				agreedDomains: []string{fmt.Sprintf("d%d.example", i%3)},
			}, nowStr)
		}
		st.applyObservation(authFilterObservation{
			messageKey:   "c-bad",
			topAuthserv:  "candidate.example",
			contradicted: true,
		}, nowStr)
		if st.candidateAuthservID != "" || st.agreementCount != 0 || len(st.agreedDomains) != 0 {
			t.Fatalf("contradiction did not reset candidate: %+v", st)
		}

		// Now promote cleanly, then hit 1 contradiction -> immediately demotes.
		var st2 authFilterState
		for i := range 10 {
			st2.applyObservation(authFilterObservation{
				messageKey:    fmt.Sprintf("p-%d", i),
				topAuthserv:   "inbound.mailchannels.net",
				agreedDomains: []string{fmt.Sprintf("d%d.example", i%3)},
			}, nowStr)
		}
		if st2.trustedAuthservID != "inbound.mailchannels.net" {
			t.Fatalf("expected promoted state, got %+v", st2)
		}
		_, _, demoted := st2.applyObservation(authFilterObservation{
			messageKey:   "p-bad",
			topAuthserv:  "inbound.mailchannels.net",
			contradicted: true,
		}, nowStr)
		if !demoted || st2.trustedAuthservID != "" {
			t.Fatalf("contradiction did not demote learned filter: demoted=%v state=%+v", demoted, st2)
		}
	})

	t.Run("stray spoofed header does not reset honest candidate", func(t *testing.T) {
		var st authFilterState
		for i := range 6 {
			st.applyObservation(authFilterObservation{
				messageKey:    fmt.Sprintf("h-%d", i),
				topAuthserv:   "inbound.mailchannels.net",
				agreedDomains: []string{fmt.Sprintf("d%d.example", i%3)},
			}, nowStr)
		}
		// One stray spoofed message with valid DKIM from attacker's own domain.
		st.applyObservation(authFilterObservation{
			messageKey:    "spoof-1",
			topAuthserv:   "spoof.example",
			agreedDomains: []string{"spoof.example"},
		}, nowStr)
		if st.candidateAuthservID != "inbound.mailchannels.net" || st.agreementCount != 6 {
			t.Fatalf("stray non-plurality header wiped honest candidate: %+v", st)
		}
	})

	t.Run("provider switch demotes old filter and learns new filter", func(t *testing.T) {
		var st authFilterState
		for i := range 20 {
			st.applyObservation(authFilterObservation{
				messageKey:    fmt.Sprintf("old-%d", i),
				topAuthserv:   "inbound.mailchannels.net",
				agreedDomains: []string{fmt.Sprintf("d%d.example", i%3)},
			}, nowStr)
		}
		if st.trustedAuthservID != "inbound.mailchannels.net" {
			t.Fatalf("expected MailChannels learned, got %+v", st)
		}

		// Provider switches to spamexperts.example: after 3 messages (17/20 = 85% < 90%), old filter demotes.
		demotedSeen := false
		for i := range 3 {
			_, _, demoted := st.applyObservation(authFilterObservation{
				messageKey:    fmt.Sprintf("new-%d", i),
				topAuthserv:   "mx.spamexperts.example",
				agreedDomains: []string{fmt.Sprintf("d%d.example", i%3)},
			}, nowStr)
			if demoted {
				demotedSeen = true
			}
		}
		if !demotedSeen || st.trustedAuthservID != "" {
			t.Fatalf("expected old filter demoted on provider switch: demoted=%v state=%+v", demotedSeen, st)
		}

		// Once new filter reaches >= 90% of rolling window (18/20) with >= 10 agreements across >= 3 domains, it promotes.
		for i := 3; i < 20; i++ {
			st.applyObservation(authFilterObservation{
				messageKey:    fmt.Sprintf("new-%d", i),
				topAuthserv:   "mx.spamexperts.example",
				agreedDomains: []string{fmt.Sprintf("d%d.example", i%3)},
			}, nowStr)
		}
		if st.trustedAuthservID != "mx.spamexperts.example" {
			t.Fatalf("expected new filter promoted after provider switch, got %+v", st)
		}
	})
}

func TestHybridDKIMAndLearnedFilterEndToEnd(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	now := time.Date(2026, 12, 16, 12, 0, 0, 0, time.UTC)
	dir := t.TempDir()
	clk := clock.NewFake(now)
	store := dbtest.Open(t, db.OpenOptions{DataDir: dir, Clock: clk})
	ring, err := crypto.LoadKeyRing("", "", dir)
	if err != nil {
		t.Fatal(err)
	}
	crypt, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(crypt.Close)

	fake, err := fakemail.Start(fakemail.Options{
		Hostnames:   []string{"imap.dreamhost.com", "imap.otherhost.test"},
		DisableIdle: true,
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	dhBox, err := fake.AddAccount("andrew@birklid.test", "secret")
	if err != nil {
		t.Fatal(err)
	}
	otherBox, err := fake.AddAccount("other@otherhost.test", "secret")
	if err != nil {
		t.Fatal(err)
	}

	// Set up 3 newsletter sender domains with real RSA DKIM keys.
	domains := []string{"resend.example", "mailerlite.example", "squarespace.example"}
	privKeys := make(map[string]*rsa.PrivateKey, len(domains))
	dnsRecords := make(map[string][]string, len(domains))
	for _, dom := range domains {
		priv, txt := generateTestDKIMKey(t)
		privKeys[dom] = priv
		dnsRecords["s1._domainkey."+dom] = []string{txt}
	}
	dns := &fixtureDKIMDNS{records: dnsRecords}

	cfg := &config.Config{
		DataDir:                 dir,
		MailDKIMDNSVerification: true,
	}
	mgr, err := jobs.NewManager(jobs.Options{Store: store, Clock: clk})
	if err != nil {
		t.Fatal(err)
	}
	svc, err := NewService(Options{
		Config:          func() *config.Config { return cfg },
		Store:           store,
		Crypto:          crypt,
		Clock:           clk,
		Jobs:            mgr,
		Sync:            wsync.NewService(store, clk),
		ProviderNetwork: fake.ProviderNetwork(true, "imap.dreamhost.com", "imap.otherhost.test"),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = svc.Close() })
	svc.SetDKIMResolver(dns)

	userID := id.MustNew(id.PrefixUser)
	ws := "wks_" + strings.TrimPrefix(userID, "usr_")
	nowStr := db.FormatTime(now)
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "andrew@birklid.test", Username: "andrew", DisplayName: "Andrew",
			Status: "active", CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{ID: ws, UserID: userID, CreatedAt: nowStr}); err != nil {
			return err
		}
		return crypt.EnsureUserDEKTx(ctx, q, userID)
	}); err != nil {
		t.Fatal(err)
	}

	// Create DreamHost generic account (static matcher trusts dreamhost.com only, NOT mailchannels.net).
	dhAcct, err := svc.CreateAccount(ctx, ws, userID, CreateAccountParams{
		Name:         "DreamHost",
		Email:        "andrew@birklid.test",
		Provider:     ProviderGeneric,
		IMAPHost:     "imap.dreamhost.com",
		IMAPPort:     993,
		IMAPSecurity: SecurityTLS,
		IMAPUsername: "andrew@birklid.test",
		IMAPPassword: "secret",
		SMTPHost:     "imap.dreamhost.com",
		SMTPPort:     587,
		SMTPSecurity: SecurityStartTLS,
		SMTPUsername: "andrew@birklid.test",
		SMTPPassword: "secret",
	})
	if err != nil {
		t.Fatalf("CreateAccount dreamhost: %v", err)
	}

	// Create second generic account to prove per-account isolation.
	otherAcct, err := svc.CreateAccount(ctx, ws, userID, CreateAccountParams{
		Name:         "OtherHost",
		Email:        "other@otherhost.test",
		Provider:     ProviderGeneric,
		IMAPHost:     "imap.otherhost.test",
		IMAPPort:     993,
		IMAPSecurity: SecurityTLS,
		IMAPUsername: "other@otherhost.test",
		IMAPPassword: "secret",
	})
	if err != nil {
		t.Fatalf("CreateAccount other: %v", err)
	}

	syncIMAP := func(accountID string) {
		t.Helper()
		row, err := store.Queries().GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{WorkspaceID: ws, ID: accountID})
		if err != nil {
			t.Fatal(err)
		}
		creds, err := svc.AccountCredentials(ctx, ws, userID, accountID)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := svc.runSyncAccountIMAP(ctx, row, creds); err != nil {
			t.Fatalf("runSyncAccountIMAP(%s): %v", accountID, err)
		}
	}

	// Deliver 10 real DKIM-signed MailChannels-filtered newsletters across 3 domains to DreamHost.
	for i := range 10 {
		dom := domains[i%len(domains)]
		inner := strings.Join([]string{
			fmt.Sprintf("From: Newsletter %d <news@%s>", i, dom),
			"To: andrew@birklid.test",
			fmt.Sprintf("Subject: Issue %d", i),
			fmt.Sprintf("Date: %s", now.Add(-time.Duration(10-i)*time.Minute).Format(time.RFC1123Z)),
			fmt.Sprintf("Message-ID: <issue-%d@%s>", i, dom),
			fmt.Sprintf("List-Id: <digest.%s>", dom),
			fmt.Sprintf("List-Unsubscribe: <https://%s/unsub/%d>", dom, i),
			"List-Unsubscribe-Post: List-Unsubscribe=One-Click",
			"",
			fmt.Sprintf("Newsletter body #%d", i),
			"",
		}, "\r\n")
		signed := signTestMessage(t, privKeys[dom], dom, "s1", []string{
			"From", "Subject", "List-Unsubscribe", "List-Unsubscribe-Post",
		}, time.Time{}, inner)
		// Prepend MailChannels' Authentication-Results header on top of the DKIM-signed message.
		withMC := append(
			[]byte(fmt.Sprintf("Authentication-Results: inbound.mailchannels.net;\r\n\tdkim=pass header.d=%s header.s=s1;\r\n\tdmarc=pass header.from=%s\r\n", dom, dom)),
			signed...,
		)
		if _, err := dhBox.Deliver("INBOX", withMC, fakemail.WithInternalDate(now.Add(-time.Duration(10-i)*time.Minute))); err != nil {
			t.Fatalf("Deliver %d: %v", i, err)
		}
	}

	// Sync DreamHost account -> Part A verifies messages immediately AND teaches Part B inbound.mailchannels.net.
	syncIMAP(dhAcct.ID)

	loadedDH, err := svc.GetAccount(ctx, ws, dhAcct.ID)
	if err != nil {
		t.Fatalf("GetAccount dreamhost: %v", err)
	}
	if loadedDH.AuthFilter == nil || loadedDH.AuthFilter.Status != AuthFilterStatusLearned || loadedDH.AuthFilter.LearnedHostname != "inbound.mailchannels.net" {
		t.Fatalf("expected learned inbound.mailchannels.net, got %+v", loadedDH.AuthFilter)
	}

	// Verify synced newsletter messages are verified and expose one_click_post unsubscribe.
	listPage, err := svc.ListMessages(ctx, ws, ListMessagesParams{AccountID: dhAcct.ID, Limit: 20})
	if err != nil {
		t.Fatalf("ListMessages: %v", err)
	}
	if len(listPage.Items) != 10 {
		t.Fatalf("expected 10 synced messages, got %d", len(listPage.Items))
	}
	// All 10 messages in the learning batch (not only the 10th that crossed the
	// promotion threshold) must have auth_dmarc_pass=1 persisted in SQLite.
	var batchDMARCCount int
	if err := store.Reader().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM mail_messages WHERE workspace_id = ? AND mail_account_id = ? AND auth_dmarc_pass = 1`,
		ws, dhAcct.ID).Scan(&batchDMARCCount); err != nil {
		t.Fatal(err)
	}
	if batchDMARCCount != 10 {
		t.Fatalf("learning batch auth_dmarc_pass=1 count = %d, want 10 (earlier batch messages must be re-evaluated on mid-batch promotion)", batchDMARCCount)
	}
	detail0, err := svc.GetMessage(ctx, ws, listPage.Items[0].ID)
	if err != nil {
		t.Fatalf("GetMessage: %v", err)
	}
	if detail0.Unsubscribe.Mode != UnsubscribeModeOneClickPost {
		t.Fatalf("synced newsletter Unsubscribe.Mode = %q, want %q", detail0.Unsubscribe.Mode, UnsubscribeModeOneClickPost)
	}

	// Simulate an OLD rotated-key newsletter already stored in SQLite with auth_sender_verified=0
	// and list_key already populated (pre-fix VPS state), whose DKIM selector returns NXDOMAIN.
	oldRotatedRaw := []byte(strings.Join([]string{
		"Authentication-Results: inbound.mailchannels.net; dkim=pass header.d=oldnews.example header.s=rotated2025; dmarc=pass header.from=oldnews.example",
		"DKIM-Signature: v=1; a=rsa-sha256; d=oldnews.example; s=rotated2025; h=from:subject:list-unsubscribe:list-unsubscribe-post; b=OldSigBase64==",
		"From: Old News <digest@oldnews.example>",
		"To: andrew@birklid.test",
		"Subject: January Newsletter",
		"List-Id: <jan.oldnews.example>",
		"List-Unsubscribe: <https://oldnews.example/unsub/jan>",
		"List-Unsubscribe-Post: List-Unsubscribe=One-Click",
		"",
		"Archived January issue.",
	}, "\r\n"))
	bs, err := svc.BlobStore()
	if err != nil {
		t.Fatal(err)
	}
	oldBlob, err := bs.Put(ws, oldRotatedRaw)
	if err != nil {
		t.Fatal(err)
	}
	oldMsgID := id.MustNew(id.PrefixMessage)
	oldThreadID := id.MustNew(id.PrefixThread)
	var inboxFolderID string
	if err := store.Reader().QueryRowContext(ctx,
		`SELECT id FROM mail_folders WHERE workspace_id = ? AND mail_account_id = ? AND role = 'inbox'`,
		ws, dhAcct.ID).Scan(&inboxFolderID); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Writer().ExecContext(ctx,
		`INSERT INTO mail_messages (
			id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
			subject, from_name, from_address, from_json, received_at, sort_at,
			raw_blob_sha256, body_fetched, auth_dmarc_pass, auth_sender_verified,
			list_id, list_unsubscribe, list_unsubscribe_post, list_unsubscribe_dkim_ok,
			list_key, auto_submitted_kind, created_at, updated_at
		) VALUES (?, ?, ?, ?, 1, 999, ?, 'January Newsletter', 'Old News', 'digest@oldnews.example', '[{"name":"Old News","address":"digest@oldnews.example"}]', ?, ?, ?, 1, 0, 0, '<jan.oldnews.example>', '<https://oldnews.example/unsub/jan>', 'List-Unsubscribe=One-Click', 0, 'list_id:jan.oldnews.example', 'none', ?, ?)`,
		oldMsgID, ws, dhAcct.ID, inboxFolderID, oldThreadID, nowStr, nowStr, oldBlob.SHA256, nowStr, nowStr); err != nil {
		t.Fatal(err)
	}

	// Turn DNS lookups OFF — the learned filter must STILL verify the old rotated-key newsletter on open!
	cfg.MailDKIMDNSVerification = false
	lookupsBeforeOld := dns.lookups.Load()
	oldDetail, err := svc.GetMessage(ctx, ws, oldMsgID)
	if err != nil {
		t.Fatalf("GetMessage(old rotated): %v", err)
	}
	if oldDetail.Unsubscribe.Mode != UnsubscribeModeOneClickPost {
		t.Fatalf("old rotated-key newsletter Unsubscribe.Mode = %q, want %q", oldDetail.Unsubscribe.Mode, UnsubscribeModeOneClickPost)
	}
	if dns.lookups.Load() != lookupsBeforeOld {
		t.Fatalf("expected zero DNS lookups when DNS is off and filter is learned")
	}
	// Verify DB row persisted auth_sender_verified=1 and auth_dmarc_pass=1.
	var dbVerified, dbDMARC, dbUnsubDKIM int
	if err := store.Reader().QueryRowContext(ctx,
		`SELECT auth_sender_verified, auth_dmarc_pass, list_unsubscribe_dkim_ok FROM mail_messages WHERE id = ?`,
		oldMsgID).Scan(&dbVerified, &dbDMARC, &dbUnsubDKIM); err != nil {
		t.Fatal(err)
	}
	if dbVerified != 1 || dbDMARC != 1 || dbUnsubDKIM != 1 {
		t.Fatalf("persisted old message auth = (verified=%d, dmarc=%d, unsub_dkim=%d), want (1, 1, 1)", dbVerified, dbDMARC, dbUnsubDKIM)
	}

	// Per-account isolation: Account 2 (OtherHost) must NOT trust inbound.mailchannels.net.
	forgedRaw := []byte(strings.Join([]string{
		"Authentication-Results: inbound.mailchannels.net; dmarc=pass header.from=bank.example",
		"From: Bank <alerts@bank.example>",
		"To: other@otherhost.test",
		"Subject: Forged alert",
		"List-Unsubscribe: <https://bank.example/unsub>",
		"",
		"Spoofed header on another account.",
	}, "\r\n"))
	if _, err := otherBox.Deliver("INBOX", forgedRaw, fakemail.WithInternalDate(now)); err != nil {
		t.Fatal(err)
	}
	syncIMAP(otherAcct.ID)
	otherMsgs, err := svc.ListMessages(ctx, ws, ListMessagesParams{AccountID: otherAcct.ID, Limit: 10})
	if err != nil || len(otherMsgs.Items) != 1 {
		t.Fatalf("ListMessages other: len=%d err=%v", len(otherMsgs.Items), err)
	}
	otherDetail, err := svc.GetMessage(ctx, ws, otherMsgs.Items[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	if otherDetail.Unsubscribe.Mode != UnsubscribeModeNone {
		t.Fatalf("account 2 should not inherit account 1's learned filter: mode=%q", otherDetail.Unsubscribe.Mode)
	}

	// Reset endpoint clears the learned filter on DreamHost account.
	resetRes, err := svc.ResetAccountAuthFilter(ctx, ws, userID, dhAcct.ID)
	if err != nil {
		t.Fatalf("ResetAccountAuthFilter: %v", err)
	}
	if resetRes.AuthFilter == nil || resetRes.AuthFilter.Status != AuthFilterStatusNone || resetRes.AuthFilter.LearnedHostname != "" {
		t.Fatalf("after reset AuthFilter = %+v, want status=none", resetRes.AuthFilter)
	}

	// Verify local-cache bootstrap re-learns inbound.mailchannels.net from the cached blobs with zero IMAP fetches.
	cfg.MailDKIMDNSVerification = true
	syncRow, err := store.Queries().GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{
		WorkspaceID: ws,
		ID:          dhAcct.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	svc.bootstrapAccountAuthFilterFromCache(ctx, ws, syncRow)
	relearnedDH, err := svc.GetAccount(ctx, ws, dhAcct.ID)
	if err != nil {
		t.Fatal(err)
	}
	if relearnedDH.AuthFilter == nil || relearnedDH.AuthFilter.Status != AuthFilterStatusLearned || relearnedDH.AuthFilter.LearnedHostname != "inbound.mailchannels.net" {
		t.Fatalf("expected bootstrap to re-learn inbound.mailchannels.net from cached blobs, got %+v", relearnedDH.AuthFilter)
	}
}

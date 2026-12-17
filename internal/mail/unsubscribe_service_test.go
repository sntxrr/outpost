package mail

import (
	"context"
	"crypto/x509"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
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
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func TestUnsubscribeIngestBackfillAndHydration(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	fake, err := fakemail.Start(fakemail.Options{
		Hostnames:   []string{"imap.example.test", "pop.example.test"},
		DisableIdle: true,
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	imapBox, err := fake.AddAccount("alice@example.test", "secret")
	if err != nil {
		t.Fatalf("AddAccount imap: %v", err)
	}
	popBox, err := fake.AddAccount("alice-pop@example.test", "secret")
	if err != nil {
		t.Fatalf("AddAccount pop: %v", err)
	}

	trustedOneClickHeaders := map[string]string{
		"Authentication-Results": "mx.example.test; dkim=pass header.d=brand.test header.s=s1 header.b=SigOneCl; dmarc=pass header.from=brand.test",
		"DKIM-Signature":         "v=1; a=rsa-sha256; d=brand.test; s=s1; h=from:subject:list-unsubscribe:list-unsubscribe-post; b=SigOneClickBase64==",
		"List-Id":                "Brand Digest <digest.brand.test>",
		"List-Unsubscribe":       "<https://brand.test/unsub/1>, <mailto:unsub+tok1@brand.test>",
		"List-Unsubscribe-Post":  "List-Unsubscribe=One-Click",
		"Precedence":             "bulk",
	}

	// 1. Inside 90d local-copy window -> IMAP full fetch.
	if _, err := imapBox.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Brand <news@brand.test>",
		To:      []string{"alice@example.test"},
		Subject: "IMAP full fetch list",
		Body:    "Recent issue",
		Date:    now.AddDate(0, 0, -5),
		Headers: trustedOneClickHeaders,
	}); err != nil {
		t.Fatalf("deliver recent: %v", err)
	}

	// 2. Outside 90d local-copy window -> IMAP Phase A headers-only, later hydrated.
	if _, err := imapBox.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Brand <news@brand.test>",
		To:      []string{"alice@example.test"},
		Subject: "IMAP headers only list",
		Body:    "Archive issue",
		Date:    now.AddDate(0, 0, -180),
		Headers: map[string]string{
			"Authentication-Results": "mx.example.test; dkim=pass header.d=brand.test header.s=s1 header.b=SigOld12; dmarc=pass header.from=brand.test",
			"DKIM-Signature":         "v=1; a=rsa-sha256; d=brand.test; s=s1; h=from:subject:list-unsubscribe:list-unsubscribe-post; b=SigOld12Base64==",
			"List-Id":                "<archive.brand.test>",
			"List-Unsubscribe":       "<https://brand.test/unsub/old>",
			"List-Unsubscribe-Post":  "list-unsubscribe=one-click",
			"Auto-Submitted":         "auto-generated",
		},
	}); err != nil {
		t.Fatalf("deliver old: %v", err)
	}

	// 3. POP3 ingest with auto-replied and mailto-only list headers.
	popBox.DeliverPOP3Message(fakemail.SeedMessage{
		From:    "Mailer <bot@shop.test>",
		To:      []string{"alice-pop@example.test"},
		Subject: "POP3 list message",
		Body:    "Hello from POP3",
		Date:    now.Add(-2 * time.Hour),
		Headers: map[string]string{
			"Authentication-Results": "mx.example.test; dkim=pass header.d=shop.test header.s=p1 header.b=PopSig12; dmarc=pass header.from=shop.test",
			"DKIM-Signature":         "v=1; a=rsa-sha256; d=shop.test; s=p1; h=from:subject:list-unsubscribe:list-unsubscribe-post; b=PopSig12Base64==",
			"List-Unsubscribe":       "<mailto:leave+camp42@esp.test?subject=Bye>",
			"Auto-Submitted":         "auto-replied",
		},
	})

	dir := t.TempDir()
	clk := clock.NewFake(now)
	store := dbtest.Open(t, db.OpenOptions{DataDir: dir, Clock: clk})
	ring, err := crypto.LoadKeyRing("", "", dir)
	if err != nil {
		t.Fatalf("LoadKeyRing: %v", err)
	}
	crypt, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(crypt.Close)

	userID := id.MustNew(id.PrefixUser)
	ws := "wks_" + strings.TrimPrefix(userID, "usr_")
	nowStr := db.FormatTime(now)
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "alice@example.test", Username: "alice", DisplayName: "Alice",
			Status: "active", CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{ID: ws, UserID: userID, CreatedAt: nowStr}); err != nil {
			return err
		}
		return crypt.EnsureUserDEKTx(ctx, q, userID)
	}); err != nil {
		t.Fatalf("seed user: %v", err)
	}

	cfg := &config.Config{DataDir: dir}
	svc, err := NewService(Options{
		Config:          func() *config.Config { return cfg },
		Store:           store,
		Crypto:          crypt,
		Clock:           clk,
		Sync:            wsync.NewService(store, clk),
		ProviderNetwork: fake.ProviderNetwork(true, "imap.example.test", "pop.example.test"),
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })

	imapAcctRes, err := svc.CreateAccount(t.Context(), ws, userID, CreateAccountParams{
		Name: "IMAP", Email: "alice@example.test", Provider: ProviderGeneric,
		IMAPHost: "imap.example.test", IMAPPort: 993, IMAPSecurity: SecurityTLS,
		IMAPUsername: "alice@example.test", IMAPPassword: "secret",
	})
	if err != nil {
		t.Fatalf("CreateAccount imap: %v", err)
	}
	popAcctRes, err := svc.CreateAccount(t.Context(), ws, userID, CreateAccountParams{
		Name: "POP3", Email: "alice-pop@example.test", Provider: ProviderPOP3,
		IMAPHost: "pop.example.test", IMAPPort: 995, IMAPSecurity: SecurityTLS,
		IMAPUsername: "alice-pop@example.test", IMAPPassword: "secret",
	})
	if err != nil {
		t.Fatalf("CreateAccount pop: %v", err)
	}

	imapAcct, err := store.Queries().GetMailAccountForSync(t.Context(), sqlcgen.GetMailAccountForSyncParams{WorkspaceID: ws, ID: imapAcctRes.ID})
	if err != nil {
		t.Fatal(err)
	}
	imapCreds, err := svc.AccountCredentials(t.Context(), ws, userID, imapAcctRes.ID)
	if err != nil {
		t.Fatal(err)
	}
	if imapRes, err := svc.runSyncAccountIMAP(t.Context(), imapAcct, imapCreds); err != nil {
		t.Fatalf("runSyncAccountIMAP: %v", err)
	} else {
		t.Logf("imapRes = %+v", imapRes)
	}

	popAcct, err := store.Queries().GetMailAccountForSync(t.Context(), sqlcgen.GetMailAccountForSyncParams{WorkspaceID: ws, ID: popAcctRes.ID})
	if err != nil {
		t.Fatal(err)
	}
	popCreds, err := svc.AccountCredentials(t.Context(), ws, userID, popAcctRes.ID)
	if err != nil {
		t.Fatal(err)
	}
	if popRes, err := svc.runSyncAccountPOP3(t.Context(), popAcct, popCreds); err != nil {
		t.Fatalf("runSyncAccountPOP3: %v", err)
	} else {
		t.Logf("popRes = %+v", popRes)
	}

	bySubject := map[string]sqlcgen.MailMessage{}
	allRows, err := store.Queries().ListMailMessages(t.Context(), sqlcgen.ListMailMessagesParams{
		WorkspaceID:  ws,
		AccountID:    "",
		FolderID:     "",
		ViewFilter:   "",
		CursorSortAt: "",
		CursorID:     "",
		PageSize:     50,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range allRows {
		bySubject[r.Subject] = r
	}
	if len(allRows) != 3 {
		t.Fatalf("expected 3 synced messages, got %d: %+v", len(allRows), bySubject)
	}

	// Verify IMAP full fetch.
	full := bySubject["IMAP full fetch list"]
	if full.BodyFetched != 1 || full.ListUnsubscribePost != ListUnsubscribePostOneClick || full.ListUnsubscribeDkimOk != 1 ||
		full.ListKey != "list_id:digest.brand.test" || full.AutoSubmittedKind != AutoSubmittedBulk {
		t.Fatalf("IMAP full fetch row = %+v", full)
	}

	// Verify IMAP Phase A headers-only.
	hdrOnly := bySubject["IMAP headers only list"]
	if hdrOnly.BodyFetched != 0 || hdrOnly.ListUnsubscribePost != ListUnsubscribePostOneClick || hdrOnly.ListUnsubscribeDkimOk != 1 ||
		hdrOnly.ListKey != "list_id:archive.brand.test" || hdrOnly.AutoSubmittedKind != AutoSubmittedGenerated {
		t.Fatalf("IMAP Phase A row = %+v", hdrOnly)
	}

	// Verify POP3 ingest.
	popMsg := bySubject["POP3 list message"]
	if popMsg.BodyFetched != 1 || popMsg.ListKey != "sender_unsub:shop.test|leave@esp.test" || popMsg.AutoSubmittedKind != AutoSubmittedReplied {
		t.Fatalf("POP3 row = %+v", popMsg)
	}

	// Verify lazy 64 KiB header-prefix backfill on a pre-upgrade cached row
	// that ALREADY had list_unsubscribe != '' from migration 00099.
	if _, err := store.Writer().ExecContext(t.Context(),
		`UPDATE mail_messages
		 SET list_unsubscribe_post = '', list_unsubscribe_dkim_ok = 0, list_key = '',
		     auto_submitted_kind = 'none', auth_sender_verified = 0
		 WHERE workspace_id = ? AND id = ?`,
		ws, full.ID); err != nil {
		t.Fatalf("simulate pre-upgrade cached row: %v", err)
	}
	detail, err := svc.GetMessage(t.Context(), ws, full.ID)
	if err != nil {
		t.Fatalf("GetMessage(pre-upgrade): %v", err)
	}
	if detail.Unsubscribe.Mode != UnsubscribeModeOneClickPost || detail.Unsubscribe.ListKey != "list_id:digest.brand.test" ||
		detail.Unsubscribe.DisplayLabel != "Brand Digest" || detail.Unsubscribe.Target != "brand.test" || detail.Unsubscribe.ExternalURL != "" {
		t.Fatalf("lazy backfill detail.Unsubscribe = %+v", detail.Unsubscribe)
	}
	reloadedFull, err := store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{WorkspaceID: ws, ID: full.ID})
	if err != nil {
		t.Fatal(err)
	}
	if reloadedFull.ListUnsubscribePost != ListUnsubscribePostOneClick || reloadedFull.ListUnsubscribeDkimOk != 1 ||
		reloadedFull.ListKey != "list_id:digest.brand.test" || reloadedFull.AutoSubmittedKind != AutoSubmittedBulk || reloadedFull.AuthSenderVerified != 1 {
		t.Fatalf("lazy backfill did not persist columns: %+v", reloadedFull)
	}

	// Verify on-demand hydration (EnsureMessageBody -> SetMailMessageBody) populates
	// auth_* and list columns on a pre-upgrade unhydrated row.
	if _, err := store.Writer().ExecContext(t.Context(),
		`UPDATE mail_messages
		 SET list_id = '', list_unsubscribe = '', list_unsubscribe_post = '',
		     list_unsubscribe_dkim_ok = 0, list_key = '', auto_submitted_kind = 'none',
		     auth_dmarc_pass = 0, auth_sender_verified = 0
		 WHERE workspace_id = ? AND id = ?`,
		ws, hdrOnly.ID); err != nil {
		t.Fatalf("simulate pre-upgrade unhydrated row: %v", err)
	}
	hydrated, err := svc.EnsureMessageBody(t.Context(), ws, hdrOnly.ID)
	if err != nil {
		t.Fatalf("EnsureMessageBody: %v", err)
	}
	if hydrated.BodyFetched != 1 || hydrated.AuthSenderVerified != 1 || hydrated.ListUnsubscribeDkimOk != 1 ||
		hydrated.ListUnsubscribePost != ListUnsubscribePostOneClick || hydrated.ListKey != "list_id:archive.brand.test" ||
		hydrated.AutoSubmittedKind != AutoSubmittedGenerated {
		t.Fatalf("hydrated row = %+v", hydrated)
	}
}

func TestUnsubscribeDetailRankingGatingAndLifecycle(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)

	var (
		postHits   atomic.Int64
		postStatus atomic.Int32
	)
	postStatus.Store(http.StatusOK)

	httpsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		postHits.Add(1)
		body, _ := io.ReadAll(r.Body)
		if r.Method != http.MethodPost || string(body) != ListUnsubscribePostOneClick ||
			r.Header.Get("Content-Type") != "application/x-www-form-urlencoded" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		code := int(postStatus.Load())
		if code >= 300 && code < 400 {
			w.Header().Set("Location", "https://example.com/other")
		}
		w.WriteHeader(code)
	}))
	t.Cleanup(httpsSrv.Close)

	fakeMail, err := fakemail.Start(fakemail.Options{
		Hostnames:   []string{"imap.example.test", "smtp.example.test"},
		DisableIdle: true,
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fakeMail.Close() })
	if _, err := fakeMail.AddAccount("alice@example.test", "secret"); err != nil {
		t.Fatal(err)
	}

	httpsPool := x509.NewCertPool()
	httpsPool.AddCert(httpsSrv.Certificate())
	httpsAddr := httpsSrv.Listener.Addr().String()
	mailNet := fakeMail.ProviderNetwork(true, "imap.example.test", "smtp.example.test")

	// Combine mailNet + httpsSrv TLS roots & dial routing for example.com.
	combinedPool := x509.NewCertPool()
	combinedPool.AddCert(httpsSrv.Certificate())
	combinedPool.AddCert(fakeMail.Certificate())
	combinedNet := outbound.Network{
		RootCAs: combinedPool,
		LookupIP: func(ctx context.Context, network, host string) ([]netip.Addr, error) {
			if strings.TrimSuffix(strings.ToLower(host), ".") == "example.com" {
				return []netip.Addr{netip.MustParseAddr("93.184.216.35")}, nil
			}
			return mailNet.LookupIP(ctx, network, host)
		},
		Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
			h, _, _ := net.SplitHostPort(address)
			if h == "93.184.216.35" {
				var d net.Dialer
				return d.DialContext(ctx, network, httpsAddr)
			}
			return mailNet.Dial(ctx, network, address)
		},
	}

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

	mgr, err := jobs.NewManager(jobs.Options{Store: store, Clock: clk})
	if err != nil {
		t.Fatal(err)
	}
	jobUpdates := make(chan jobs.Job, 64)
	mgr.SetOnJobUpdated(func(j jobs.Job) {
		select {
		case jobUpdates <- j:
		default:
		}
	})

	syncSvc := wsync.NewService(store, clk)
	cfg := &config.Config{DataDir: dir}
	svc, err := NewService(Options{
		Config:          func() *config.Config { return cfg },
		Store:           store,
		Crypto:          crypt,
		Clock:           clk,
		Jobs:            mgr,
		Sync:            syncSvc,
		ProviderNetwork: combinedNet,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = svc.Close() })
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatal(err)
	}
	if err := mgr.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = mgr.Shutdown(context.Background()) })

	waitJobStatus := func(jobID string, want jobs.Status) jobs.Job {
		t.Helper()
		for {
			j, err := mgr.GetJob(t.Context(), jobID)
			if err == nil && (j.Status == want || j.Status == jobs.StatusFailed || j.Status == jobs.StatusSucceeded || j.Status == jobs.StatusCancelled) {
				if j.Status != want {
					t.Fatalf("job %s reached %q, want %q (err=%v)", jobID, j.Status, want, j.LastError)
				}
				return j
			}
			select {
			case <-t.Context().Done():
				t.Fatalf("timed out waiting for job %s -> %s", jobID, want)
			case <-jobUpdates:
			}
		}
	}

	userID := id.MustNew(id.PrefixUser)
	ws := "wks_" + strings.TrimPrefix(userID, "usr_")
	nowStr := db.FormatTime(now)
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "alice@example.test", Username: "alice", DisplayName: "Alice",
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

	// Create one SMTP-enabled account (with a default signature to prove mailto
	// unsubscribe never appends signatures) and one receive-only account.
	smtpAcct, err := svc.CreateAccount(t.Context(), ws, userID, CreateAccountParams{
		Name: "Personal", Email: "alice@example.test", Provider: ProviderPOP3,
		IMAPHost: "imap.example.test", IMAPPort: 993, IMAPSecurity: SecurityTLS,
		IMAPUsername: "alice@example.test", IMAPPassword: "secret",
		SMTPHost: "smtp.example.test", SMTPPort: 465, SMTPSecurity: SecurityTLS,
		SMTPUsername: "alice@example.test", SMTPPassword: "secret",
	})
	if err != nil {
		t.Fatalf("CreateAccount smtp: %v", err)
	}
	sig, err := svc.CreateSignature(t.Context(), ws, userID, SignatureParams{
		Name:     "Default Sig",
		BodyHTML: "<p>MY_SIGNATURE_MUST_NOT_APPEAR</p>",
	})
	if err != nil {
		t.Fatalf("CreateSignature: %v", err)
	}
	if _, err := store.Writer().ExecContext(t.Context(),
		`UPDATE mail_identities SET new_signature_id = ?, reply_signature_id = ? WHERE workspace_id = ? AND mail_account_id = ?`,
		sig.ID, sig.ID, ws, smtpAcct.ID); err != nil {
		t.Fatal(err)
	}

	recvOnlyAcct, err := svc.CreateAccount(t.Context(), ws, userID, CreateAccountParams{
		Name: "RecvOnly", Email: "recv@example.test", Provider: ProviderPOP3,
		IMAPHost: "imap.example.test", IMAPPort: 993, IMAPSecurity: SecurityTLS,
		IMAPUsername: "recv@example.test", IMAPPassword: "secret",
	})
	if err != nil {
		t.Fatalf("CreateAccount recvOnly: %v", err)
	}

	seedFolder := func(acctID, name, role string) string {
		if existing, err := localFolderByRole(t.Context(), store.Queries(), ws, acctID, role); err == nil {
			return existing.ID
		}
		fID := id.MustNew(id.PrefixMailFolder)
		if _, err := store.Writer().ExecContext(t.Context(),
			`INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, delimiter, role, detected_role, selectable, uidvalidity, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, '/', ?, ?, 1, 1, ?, ?)`,
			fID, ws, acctID, name, name, role, role, nowStr, nowStr); err != nil {
			t.Fatalf("seed folder %s: %v", name, err)
		}
		return fID
	}
	var uidSeq int64 = 100
	seedMsg := func(acctID, folderID, listID, listUnsub, listPost string, dkimOK, verified int64, receivedAt time.Time) string {
		uidSeq++
		mID := id.MustNew(id.PrefixMessage)
		tID := id.MustNew(id.PrefixThread)
		ts := db.FormatTime(receivedAt)
		fromAddr := "news@brand.test"
		lk := DeriveListKey(listID, listUnsub, fromAddr)
		if _, err := store.Writer().ExecContext(t.Context(),
			`INSERT INTO mail_messages (
				id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
				subject, from_name, from_address, from_json, received_at, sort_at,
				body_fetched, auth_sender_verified, list_id, list_unsubscribe,
				list_unsubscribe_post, list_unsubscribe_dkim_ok, list_key, auto_submitted_kind,
				created_at, updated_at
			) VALUES (?, ?, ?, ?, 1, ?, ?, 'Digest', 'Brand', ?, '[{"name":"Brand","address":"news@brand.test"}]', ?, ?, 1, ?, ?, ?, ?, ?, ?, 'none', ?, ?)`,
			mID, ws, acctID, folderID, uidSeq, tID, fromAddr, ts, ts, verified, listID, listUnsub, listPost, dkimOK, lk, nowStr, nowStr); err != nil {
			t.Fatalf("seed message: %v", err)
		}
		return mID
	}

	inboxID := seedFolder(smtpAcct.ID, "MyInbox", RoleInbox)
	spamID := seedFolder(smtpAcct.ID, "Spam", RoleSpam)
	trashID := seedFolder(smtpAcct.ID, "Trash", RoleTrash)
	draftsID := seedFolder(smtpAcct.ID, "Drafts", RoleDrafts)
	sentID := seedFolder(smtpAcct.ID, "Sent", RoleSent)
	recvInboxID := seedFolder(recvOnlyAcct.ID, "RecvInbox", RoleInbox)

	// 1. Folder gate: Spam, Trash, Drafts, Sent always return mode="none".
	for _, excludedFolder := range []string{spamID, trashID, draftsID, sentID} {
		mID := seedMsg(smtpAcct.ID, excludedFolder, "<l.brand.test>", "<https://example.com/ok>", ListUnsubscribePostOneClick, 1, 1, now)
		det, err := svc.GetMessage(t.Context(), ws, mID)
		if err != nil {
			t.Fatal(err)
		}
		if det.Unsubscribe.Mode != UnsubscribeModeNone || det.Unsubscribe.ExternalURL != "" {
			t.Fatalf("excluded folder %s returned %+v, want mode=none", excludedFolder, det.Unsubscribe)
		}
		if _, err := svc.UnsubscribeMessage(t.Context(), ws, userID, mID, ""); !errors.Is(err, ErrUnsubscribeNotAvailable) {
			t.Fatalf("UnsubscribeMessage on excluded folder err = %v, want ErrUnsubscribeNotAvailable", err)
		}
	}

	// 2. Anti-beacon gate: auth_sender_verified=0 returns mode="none".
	unverifiedID := seedMsg(smtpAcct.ID, inboxID, "<l.brand.test>", "<https://example.com/ok>", ListUnsubscribePostOneClick, 1, 0, now)
	if det, err := svc.GetMessage(t.Context(), ws, unverifiedID); err != nil || det.Unsubscribe.Mode != UnsubscribeModeNone {
		t.Fatalf("unverified detail = %+v (err=%v), want mode=none", det.Unsubscribe, err)
	}

	// 3. Ranking: one_click_post > mailto (with SMTP) > external_https (when no SMTP or no mailto).
	oneClickID := seedMsg(smtpAcct.ID, inboxID, "Brand News <oneclick.brand.test>", "<https://example.com/ok>, <mailto:leave+1@brand.test?subject=Leave>", ListUnsubscribePostOneClick, 1, 1, now)
	detOneClick, err := svc.GetMessage(t.Context(), ws, oneClickID)
	if err != nil {
		t.Fatal(err)
	}
	if detOneClick.Unsubscribe.Mode != UnsubscribeModeOneClickPost || detOneClick.Unsubscribe.ExternalURL != "" ||
		!detOneClick.Unsubscribe.CanFallbackMailto || detOneClick.Unsubscribe.FallbackMailtoTarget != "leave+1@brand.test" {
		t.Fatalf("one_click_post detail = %+v", detOneClick.Unsubscribe)
	}

	// Without DKIM coverage, falls back to mailto when SMTP configured, or external_https on receive-only account.
	mailtoRankedID := seedMsg(smtpAcct.ID, inboxID, "<mailto-rank.brand.test>", "<https://example.com/ok>, <mailto:leave+2@brand.test?subject=Stop+sending&body=id+42>", ListUnsubscribePostOneClick, 0, 1, now)
	if det, err := svc.GetMessage(t.Context(), ws, mailtoRankedID); err != nil || det.Unsubscribe.Mode != UnsubscribeModeMailto || det.Unsubscribe.Target != "leave+2@brand.test" || det.Unsubscribe.ExternalURL != "" {
		t.Fatalf("mailto ranked detail = %+v (err=%v)", det.Unsubscribe, err)
	}
	extHTTPSID := seedMsg(recvOnlyAcct.ID, recvInboxID, "<ext.brand.test>", "<https://example.com/ok>, <mailto:leave+2@brand.test>", "", 0, 1, now)
	if det, err := svc.GetMessage(t.Context(), ws, extHTTPSID); err != nil || det.Unsubscribe.Mode != UnsubscribeModeExternalHTTPS || det.Unsubscribe.ExternalURL != "https://example.com/ok" {
		t.Fatalf("external_https detail = %+v (err=%v)", det.Unsubscribe, err)
	}

	// 4. One-click POST Undo before 5s hold fires cancels job and deletes row (zero HTTP hits).
	resPending, err := svc.UnsubscribeMessage(t.Context(), ws, userID, oneClickID, "")
	if err != nil {
		t.Fatalf("UnsubscribeMessage one_click_post: %v", err)
	}
	if !id.IsValid(id.PrefixMailUnsubscribe, resPending.ID) || resPending.Status != UnsubscribeStatusPending || resPending.Method != UnsubscribeMethodOneClickPost {
		t.Fatalf("resPending = %+v", resPending)
	}
	if resPending.HoldUntil != db.FormatTime(now.Add(5*time.Second)) {
		t.Fatalf("HoldUntil = %q, want %q", resPending.HoldUntil, db.FormatTime(now.Add(5*time.Second)))
	}
	var jobMaxAttempts int64
	var queuedJobID string
	if err := store.Reader().QueryRowContext(t.Context(),
		`SELECT id, max_attempts FROM jobs WHERE workspace_id = ? AND kind = ? AND status = 'queued'`,
		ws, KindUnsubscribePost).Scan(&queuedJobID, &jobMaxAttempts); err != nil {
		t.Fatalf("query queued unsubscribe job: %v", err)
	}
	if jobMaxAttempts != 1 {
		t.Fatalf("max_attempts = %d, want 1", jobMaxAttempts)
	}
	if err := svc.UndoMessageUnsubscribe(t.Context(), ws, userID, oneClickID); err != nil {
		t.Fatalf("UndoMessageUnsubscribe: %v", err)
	}
	if postHits.Load() != 0 {
		t.Fatalf("Undo should prevent HTTP POST, got %d hits", postHits.Load())
	}
	var cancelledStatus string
	if err := store.Reader().QueryRowContext(t.Context(), `SELECT status FROM jobs WHERE id = ?`, queuedJobID).Scan(&cancelledStatus); err != nil {
		t.Fatal(err)
	}
	if cancelledStatus != string(jobs.StatusCancelled) {
		t.Fatalf("undone job status = %q, want cancelled", cancelledStatus)
	}

	// 5. One-click POST failure (302 redirect) marks row failed via terminal failure hook,
	// emits item.changed, exposes manual external_url fallback, and NEVER auto-falls back to mailto:.
	postStatus.Store(http.StatusFound)
	resFail, err := svc.UnsubscribeMessage(t.Context(), ws, userID, oneClickID, "")
	if err != nil {
		t.Fatalf("UnsubscribeMessage (for 302 fail): %v", err)
	}
	var failJobID string
	if err := store.Reader().QueryRowContext(t.Context(), `SELECT job_id FROM mail_unsubscribes WHERE id = ?`, resFail.ID).Scan(&failJobID); err != nil {
		t.Fatal(err)
	}
	clk.Advance(6 * time.Second)
	mgr.Wake()
	waitJobStatus(failJobID, jobs.StatusFailed)

	detAfterFail, err := svc.GetMessage(t.Context(), ws, oneClickID)
	if err != nil {
		t.Fatal(err)
	}
	if detAfterFail.Unsubscribe.Status != UnsubscribeStatusFailed || detAfterFail.Unsubscribe.PreviouslyUnsubscribed ||
		detAfterFail.Unsubscribe.ExternalURL != "https://example.com/ok" {
		t.Fatalf("detail after 302 fail = %+v", detAfterFail.Unsubscribe)
	}
	var outboxCount int
	if err := store.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM mail_outbox WHERE workspace_id = ?`, ws).Scan(&outboxCount); err != nil {
		t.Fatal(err)
	}
	if outboxCount != 0 {
		t.Fatalf("failed one_click_post must NOT auto-fall back to mailto: got %d outbox rows", outboxCount)
	}
	// Verify item.changed emitted for mail_unsubscribe.
	var unsubChangeCount int
	if err := store.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM workspace_changes WHERE workspace_id = ? AND pillar = 'mail' AND resource_type = 'mail_unsubscribe' AND resource_id = ?`,
		ws, resFail.ID).Scan(&unsubChangeCount); err != nil {
		t.Fatal(err)
	}
	if unsubChangeCount < 2 { // initial pending upsert + failed hook upsert
		t.Fatalf("expected >=2 mail_unsubscribe workspace_changes, got %d", unsubChangeCount)
	}

	// 6. One-click POST success (200) STILL completes even if the user deletes
	// the message during the 5-second Undo hold, clears target_url on completion,
	// and triggers previously_unsubscribed ONLY on newer messages on the SAME account.
	postStatus.Store(http.StatusOK)
	deletableOneClickID := seedMsg(smtpAcct.ID, inboxID, "Brand News <oneclick.brand.test>", "<https://example.com/ok>", ListUnsubscribePostOneClick, 1, 1, now)
	resOK, err := svc.UnsubscribeMessage(t.Context(), ws, userID, deletableOneClickID, "")
	if err != nil {
		t.Fatalf("UnsubscribeMessage (for 200 ok): %v", err)
	}
	// Delete the source message before the 5-second Undo hold expires.
	if _, err := store.Writer().ExecContext(t.Context(), `DELETE FROM mail_messages WHERE workspace_id = ? AND id = ?`, ws, deletableOneClickID); err != nil {
		t.Fatalf("delete message during Undo hold: %v", err)
	}
	var okJobID string
	if err := store.Reader().QueryRowContext(t.Context(), `SELECT job_id FROM mail_unsubscribes WHERE id = ?`, resOK.ID).Scan(&okJobID); err != nil {
		t.Fatal(err)
	}
	clk.Advance(6 * time.Second)
	mgr.Wake()
	waitJobStatus(okJobID, jobs.StatusSucceeded)

	var remainingTargetURL string
	if err := store.Reader().QueryRowContext(t.Context(), `SELECT target_url FROM mail_unsubscribes WHERE id = ?`, resOK.ID).Scan(&remainingTargetURL); err != nil {
		t.Fatal(err)
	}
	if remainingTargetURL != "" {
		t.Fatalf("target_url should be cleared after completion, got %q", remainingTargetURL)
	}

	// Older message (received_at <= unsubscribed_at) shows status=completed, previously_unsubscribed=false.
	detOlder, err := svc.GetMessage(t.Context(), ws, oneClickID)
	if err != nil {
		t.Fatal(err)
	}
	if detOlder.Unsubscribe.Status != UnsubscribeStatusCompleted || detOlder.Unsubscribe.UnsubscribedAt == "" || detOlder.Unsubscribe.PreviouslyUnsubscribed {
		t.Fatalf("older message after complete = %+v", detOlder.Unsubscribe)
	}
	// Newer message on SAME account (received_at > unsubscribed_at) shows previously_unsubscribed=true.
	newerSameAcct := seedMsg(smtpAcct.ID, inboxID, "Brand News <oneclick.brand.test>", "<https://example.com/ok>", ListUnsubscribePostOneClick, 1, 1, clk.Now().UTC().Add(time.Minute))
	detNewer, err := svc.GetMessage(t.Context(), ws, newerSameAcct)
	if err != nil {
		t.Fatal(err)
	}
	if !detNewer.Unsubscribe.PreviouslyUnsubscribed {
		t.Fatalf("newer message on same account should have previously_unsubscribed=true: %+v", detNewer.Unsubscribe)
	}
	// Newer message on DIFFERENT account must NOT show previously_unsubscribed.
	newerOtherAcct := seedMsg(recvOnlyAcct.ID, recvInboxID, "Brand News <oneclick.brand.test>", "<https://example.com/ok>", ListUnsubscribePostOneClick, 1, 1, clk.Now().UTC().Add(time.Minute))
	detOther, err := svc.GetMessage(t.Context(), ws, newerOtherAcct)
	if err != nil {
		t.Fatal(err)
	}
	if detOther.Unsubscribe.PreviouslyUnsubscribed || detOther.Unsubscribe.Status != "" {
		t.Fatalf("other account should not inherit unsubscribe state: %+v", detOther.Unsubscribe)
	}

	// 7. mailto: fallback enforces max(undo_send_seconds, 5s) hold, plain-text, NO signature,
	// Undo cancels cleanly, and SMTP delivery completes mail_unsubscribes.
	// First set mail_undo_send_seconds = 0 -> must still hold for 5s!
	if _, err := store.Writer().ExecContext(t.Context(),
		`INSERT INTO user_preferences (workspace_id, document, revision, updated_at) VALUES (?, '{"mail_undo_send_seconds":0}', 1, ?)
		 ON CONFLICT(workspace_id) DO UPDATE SET document = excluded.document`,
		ws, nowStr); err != nil {
		t.Fatal(err)
	}
	beforeMailto := clk.Now().UTC()
	resMailto, err := svc.UnsubscribeMessage(t.Context(), ws, userID, mailtoRankedID, "")
	if err != nil {
		t.Fatalf("UnsubscribeMessage mailto (0s pref): %v", err)
	}
	if resMailto.HoldUntil != db.FormatTime(beforeMailto.Add(5*time.Second)) || resMailto.OutboxID == "" {
		t.Fatalf("mailto with 0s pref = %+v, want 5s hold", resMailto)
	}
	// Inspect raw outbox message: must be text/plain, NO HTML, NO signature, preserving '+'.
	obxRow, err := store.Queries().GetMailOutbox(t.Context(), sqlcgen.GetMailOutboxParams{WorkspaceID: ws, ID: resMailto.OutboxID})
	if err != nil {
		t.Fatal(err)
	}
	rawOut := string(obxRow.RawMessage)
	if strings.Contains(rawOut, "text/html") || strings.Contains(rawOut, "MY_SIGNATURE_MUST_NOT_APPEAR") {
		t.Fatalf("mailto outbox must be plain-text with no signature: %s", rawOut)
	}
	if !strings.Contains(rawOut, "leave+2@brand.test") || !strings.Contains(rawOut, "Stop+sending") || !strings.Contains(rawOut, "id+42") {
		t.Fatalf("mailto outbox did not preserve '+' or subject/body: %s", rawOut)
	}
	// Undo cancels outbox + mail_unsubscribes cleanly.
	if err := svc.UndoMessageUnsubscribe(t.Context(), ws, userID, mailtoRankedID); err != nil {
		t.Fatalf("Undo mailto unsubscribe: %v", err)
	}
	if _, err := store.Queries().GetMailOutbox(t.Context(), sqlcgen.GetMailOutboxParams{WorkspaceID: ws, ID: resMailto.OutboxID}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("outbox row should be deleted on Undo, got err=%v", err)
	}

	// Now set mail_undo_send_seconds = 12 -> must hold for 12s, and complete after SMTP delivery.
	if _, err := store.Writer().ExecContext(t.Context(),
		`UPDATE user_preferences SET document = '{"mail_undo_send_seconds":12}' WHERE workspace_id = ?`, ws); err != nil {
		t.Fatal(err)
	}
	beforeMailto12 := clk.Now().UTC()
	resMailto12, err := svc.UnsubscribeMessage(t.Context(), ws, userID, mailtoRankedID, "")
	if err != nil {
		t.Fatalf("UnsubscribeMessage mailto (12s pref): %v", err)
	}
	if resMailto12.HoldUntil != db.FormatTime(beforeMailto12.Add(12*time.Second)) {
		t.Fatalf("mailto with 12s pref HoldUntil = %q, want %q", resMailto12.HoldUntil, db.FormatTime(beforeMailto12.Add(12*time.Second)))
	}
	var sendJobID string
	if err := store.Reader().QueryRowContext(t.Context(),
		`SELECT job_id FROM mail_unsubscribes WHERE id = ?`, resMailto12.ID).Scan(&sendJobID); err != nil {
		t.Fatal(err)
	}
	clk.Advance(13 * time.Second)
	mgr.Wake()
	waitJobStatus(sendJobID, jobs.StatusSucceeded)

	recMailtoDone, err := store.Queries().GetMailUnsubscribe(t.Context(), sqlcgen.GetMailUnsubscribeParams{WorkspaceID: ws, ID: resMailto12.ID})
	if err != nil {
		t.Fatal(err)
	}
	if recMailtoDone.Status != UnsubscribeStatusCompleted || recMailtoDone.UnsubscribedAt == "" {
		t.Fatalf("mailto unsubscribe after SMTP send = %+v, want completed", recMailtoDone)
	}
}

func TestUnsubscribeAccountRemovalCancelsQueuedAndMidFlightJobs(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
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

	mgr, err := jobs.NewManager(jobs.Options{Store: store, Clock: clk})
	if err != nil {
		t.Fatal(err)
	}
	jobUpdates := make(chan jobs.Job, 64)
	mgr.SetOnJobUpdated(func(j jobs.Job) {
		select {
		case jobUpdates <- j:
		default:
		}
	})

	cfg := &config.Config{DataDir: dir}
	svc, err := NewService(Options{
		Config: func() *config.Config { return cfg },
		Store:  store,
		Crypto: crypt,
		Clock:  clk,
		Jobs:   mgr,
		Sync:   wsync.NewService(store, clk),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = svc.Close() })
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatal(err)
	}
	if err := mgr.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = mgr.Shutdown(context.Background()) })

	userID := id.MustNew(id.PrefixUser)
	ws := "wks_" + strings.TrimPrefix(userID, "usr_")
	nowStr := db.FormatTime(now)
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "alice@example.test", Username: "alice", DisplayName: "Alice",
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

	seedAccountAndMsg := func(name, email string) (string, string) {
		acct, err := svc.CreateAccount(t.Context(), ws, userID, CreateAccountParams{
			Name: name, Email: email, Provider: ProviderPOP3,
			IMAPHost: "imap.example.test", IMAPPort: 993, IMAPSecurity: SecurityTLS,
			IMAPUsername: email, IMAPPassword: "secret",
		})
		if err != nil {
			t.Fatal(err)
		}
		fID := id.MustNew(id.PrefixMailFolder)
		mID := id.MustNew(id.PrefixMessage)
		tID := id.MustNew(id.PrefixThread)
		if _, err := store.Writer().ExecContext(t.Context(),
			`INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, delimiter, role, detected_role, selectable, uidvalidity, created_at, updated_at)
			 VALUES (?, ?, ?, 'INBOX2', 'INBOX2', '/', 'inbox', 'inbox', 1, 1, ?, ?)`,
			fID, ws, acct.ID, nowStr, nowStr); err != nil {
			t.Fatal(err)
		}
		if _, err := store.Writer().ExecContext(t.Context(),
			`INSERT INTO mail_messages (
				id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
				subject, from_name, from_address, from_json, received_at, sort_at,
				body_fetched, auth_sender_verified, list_id, list_unsubscribe,
				list_unsubscribe_post, list_unsubscribe_dkim_ok, list_key, auto_submitted_kind,
				created_at, updated_at
			) VALUES (?, ?, ?, ?, 1, 1, ?, 'Digest', 'Brand', 'news@brand.test', '[{"name":"Brand","address":"news@brand.test"}]', ?, ?, 1, 1, '<d.brand.test>', '<https://example.com/ok>', 'List-Unsubscribe=One-Click', 1, 'list_id:d.brand.test', 'none', ?, ?)`,
			mID, ws, acct.ID, fID, tID, nowStr, nowStr, nowStr, nowStr); err != nil {
			t.Fatal(err)
		}
		return acct.ID, mID
	}

	// 1. Account removal cancels a queued mail.unsubscribe_post job before it fires.
	acct1, msg1 := seedAccountAndMsg("QueuedRemoval", "q@example.test")
	res1, err := svc.UnsubscribeMessage(t.Context(), ws, userID, msg1, "")
	if err != nil {
		t.Fatalf("UnsubscribeMessage 1: %v", err)
	}
	var job1ID string
	if err := store.Reader().QueryRowContext(t.Context(), `SELECT job_id FROM mail_unsubscribes WHERE id = ?`, res1.ID).Scan(&job1ID); err != nil {
		t.Fatal(err)
	}
	if err := svc.DeleteAccount(t.Context(), ws, userID, acct1, ""); err != nil {
		t.Fatalf("DeleteAccount 1: %v", err)
	}
	var status1 string
	if err := store.Reader().QueryRowContext(t.Context(), `SELECT status FROM jobs WHERE id = ?`, job1ID).Scan(&status1); err != nil {
		t.Fatal(err)
	}
	if status1 != string(jobs.StatusCancelled) {
		t.Fatalf("queued unsubscribe job after DeleteAccount = %q, want cancelled", status1)
	}
	var unsubCount1 int
	if err := store.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM mail_unsubscribes WHERE id = ?`, res1.ID).Scan(&unsubCount1); err != nil {
		t.Fatal(err)
	}
	if unsubCount1 != 0 {
		t.Fatalf("mail_unsubscribes row should cascade delete on DeleteAccount, got %d", unsubCount1)
	}

	// 2. Account removal during a mid-flight mail.unsubscribe_post ends the job quietly (status=succeeded, never failed).
	acct2, msg2 := seedAccountAndMsg("MidFlightRemoval", "m@example.test")
	entered := make(chan struct{})
	svc.mu.Lock()
	svc.beforeUnsubscribePost = func(ctx context.Context, _, _, _ string) error {
		close(entered)
		<-ctx.Done()
		return ctx.Err()
	}
	svc.mu.Unlock()

	res2, err := svc.UnsubscribeMessage(t.Context(), ws, userID, msg2, "")
	if err != nil {
		t.Fatalf("UnsubscribeMessage 2: %v", err)
	}
	var job2ID string
	if err := store.Reader().QueryRowContext(t.Context(), `SELECT job_id FROM mail_unsubscribes WHERE id = ?`, res2.ID).Scan(&job2ID); err != nil {
		t.Fatal(err)
	}
	clk.Advance(6 * time.Second)
	mgr.Wake()
	select {
	case <-entered:
	case <-t.Context().Done():
		t.Fatal("timed out waiting for mid-flight unsubscribe job to start")
	}

	if err := svc.DeleteAccount(t.Context(), ws, userID, acct2, ""); err != nil {
		t.Fatalf("DeleteAccount 2: %v", err)
	}

	for {
		j, err := mgr.GetJob(t.Context(), job2ID)
		if err == nil && (j.Status == jobs.StatusSucceeded || j.Status == jobs.StatusFailed || j.Status == jobs.StatusCancelled) {
			if j.Status != jobs.StatusSucceeded {
				t.Fatalf("mid-flight unsubscribe job ended with status %q (err=%v), want quiet exit (succeeded)", j.Status, j.LastError)
			}
			break
		}
		select {
		case <-t.Context().Done():
			t.Fatal("timed out waiting for mid-flight unsubscribe job to finish")
		case <-jobUpdates:
		}
	}

	// Ensure payload never carries Workspace content or URLs (only opaque IDs).
	var payloadRaw string
	if err := store.Reader().QueryRowContext(t.Context(), `SELECT payload_json FROM jobs WHERE id = ?`, job2ID).Scan(&payloadRaw); err != nil {
		t.Fatal(err)
	}
	var payloadMap map[string]any
	if err := json.Unmarshal([]byte(payloadRaw), &payloadMap); err != nil {
		t.Fatal(err)
	}
	if len(payloadMap) != 3 || payloadMap["unsubscribe_id"] == "" || payloadMap["account_id"] == "" || payloadMap["message_id"] == "" {
		t.Fatalf("unexpected job payload: %s", payloadRaw)
	}
}

func TestUpdateMessagePreservesUnsubscribeMode(t *testing.T) {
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

	mgr, err := jobs.NewManager(jobs.Options{Store: store, Clock: clk})
	if err != nil {
		t.Fatal(err)
	}
	cfg := &config.Config{DataDir: dir}
	svc, err := NewService(Options{
		Config: func() *config.Config { return cfg },
		Store:  store,
		Crypto: crypt,
		Clock:  clk,
		Sync:   wsync.NewService(store, clk),
		Jobs:   mgr,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })

	userID := id.MustNew(id.PrefixUser)
	ws := "wks_" + strings.TrimPrefix(userID, "usr_")
	nowStr := db.FormatTime(now)
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "alice@example.test", Username: "alice", DisplayName: "Alice",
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

	acct, err := svc.CreateAccount(ctx, ws, userID, CreateAccountParams{
		Name:         "Mail",
		Email:        "alice@example.test",
		Provider:     ProviderGeneric,
		IMAPHost:     "imap.example.test",
		IMAPPort:     993,
		IMAPSecurity: SecurityTLS,
		IMAPUsername: "alice@example.test",
		IMAPPassword: "secret",
		SMTPHost:     "smtp.example.test",
		SMTPPort:     587,
		SMTPSecurity: SecurityStartTLS,
		SMTPUsername: "alice@example.test",
		SMTPPassword: "secret",
	})
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}

	folderID := id.MustNew(id.PrefixMailFolder)
	if _, err := store.Writer().ExecContext(ctx,
		`INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, delimiter, role, detected_role, selectable, uidvalidity, created_at, updated_at)
		 VALUES (?, ?, ?, 'INBOX', 'INBOX', '/', 'inbox', 'inbox', 1, 1, ?, ?)`,
		folderID, ws, acct.ID, nowStr, nowStr); err != nil {
		t.Fatal(err)
	}

	unverifiedID := id.MustNew(id.PrefixMessage)
	verifiedID := id.MustNew(id.PrefixMessage)
	for _, tc := range []struct {
		id       string
		uid      int64
		verified int
	}{
		{id: unverifiedID, uid: 1, verified: 0},
		{id: verifiedID, uid: 2, verified: 1},
	} {
		threadID := id.MustNew(id.PrefixThread)
		if _, err := store.Writer().ExecContext(ctx,
			`INSERT INTO mail_messages (
				id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
				subject, from_name, from_address, from_json, received_at, sort_at,
				body_fetched, is_read, auth_sender_verified, list_id, list_unsubscribe,
				list_unsubscribe_post, list_unsubscribe_dkim_ok, list_key, auto_submitted_kind,
				created_at, updated_at
			) VALUES (?, ?, ?, ?, 1, ?, ?, 'Digest', 'Brand', 'news@brand.test', '[{"name":"Brand","address":"news@brand.test"}]', ?, ?, 1, 0, ?, '<d.brand.test>', '<https://brand.test/unsub>', 'List-Unsubscribe=One-Click', 1, 'list_id:d.brand.test', 'none', ?, ?)`,
			tc.id, ws, acct.ID, folderID, tc.uid, threadID, nowStr, nowStr, tc.verified, nowStr, nowStr); err != nil {
			t.Fatal(err)
		}
	}

	markRead := true
	unverifiedDetail, err := svc.UpdateMessage(ctx, ws, userID, unverifiedID, UpdateMessageParams{IsRead: &markRead})
	if err != nil {
		t.Fatalf("UpdateMessage(unverified): %v", err)
	}
	if unverifiedDetail.Unsubscribe.Mode != UnsubscribeModeNone {
		t.Fatalf("UpdateMessage(unverified).Unsubscribe.Mode = %q, want %q", unverifiedDetail.Unsubscribe.Mode, UnsubscribeModeNone)
	}

	verifiedDetail, err := svc.UpdateMessage(ctx, ws, userID, verifiedID, UpdateMessageParams{IsRead: &markRead})
	if err != nil {
		t.Fatalf("UpdateMessage(verified): %v", err)
	}
	if verifiedDetail.Unsubscribe.Mode != UnsubscribeModeOneClickPost {
		t.Fatalf("UpdateMessage(verified).Unsubscribe.Mode = %q, want %q", verifiedDetail.Unsubscribe.Mode, UnsubscribeModeOneClickPost)
	}
}

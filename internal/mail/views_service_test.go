package mail

import (
	"context"
	"database/sql"
	"errors"
	"net"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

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
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

type viewsTestHarness struct {
	t          *testing.T
	dir        string
	clk        *clock.FakeClock
	store      *db.Store
	svc        *Service
	mgr        *jobs.Manager
	fake       *fakemail.Server
	wsID       string
	userID     string
	jobUpdates chan jobs.Job
}

func newViewsTestHarness(t *testing.T, now time.Time, customNet *outbound.Network) *viewsTestHarness {
	t.Helper()
	fake, err := fakemail.Start(fakemail.Options{
		Hostnames:   []string{"imap.example.test", "pop.example.test", "smtp.example.test"},
		DisableIdle: true,
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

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

	syncSvc := wsync.NewService(store, clk)
	hub := sse.NewHub(sse.HubOptions{Clock: clk, Replayer: syncSvc})
	t.Cleanup(hub.Shutdown)

	mgr, err := jobs.NewManager(jobs.Options{Store: store, Clock: clk})
	if err != nil {
		t.Fatalf("jobs.NewManager: %v", err)
	}
	h := &viewsTestHarness{
		t:          t,
		dir:        dir,
		clk:        clk,
		store:      store,
		mgr:        mgr,
		fake:       fake,
		jobUpdates: make(chan jobs.Job, 256),
	}
	mgr.SetOnJobUpdated(func(j jobs.Job) {
		select {
		case h.jobUpdates <- j:
		default:
		}
	})

	netCfg := fake.ProviderNetwork(true, "imap.example.test", "pop.example.test", "smtp.example.test")
	if customNet != nil {
		netCfg = *customNet
	}
	svc, err := NewService(Options{
		Config:          func() *config.Config { return &config.Config{DataDir: dir} },
		Store:           store,
		Crypto:          crypt,
		Clock:           clk,
		Sync:            syncSvc,
		Jobs:            mgr,
		SSE:             hub,
		ProviderNetwork: netCfg,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatalf("RegisterJobs: %v", err)
	}
	h.svc = svc

	userID := id.MustNew(id.PrefixUser)
	wsID := "wks_" + strings.TrimPrefix(userID, "usr_")
	nowStr := db.FormatTime(now)
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "alice@example.test", Username: "alice", DisplayName: "Alice",
			Status: "active", CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID: wsID, UserID: userID, CreatedAt: nowStr,
		}); err != nil {
			return err
		}
		return crypt.EnsureUserDEKTx(ctx, q, userID)
	}); err != nil {
		t.Fatalf("seed user: %v", err)
	}
	h.userID = userID
	h.wsID = wsID
	return h
}

func (h *viewsTestHarness) syncAccount(t *testing.T, acctID string) {
	t.Helper()
	acct, err := h.store.Queries().GetMailAccountForSync(t.Context(), sqlcgen.GetMailAccountForSyncParams{
		WorkspaceID: h.wsID,
		ID:          acctID,
	})
	if err != nil {
		t.Fatalf("GetMailAccountForSync(%s): %v", acctID, err)
	}
	creds, err := h.svc.AccountCredentials(t.Context(), h.wsID, h.userID, acctID)
	if err != nil {
		t.Fatalf("AccountCredentials(%s): %v", acctID, err)
	}
	if acct.Provider == ProviderPOP3 {
		if _, err := h.svc.runSyncAccountPOP3(t.Context(), acct, creds); err != nil {
			t.Fatalf("runSyncAccountPOP3(%s): %v", acctID, err)
		}
		return
	}
	if _, err := h.svc.runSyncAccountIMAP(t.Context(), acct, creds); err != nil {
		t.Fatalf("runSyncAccountIMAP(%s): %v", acctID, err)
	}
}

func (h *viewsTestHarness) waitJobTerminal(t *testing.T, kind string) jobs.Job {
	t.Helper()
	for {
		select {
		case <-t.Context().Done():
			t.Fatalf("timed out waiting for job %s: %v", kind, t.Context().Err())
		case j := <-h.jobUpdates:
			if j.Kind != kind {
				continue
			}
			if j.Status == jobs.StatusSucceeded || j.Status == jobs.StatusFailed || j.Status == jobs.StatusCancelled {
				return j
			}
		}
	}
}

func rawCalendarInviteMIME(from, to, subject, msgID, listID string, date time.Time) []byte {
	headers := []string{
		"From: " + from,
		"To: " + to,
		"Subject: " + subject,
		"Date: " + date.UTC().Format(time.RFC1123Z),
	}
	if msgID != "" {
		headers = append(headers, "Message-ID: "+msgID)
	}
	if listID != "" {
		headers = append(headers, "List-Id: "+listID)
	}
	headers = append(headers,
		"MIME-Version: 1.0",
		`Content-Type: multipart/alternative; boundary="cal-bound"`,
		"",
		"--cal-bound",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Please join our meeting.",
		"--cal-bound",
		"Content-Type: text/calendar; method=REQUEST; charset=utf-8",
		"",
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"METHOD:REQUEST",
		"BEGIN:VEVENT",
		"UID:evt-views@example.test",
		"SUMMARY:"+subject,
		"END:VEVENT",
		"END:VCALENDAR",
		"--cal-bound--",
		"",
	)
	return []byte(strings.Join(headers, "\r\n"))
}

func rawBlankMessageIDEmail(from, to, subject, body string, extraHeaders []string, date time.Time) []byte {
	lines := []string{
		"From: " + from,
		"To: " + to,
		"Subject: " + subject,
		"Date: " + date.UTC().Format(time.RFC1123Z),
	}
	lines = append(lines, extraHeaders...)
	lines = append(lines,
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=utf-8",
		"",
		body,
		"",
	)
	return []byte(strings.Join(lines, "\r\n"))
}

func TestMailViewsIngestHydrationAndOverrideKeyStability(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	h := newViewsTestHarness(t, now, nil)

	imapBox, err := h.fake.AddAccount("alice@example.test", "secret")
	if err != nil {
		t.Fatalf("AddAccount imap: %v", err)
	}
	if err := imapBox.CreateMailbox("Trash", imap.MailboxAttrTrash); err != nil {
		t.Fatalf("CreateMailbox Trash: %v", err)
	}
	if err := imapBox.CreateMailbox("Sent", imap.MailboxAttrSent); err != nil {
		t.Fatalf("CreateMailbox Sent: %v", err)
	}

	popBox, err := h.fake.AddAccount("alice-pop@example.test", "secret")
	if err != nil {
		t.Fatalf("AddAccount pop: %v", err)
	}

	oldDate := now.AddDate(0, 0, -180)
	recentDate := now.AddDate(0, 0, -3)

	// 1. Headers-only (outside 90d window) inline calendar invite -> classified on Phase A via BODYSTRUCTURE.
	if _, err := imapBox.Deliver("INBOX",
		rawCalendarInviteMIME("Organizer <org@example.test>", "alice@example.test", "Old Invite", "<old-inv@example.test>", "", oldDate),
		fakemail.WithInternalDate(oldDate),
	); err != nil {
		t.Fatalf("deliver old invite: %v", err)
	}

	// 2. Headers-only (outside 90d window) blank Message-ID newsletter -> deterministic synthetic view_override_key,
	//    leaving message_id_header blank; hydration must keep the identical key.
	if _, err := imapBox.Deliver("INBOX",
		rawBlankMessageIDEmail("Digest <editor@digest.example.test>", "alice@example.test", "Blank ID Newsletter",
			strings.Repeat("Newsletter body content. ", 60),
			[]string{"List-Unsubscribe: <https://digest.example.test/unsub>"},
			oldDate,
		),
		fakemail.WithInternalDate(oldDate),
	); err != nil {
		t.Fatalf("deliver blank-id newsletter: %v", err)
	}

	// 3. Recent full-body human calendar invite with List-Id -> overlapping Invites + Newsletters.
	if _, err := imapBox.Deliver("INBOX",
		rawCalendarInviteMIME("Chair <chair@club.example.test>", "alice@example.test", "Club Meetup Invite", "<club-inv@example.test>", "<club.example.test>", recentDate),
		fakemail.WithInternalDate(recentDate),
	); err != nil {
		t.Fatalf("deliver overlapping invite: %v", err)
	}

	// 4. Recent full-body automated alert with List-Unsubscribe -> Notifications only (excluded from Newsletters).
	if _, err := imapBox.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Alerts <no-reply+prod@alerts.example.test>",
		To:      []string{"alice@example.test"},
		Subject: "Prod Alert",
		Body:    "CPU spike",
		Date:    recentDate,
		Headers: map[string]string{
			"List-Unsubscribe": "<https://alerts.example.test/unsub>",
		},
	}); err != nil {
		t.Fatalf("deliver alert: %v", err)
	}

	// 5. Trash and Sent newsletters must be excluded from active views and counts.
	if _, err := imapBox.DeliverMessage("Trash", fakemail.SeedMessage{
		From:    "Digest <editor@digest.example.test>",
		To:      []string{"alice@example.test"},
		Subject: "Trashed Newsletter",
		Body:    "In trash",
		Date:    recentDate,
		Headers: map[string]string{"List-Id": "<trash.digest.example.test>"},
	}); err != nil {
		t.Fatalf("deliver trashed newsletter: %v", err)
	}
	if _, err := imapBox.DeliverMessage("Sent", fakemail.SeedMessage{
		From:    "alice@example.test",
		To:      []string{"bob@example.test"},
		Subject: "Sent Invite",
		Body:    "Sent",
		Date:    recentDate,
		Headers: map[string]string{"List-Id": "<sent.example.test>"},
	}); err != nil {
		t.Fatalf("deliver sent: %v", err)
	}

	// 6. POP3 ingest: blank-Message-ID newsletter + calendar invite + notification.
	popBox.DeliverPOP3(rawCalendarInviteMIME("POP Org <org@pop.example.test>", "alice-pop@example.test", "POP3 Invite", "<pop-inv@example.test>", "", recentDate))
	popBox.DeliverPOP3(rawBlankMessageIDEmail("POP News <news@pop.example.test>", "alice-pop@example.test", "POP3 Blank News", "Issue #1",
		[]string{"List-Id: <pop.example.test>"}, recentDate))

	imapAcct, err := h.svc.CreateAccount(t.Context(), h.wsID, h.userID, CreateAccountParams{
		Name: "IMAP", Email: "alice@example.test", Provider: ProviderGeneric,
		IMAPHost: "imap.example.test", IMAPPort: 993, IMAPSecurity: SecurityTLS,
		IMAPUsername: "alice@example.test", IMAPPassword: "secret",
	})
	if err != nil {
		t.Fatalf("CreateAccount imap: %v", err)
	}
	popAcct, err := h.svc.CreateAccount(t.Context(), h.wsID, h.userID, CreateAccountParams{
		Name: "POP3", Email: "alice-pop@example.test", Provider: ProviderPOP3,
		IMAPHost: "pop.example.test", IMAPPort: 995, IMAPSecurity: SecurityTLS,
		IMAPUsername: "alice-pop@example.test", IMAPPassword: "secret",
	})
	if err != nil {
		t.Fatalf("CreateAccount pop: %v", err)
	}

	h.syncAccount(t, imapAcct.ID)
	h.syncAccount(t, popAcct.ID)

	// Check views across both accounts.
	views, err := h.svc.ListViews(t.Context(), h.wsID, false)
	if err != nil {
		t.Fatalf("ListViews: %v", err)
	}
	countByView := map[string]int64{}
	for _, v := range views.Items {
		countByView[v.ID] = v.UnreadMessages
	}
	// Invites: Old Invite + Club Meetup Invite + POP3 Invite = 3
	// Notifications: Prod Alert = 1
	// Newsletters: Blank ID Newsletter + Club Meetup Invite + POP3 Blank News = 3 (Trash/Sent excluded)
	if countByView[MailViewInvites] != 3 || countByView[MailViewNotifications] != 1 || countByView[MailViewNewsletters] != 3 {
		t.Fatalf("unread view counts = %+v, want invites=3 notifications=1 newsletters=3", countByView)
	}

	// Inspect the Phase A headers-only blank-Message-ID row before and after hydration.
	var blankID, msgIDHdr, keyBefore string
	var bodyFetched int64
	if err := h.store.Reader().QueryRowContext(t.Context(), `
		SELECT id, message_id_header, view_override_key, body_fetched
		FROM mail_messages
		WHERE workspace_id = ? AND subject = 'Blank ID Newsletter'
	`, h.wsID).Scan(&blankID, &msgIDHdr, &keyBefore, &bodyFetched); err != nil {
		t.Fatalf("query blank-id newsletter: %v", err)
	}
	if bodyFetched != 0 {
		t.Fatalf("expected Phase A headers-only (body_fetched=0), got %d", bodyFetched)
	}
	if msgIDHdr != "" {
		t.Fatalf("message_id_header mutated to %q, must remain blank", msgIDHdr)
	}
	if !strings.HasPrefix(keyBefore, "outpost-local-") || !strings.HasSuffix(keyBefore, "@local.invalid") {
		t.Fatalf("Phase A view_override_key = %q, want synthetic outpost-local-*@local.invalid", keyBefore)
	}

	// Hydrate the headers-only blank-ID message and Old Invite.
	if _, err := h.svc.EnsureMessageBody(t.Context(), h.wsID, blankID); err != nil {
		t.Fatalf("EnsureMessageBody(blank): %v", err)
	}
	var msgIDHdrAfter, keyAfter string
	var bodyFetchedAfter int64
	if err := h.store.Reader().QueryRowContext(t.Context(), `
		SELECT message_id_header, view_override_key, body_fetched
		FROM mail_messages WHERE workspace_id = ? AND id = ?
	`, h.wsID, blankID).Scan(&msgIDHdrAfter, &keyAfter, &bodyFetchedAfter); err != nil {
		t.Fatalf("query after hydration: %v", err)
	}
	if bodyFetchedAfter != 1 {
		t.Fatalf("expected body_fetched=1 after hydration, got %d", bodyFetchedAfter)
	}
	if msgIDHdrAfter != "" {
		t.Fatalf("message_id_header after hydration = %q, must remain blank", msgIDHdrAfter)
	}
	if keyAfter != keyBefore {
		t.Fatalf("view_override_key changed across hydration: before=%q after=%q", keyBefore, keyAfter)
	}

	// Verify overlapping Club Meetup Invite reports both [invites, newsletters] on message detail.
	var clubID string
	if err := h.store.Reader().QueryRowContext(t.Context(), `
		SELECT id FROM mail_messages WHERE workspace_id = ? AND subject = 'Club Meetup Invite'
	`, h.wsID).Scan(&clubID); err != nil {
		t.Fatalf("query club invite: %v", err)
	}
	detail, err := h.svc.GetMessage(t.Context(), h.wsID, clubID)
	if err != nil {
		t.Fatalf("GetMessage(club): %v", err)
	}
	if !slices.Equal(detail.Views, []string{MailViewInvites, MailViewNewsletters}) {
		t.Fatalf("overlapping detail.Views = %v, want [invites newsletters]", detail.Views)
	}
}

func TestMailViewsOverridesSurviveLocalMoveExternalMoveAndUIDValidityReset(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	h := newViewsTestHarness(t, now, nil)

	imapBox, err := h.fake.AddAccount("alice@example.test", "secret")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}
	for _, spec := range []struct {
		name string
		attr imap.MailboxAttr
	}{
		{"Archive", imap.MailboxAttrArchive},
		{"Trash", imap.MailboxAttrTrash},
		{"CustomFolder", ""},
	} {
		if spec.attr != "" {
			if err := imapBox.CreateMailbox(spec.name, spec.attr); err != nil {
				t.Fatalf("CreateMailbox(%s): %v", spec.name, err)
			}
		} else {
			if err := imapBox.CreateMailbox(spec.name); err != nil {
				t.Fatalf("CreateMailbox(%s): %v", spec.name, err)
			}
		}
	}

	recentDate := now.Add(-2 * time.Hour)

	// 1. Newsletter with normal Message-ID (will be manually removed from Newsletters).
	uidNews, err := imapBox.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Digest <editor@digest.example.test>",
		To:      []string{"alice@example.test"},
		Subject: "Keep Out Of Newsletters",
		Body:    "Weekly issue",
		Date:    recentDate,
		Headers: map[string]string{
			"Message-ID":       "<keep-out-news@digest.example.test>",
			"List-Unsubscribe": "<https://digest.example.test/unsub>",
		},
	})
	if err != nil {
		t.Fatalf("deliver newsletter: %v", err)
	}

	// 2. Plain human email with BLANK Message-ID (will be manually added to Invites).
	uidBlank, err := imapBox.Deliver("INBOX",
		rawBlankMessageIDEmail("Friend <friend@example.test>", "alice@example.test", "Dinner Tonight", "Meet at 7pm!", nil, recentDate),
		fakemail.WithInternalDate(recentDate),
	)
	if err != nil {
		t.Fatalf("deliver blank-id email: %v", err)
	}

	// 3. Automated notification (stays auto-classified).
	uidNotif, err := imapBox.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "No Reply <no-reply@service.example.test>",
		To:      []string{"alice@example.test"},
		Subject: "Login Notice",
		Body:    "New sign-in",
		Date:    recentDate,
		Headers: map[string]string{
			"Message-ID": "<login-notice@service.example.test>",
		},
	})
	if err != nil {
		t.Fatalf("deliver notification: %v", err)
	}

	acctRes, err := h.svc.CreateAccount(t.Context(), h.wsID, h.userID, CreateAccountParams{
		Name: "IMAP", Email: "alice@example.test", Provider: ProviderGeneric,
		IMAPHost: "imap.example.test", IMAPPort: 993, IMAPSecurity: SecurityTLS,
		IMAPUsername: "alice@example.test", IMAPPassword: "secret",
	})
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}
	acctID := acctRes.ID
	h.syncAccount(t, acctID)

	findMsgID := func(subject string) string {
		t.Helper()
		var mid string
		if err := h.store.Reader().QueryRowContext(t.Context(),
			`SELECT id FROM mail_messages WHERE workspace_id = ? AND subject = ?`,
			h.wsID, subject,
		).Scan(&mid); err != nil {
			t.Fatalf("findMsgID(%q): %v", subject, err)
		}
		return mid
	}
	folderIDByName := func(name string) string {
		t.Helper()
		var fid string
		if err := h.store.Reader().QueryRowContext(t.Context(),
			`SELECT id FROM mail_folders WHERE workspace_id = ? AND mail_account_id = ? AND imap_name = ?`,
			h.wsID, acctID, name,
		).Scan(&fid); err != nil {
			t.Fatalf("folderIDByName(%q): %v", name, err)
		}
		return fid
	}
	viewSubjects := func(viewID string) []string {
		t.Helper()
		page, err := h.svc.ListViewMessages(t.Context(), h.wsID, ListViewMessagesParams{ViewID: viewID, Limit: 50})
		if err != nil {
			t.Fatalf("ListViewMessages(%s): %v", viewID, err)
		}
		out := make([]string, 0, len(page.Items))
		for _, it := range page.Items {
			out = append(out, it.Subject)
		}
		return out
	}

	newsID := findMsgID("Keep Out Of Newsletters")
	blankID := findMsgID("Dinner Tonight")

	// Apply manual_remove on Newsletter and manual_add on blank-ID email.
	remRes, err := h.svc.ApplyViewOverride(t.Context(), h.wsID, h.userID, ApplyViewOverrideParams{
		ViewID:     MailViewNewsletters,
		Action:     MailViewOverrideRemove,
		MessageIDs: []string{newsID},
	})
	if err != nil {
		t.Fatalf("ApplyViewOverride(remove): %v", err)
	}
	addRes, err := h.svc.ApplyViewOverride(t.Context(), h.wsID, h.userID, ApplyViewOverrideParams{
		ViewID:     MailViewInvites,
		Action:     MailViewOverrideAdd,
		MessageIDs: []string{blankID},
	})
	if err != nil {
		t.Fatalf("ApplyViewOverride(add): %v", err)
	}

	if got := viewSubjects(MailViewNewsletters); len(got) != 0 {
		t.Fatalf("newsletters after manual_remove = %v, want empty", got)
	}
	if got := viewSubjects(MailViewInvites); !slices.Equal(got, []string{"Dinner Tonight"}) {
		t.Fatalf("invites after manual_add = %v, want [Dinner Tonight]", got)
	}

	// 1. Local move to Trash hides from views, but preserves overrides when restored to INBOX.
	if err := h.mgr.Start(t.Context()); err != nil {
		t.Fatalf("mgr.Start: %v", err)
	}
	t.Cleanup(func() { _ = h.mgr.Shutdown(context.Background()) })

	inboxID := folderIDByName("INBOX")
	if _, err := h.svc.ActOnMessages(t.Context(), h.wsID, h.userID, MessageActionParams{
		Action:     ActionTrash,
		MessageIDs: []string{blankID, newsID},
		FolderID:   inboxID,
	}); err != nil {
		t.Fatalf("ActOnMessages(trash): %v", err)
	}
	h.mgr.Wake()
	if j := h.waitJobTerminal(t, KindMoveMessages); j.Status != jobs.StatusSucceeded {
		t.Fatalf("trash move job status = %s, want succeeded", j.Status)
	}
	if got := viewSubjects(MailViewInvites); len(got) != 0 {
		t.Fatalf("invites while trashed = %v, want empty", got)
	}
	if _, err := h.svc.ActOnMessages(t.Context(), h.wsID, h.userID, MessageActionParams{
		Action:              ActionMove,
		MessageIDs:          []string{blankID, newsID},
		DestinationFolderID: inboxID,
	}); err != nil {
		t.Fatalf("ActOnMessages(restore): %v", err)
	}
	h.mgr.Wake()
	if j := h.waitJobTerminal(t, KindMoveMessages); j.Status != jobs.StatusSucceeded {
		t.Fatalf("restore move job status = %s, want succeeded", j.Status)
	}
	if got := viewSubjects(MailViewInvites); !slices.Equal(got, []string{"Dinner Tonight"}) {
		t.Fatalf("invites after restore from Trash = %v, want [Dinner Tonight]", got)
	}
	if got := viewSubjects(MailViewNewsletters); len(got) != 0 {
		t.Fatalf("newsletters after restore from Trash = %v, want empty (manual_remove preserved)", got)
	}

	// 2. External IMAP move (all three moved from INBOX -> CustomFolder outside Outpost).
	// Re-read current IMAP UIDs in INBOX because local Trash -> restore assigned fresh UIDs.
	inboxStored, err := imapBox.Messages("INBOX")
	if err != nil {
		t.Fatalf("fakemail Messages(INBOX): %v", err)
	}
	if len(inboxStored) != 3 {
		t.Fatalf("fakemail INBOX len = %d, want 3", len(inboxStored))
	}
	for _, sm := range inboxStored {
		if _, err := imapBox.Move("INBOX", "CustomFolder", sm.UID); err != nil {
			t.Fatalf("external move uid %d: %v", sm.UID, err)
		}
	}
	_, _, _ = uidNews, uidBlank, uidNotif
	h.syncAccount(t, acctID)

	// Mail Views show Inbox mail only, so mail moved out of Inbox leaves every view.
	for _, viewID := range []string{MailViewNewsletters, MailViewInvites, MailViewNotifications} {
		if got := viewSubjects(viewID); len(got) != 0 {
			t.Fatalf("%s after external move to CustomFolder = %v, want empty", viewID, got)
		}
	}

	// Confirm the moved blank-ID message got a new row ID yet kept message_id_header blank.
	var newBlankID, blankHdr string
	if err := h.store.Reader().QueryRowContext(t.Context(),
		`SELECT id, message_id_header FROM mail_messages WHERE workspace_id = ? AND subject = 'Dinner Tonight'`,
		h.wsID,
	).Scan(&newBlankID, &blankHdr); err != nil {
		t.Fatalf("query moved blank message: %v", err)
	}
	if newBlankID == blankID {
		t.Fatalf("expected external move to create a new message row, still got %s", newBlankID)
	}
	if blankHdr != "" {
		t.Fatalf("moved blank message_id_header = %q, want blank", blankHdr)
	}

	// 3. UIDVALIDITY reset on CustomFolder deletes all rows and re-ingests with new IDs;
	//    FK-less mail_view_overrides MUST still survive and re-apply.
	if err := imapBox.ResetUIDValidity("CustomFolder"); err != nil {
		t.Fatalf("ResetUIDValidity: %v", err)
	}
	h.syncAccount(t, acctID)

	// Moving the re-ingested mail back to INBOX (outside Outpost again) brings it back into the
	// views, with both overrides intact across the move, the UIDVALIDITY reset and the move back.
	customStored, err := imapBox.Messages("CustomFolder")
	if err != nil {
		t.Fatalf("fakemail Messages(CustomFolder): %v", err)
	}
	if len(customStored) != 3 {
		t.Fatalf("fakemail CustomFolder len = %d, want 3", len(customStored))
	}
	for _, sm := range customStored {
		if _, err := imapBox.Move("CustomFolder", "INBOX", sm.UID); err != nil {
			t.Fatalf("external move back uid %d: %v", sm.UID, err)
		}
	}
	h.syncAccount(t, acctID)

	if got := viewSubjects(MailViewNewsletters); len(got) != 0 {
		t.Fatalf("newsletters after UIDVALIDITY reset and move back = %v, want empty", got)
	}
	if got := viewSubjects(MailViewInvites); !slices.Equal(got, []string{"Dinner Tonight"}) {
		t.Fatalf("invites after UIDVALIDITY reset and move back = %v, want [Dinner Tonight]", got)
	}
	if got := viewSubjects(MailViewNotifications); !slices.Equal(got, []string{"Login Notice"}) {
		t.Fatalf("notifications after UIDVALIDITY reset and move back = %v, want [Login Notice]", got)
	}

	// 4. Undo using previous states from before the moves (falls back to account_id + view_override_key).
	if _, err := h.svc.UndoViewOverride(t.Context(), h.wsID, h.userID, UndoViewOverrideParams{
		ViewID: MailViewNewsletters,
		Items: []UndoViewOverrideItem{{
			AccountID:        remRes.Previous[0].AccountID,
			MessageID:        remRes.Previous[0].MessageID, // stale pre-move ID -> fallback by key
			ViewOverrideKey:  remRes.Previous[0].ViewOverrideKey,
			PreviousOverride: remRes.Previous[0].PreviousOverride,
		}},
	}); err != nil {
		t.Fatalf("UndoViewOverride(newsletters): %v", err)
	}
	if _, err := h.svc.UndoViewOverride(t.Context(), h.wsID, h.userID, UndoViewOverrideParams{
		ViewID: MailViewInvites,
		Items: []UndoViewOverrideItem{{
			AccountID:        addRes.Previous[0].AccountID,
			MessageID:        addRes.Previous[0].MessageID, // stale pre-move ID -> fallback by key
			ViewOverrideKey:  addRes.Previous[0].ViewOverrideKey,
			PreviousOverride: addRes.Previous[0].PreviousOverride,
		}},
	}); err != nil {
		t.Fatalf("UndoViewOverride(invites): %v", err)
	}

	if got := viewSubjects(MailViewNewsletters); !slices.Equal(got, []string{"Keep Out Of Newsletters"}) {
		t.Fatalf("newsletters after undo = %v, want [Keep Out Of Newsletters]", got)
	}
	if got := viewSubjects(MailViewInvites); len(got) != 0 {
		t.Fatalf("invites after undo = %v, want empty", got)
	}
}

func TestMailViewsBackfillLocalZeroIMAPAndNoVersionBump(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)

	var dialCalls atomic.Int64
	noNet := outbound.Network{
		Dial: func(context.Context, string, string) (net.Conn, error) {
			dialCalls.Add(1)
			return nil, errors.New("network dial forbidden during local mail_views_backfill")
		},
	}
	h := newViewsTestHarness(t, now, &noNet)
	h.svc.mu.Lock()
	h.svc.viewsBackfillBatchSize = 2
	h.svc.viewsBackfillMaxBatchesPerSlice = 1
	h.svc.viewsBackfillDeferDelay = time.Millisecond
	h.svc.mu.Unlock()

	acctRes, err := h.svc.CreateAccount(t.Context(), h.wsID, h.userID, CreateAccountParams{
		Name: "Legacy IMAP", Email: "legacy@example.test", Provider: ProviderGeneric,
		IMAPHost: "imap.example.test", IMAPPort: 993, IMAPSecurity: SecurityTLS,
		IMAPUsername: "legacy@example.test", IMAPPassword: "secret",
	})
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}
	acctID := acctRes.ID

	nowStr := db.FormatTime(now)
	inboxID := id.MustNew(id.PrefixMailFolder)
	trashID := id.MustNew(id.PrefixMailFolder)
	if _, err := h.store.Writer().ExecContext(t.Context(), `
		INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, delimiter, role, selectable, created_at, updated_at)
		VALUES
			(?, ?, ?, 'INBOX', 'Inbox', '/', 'inbox', 1, ?, ?),
			(?, ?, ?, 'Trash', 'Trash', '/', 'trash', 1, ?, ?)
	`, inboxID, h.wsID, acctID, nowStr, nowStr, trashID, h.wsID, acctID, nowStr, nowStr); err != nil {
		t.Fatalf("seed folders: %v", err)
	}

	// Store a cached raw MIME blob with an inline text/calendar part (and leave body_structure_json empty)
	// so backfill detects has_calendar_invite locally from disk with zero IMAP fetches.
	bs, err := h.svc.BlobStore()
	if err != nil {
		t.Fatalf("BlobStore: %v", err)
	}
	inviteBlob, err := bs.Put(h.wsID, rawCalendarInviteMIME("Org <org@example.test>", "legacy@example.test", "Legacy Cached Invite", "", "", now.Add(-time.Hour)))
	if err != nil {
		t.Fatalf("BlobStore.Put: %v", err)
	}

	insertLegacy := func(folderID, msgIDHdr, from, subject, listUnsub, autoKind, bodyStructJSON, rawSha string, bodyFetched int64, offset time.Duration) string {
		t.Helper()
		mid := id.MustNew(id.PrefixMessage)
		tid := id.MustNew(id.PrefixThread)
		ts := db.FormatTime(now.Add(offset))
		if _, err := h.store.Writer().ExecContext(t.Context(), `
			INSERT INTO mail_messages (
				id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
				message_id_header, subject, from_name, from_address, from_json, to_json,
				sent_at, received_at, sort_at, is_read, body_fetched,
				body_structure_json, raw_blob_sha256, list_unsubscribe, auto_submitted_kind,
				has_calendar_invite, view_override_key, created_at, updated_at
			) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, '', ?, '[]', '[{"address":"legacy@example.test"}]',
				?, ?, ?, 0, ?, ?, ?, ?, ?, 0, '', ?, ?)
		`, mid, h.wsID, acctID, folderID, int64(offset/time.Second)+100, tid,
			msgIDHdr, subject, from, ts, ts, ts, bodyFetched, bodyStructJSON, rawSha, listUnsub, autoKind, nowStr, nowStr); err != nil {
			t.Fatalf("seed legacy row %q: %v", subject, err)
		}
		return mid
	}

	// Row 1: blank Message-ID + cached blob with inline text/calendar (empty body_structure_json).
	cachedInviteID := insertLegacy(inboxID, "", "org@example.test", "Legacy Cached Invite", "", "none", "", inviteBlob.SHA256, 1, -5*time.Minute)
	// Row 2: headers-only invite detected via body_structure_json (not body_fetched).
	structInviteID := insertLegacy(inboxID, "struct-inv@example.test", "org@example.test", "Legacy Struct Invite", "", "none",
		`{"type":"multipart","subtype":"alternative","children":[{"type":"text","subtype":"plain"},{"type":"text","subtype":"calendar"}]}`, "", 0, -4*time.Minute)
	// Row 3: newsletter with a pre-existing manual_remove override that backfill must respect.
	suppressedNewsID := insertLegacy(inboxID, "suppressed@news.example.test", "editor@news.example.test", "Suppressed Legacy News", "<https://news.example.test/unsub>", "none", "", "", 0, -3*time.Minute)
	// Row 4: automated notification.
	notifID := insertLegacy(inboxID, "alert-1@service.example.test", "alerts@service.example.test", "Legacy Alert", "", "auto_generated", "", "", 0, -2*time.Minute)
	// Row 5: trashed newsletter (must get view_override_key populated, but NO active view membership).
	trashedNewsID := insertLegacy(trashID, "trashed@news.example.test", "editor@news.example.test", "Trashed Legacy News", "<https://news.example.test/unsub>", "none", "", "", 0, -1*time.Minute)

	// Pre-seed manual_remove override for Row 3.
	if _, err := h.store.Writer().ExecContext(t.Context(), `
		INSERT INTO mail_view_overrides (workspace_id, mail_account_id, view_id, view_override_key, action, updated_at)
		VALUES (?, ?, 'newsletters', 'suppressed@news.example.test', 'manual_remove', ?)
	`, h.wsID, acctID, nowStr); err != nil {
		t.Fatalf("seed manual_remove override: %v", err)
	}

	var versionBefore int64
	if err := h.store.Reader().QueryRowContext(t.Context(), `SELECT version FROM mail_accounts WHERE id = ?`, acctID).Scan(&versionBefore); err != nil {
		t.Fatalf("read version before: %v", err)
	}

	// Start worker pool and startup backfill discovery.
	if err := h.mgr.Start(t.Context()); err != nil {
		t.Fatalf("mgr.Start: %v", err)
	}
	t.Cleanup(func() { _ = h.mgr.Shutdown(context.Background()) })
	if err := h.svc.enqueuePendingViewsBackfills(t.Context()); err != nil {
		t.Fatalf("enqueuePendingViewsBackfills: %v", err)
	}
	h.mgr.Wake()

	// Because viewsBackfillMaxBatchesPerSlice=1 and we have 5 rows with batchSize=2,
	// the job defers across slices; advance FakeClock when deferred so no real wall-clock wait is needed.
	doneCh := make(chan jobs.Job, 1)
	go func() {
		for {
			select {
			case <-t.Context().Done():
				return
			case j := <-h.jobUpdates:
				if j.Kind != KindViewsBackfill {
					continue
				}
				if j.Status == jobs.StatusQueued {
					h.clk.Advance(time.Second)
					h.mgr.Wake()
				}
				if j.Status == jobs.StatusSucceeded || j.Status == jobs.StatusFailed || j.Status == jobs.StatusCancelled {
					doneCh <- j
					return
				}
			}
		}
	}()

	var finalJob jobs.Job
	select {
	case <-t.Context().Done():
		t.Fatalf("timed out waiting for backfill completion: %v", t.Context().Err())
	case finalJob = <-doneCh:
	}
	if finalJob.Status != jobs.StatusSucceeded {
		t.Fatalf("backfill job status = %s (err=%v), want succeeded", finalJob.Status, finalJob.LastError)
	}

	// Zero IMAP network calls.
	if dialCalls.Load() != 0 {
		t.Fatalf("backfill made %d network dial(s), want 0", dialCalls.Load())
	}

	// Zero mail_accounts.version bumps.
	var versionAfter int64
	if err := h.store.Reader().QueryRowContext(t.Context(), `SELECT version FROM mail_accounts WHERE id = ?`, acctID).Scan(&versionAfter); err != nil {
		t.Fatalf("read version after: %v", err)
	}
	if versionAfter != versionBefore {
		t.Fatalf("mail_accounts.version bumped from %d to %d during local backfill", versionBefore, versionAfter)
	}

	// State row reached completed with processed_count = 5.
	state, err := h.store.Queries().GetMailViewsBackfillState(t.Context(), sqlcgen.GetMailViewsBackfillStateParams{
		WorkspaceID:   h.wsID,
		MailAccountID: acctID,
	})
	if err != nil {
		t.Fatalf("GetMailViewsBackfillState: %v", err)
	}
	if state.Status != viewsBackfillStatusCompleted || state.ProcessedCount != 5 {
		t.Fatalf("backfill state = %+v, want completed with processed_count=5", state)
	}

	// Row 1: synthetic key populated, message_id_header untouched, has_calendar_invite = 1.
	var msgIDHdr, key string
	var hasCal int64
	if err := h.store.Reader().QueryRowContext(t.Context(), `
		SELECT message_id_header, view_override_key, has_calendar_invite FROM mail_messages WHERE id = ?
	`, cachedInviteID).Scan(&msgIDHdr, &key, &hasCal); err != nil {
		t.Fatal(err)
	}
	if msgIDHdr != "" || !strings.HasPrefix(key, "outpost-local-") || hasCal != 1 {
		t.Fatalf("cachedInvite row = (hdr=%q, key=%q, has_cal=%d), want blank hdr, synthetic key, has_cal=1", msgIDHdr, key, hasCal)
	}

	// Row 2: has_calendar_invite = 1 from body_structure_json.
	if err := h.store.Reader().QueryRowContext(t.Context(), `SELECT has_calendar_invite FROM mail_messages WHERE id = ?`, structInviteID).Scan(&hasCal); err != nil {
		t.Fatal(err)
	}
	if hasCal != 1 {
		t.Fatalf("structInvite has_calendar_invite = %d, want 1", hasCal)
	}

	// Verify active view listings: 2 invites, 1 notification, 0 newsletters (suppressed + trashed).
	invitesPage, err := h.svc.ListViewMessages(t.Context(), h.wsID, ListViewMessagesParams{ViewID: MailViewInvites, Limit: 50})
	if err != nil {
		t.Fatal(err)
	}
	notifPage, err := h.svc.ListViewMessages(t.Context(), h.wsID, ListViewMessagesParams{ViewID: MailViewNotifications, Limit: 50})
	if err != nil {
		t.Fatal(err)
	}
	newsPage, err := h.svc.ListViewMessages(t.Context(), h.wsID, ListViewMessagesParams{ViewID: MailViewNewsletters, Limit: 50})
	if err != nil {
		t.Fatal(err)
	}
	if len(invitesPage.Items) != 2 {
		t.Fatalf("invites len = %d, want 2 (%s, %s)", len(invitesPage.Items), cachedInviteID, structInviteID)
	}
	if len(notifPage.Items) != 1 || notifPage.Items[0].ID != notifID {
		t.Fatalf("notifications = %+v, want [%s]", notifPage.Items, notifID)
	}
	if len(newsPage.Items) != 0 {
		t.Fatalf("newsletters = %+v, want empty (suppressed=%s trashed=%s)", newsPage.Items, suppressedNewsID, trashedNewsID)
	}

	// Verify trashed row got its view_override_key populated without any membership.
	var trashedKey string
	if err := h.store.Reader().QueryRowContext(t.Context(), `SELECT view_override_key FROM mail_messages WHERE id = ?`, trashedNewsID).Scan(&trashedKey); err != nil {
		t.Fatal(err)
	}
	if trashedKey != "trashed@news.example.test" {
		t.Fatalf("trashed view_override_key = %q, want trashed@news.example.test", trashedKey)
	}
}

func TestMailViewsBackfillCancelledAndQuietOnAccountRemoval(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)

	t.Run("queued backfill job is cancelled on account deletion", func(t *testing.T) {
		h := newViewsTestHarness(t, now, nil)
		acctRes, err := h.svc.CreateAccount(t.Context(), h.wsID, h.userID, CreateAccountParams{
			Name: "Queued Removal", Email: "queued@example.test", Provider: ProviderGeneric,
			IMAPHost: "imap.example.test", IMAPPort: 993, IMAPSecurity: SecurityTLS,
			IMAPUsername: "queued@example.test", IMAPPassword: "secret",
		})
		if err != nil {
			t.Fatalf("CreateAccount: %v", err)
		}
		acctID := acctRes.ID
		nowStr := db.FormatTime(now)
		if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
			return h.svc.enqueueViewsBackfillTx(ctx, q, h.wsID, acctID, nowStr)
		}); err != nil {
			t.Fatalf("enqueueViewsBackfillTx: %v", err)
		}

		// Delete account BEFORE starting workers so job is still queued.
		if err := h.svc.DeleteAccount(t.Context(), h.wsID, h.userID, acctID, ""); err != nil {
			t.Fatalf("DeleteAccount: %v", err)
		}

		var status string
		if err := h.store.Reader().QueryRowContext(t.Context(),
			`SELECT status FROM jobs WHERE workspace_id = ? AND kind = ? AND dedupe_key = ?`,
			h.wsID, KindViewsBackfill, viewsBackfillDedupeKey(acctID),
		).Scan(&status); err != nil {
			t.Fatalf("query job status: %v", err)
		}
		if status != string(jobs.StatusCancelled) {
			t.Fatalf("queued backfill status after DeleteAccount = %q, want %q", status, jobs.StatusCancelled)
		}
	})

	t.Run("in-flight backfill exits quietly when account is removed mid-run", func(t *testing.T) {
		h := newViewsTestHarness(t, now, nil)
		acctRes, err := h.svc.CreateAccount(t.Context(), h.wsID, h.userID, CreateAccountParams{
			Name: "MidRun Removal", Email: "midrun@example.test", Provider: ProviderGeneric,
			IMAPHost: "imap.example.test", IMAPPort: 993, IMAPSecurity: SecurityTLS,
			IMAPUsername: "midrun@example.test", IMAPPassword: "secret",
		})
		if err != nil {
			t.Fatalf("CreateAccount: %v", err)
		}
		acctID := acctRes.ID
		nowStr := db.FormatTime(now)
		inboxID := id.MustNew(id.PrefixMailFolder)
		if _, err := h.store.Writer().ExecContext(t.Context(), `
			INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, delimiter, role, selectable, created_at, updated_at)
			VALUES (?, ?, ?, 'INBOX', 'Inbox', '/', 'inbox', 1, ?, ?)
		`, inboxID, h.wsID, acctID, nowStr, nowStr); err != nil {
			t.Fatalf("seed folder: %v", err)
		}
		for i := range 4 {
			mid := id.MustNew(id.PrefixMessage)
			tid := id.MustNew(id.PrefixThread)
			ts := db.FormatTime(now.Add(time.Duration(i) * time.Second))
			if _, err := h.store.Writer().ExecContext(t.Context(), `
				INSERT INTO mail_messages (
					id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
					message_id_header, subject, from_name, from_address, from_json, to_json,
					sent_at, received_at, sort_at, is_read, body_fetched,
					list_unsubscribe, has_calendar_invite, view_override_key, created_at, updated_at
				) VALUES (?, ?, ?, ?, 1, ?, ?, ?, 'Subj', '', 'news@example.test', '[]', '[]',
					?, ?, ?, 0, 0, '<https://example.test/unsub>', 0, '', ?, ?)
			`, mid, h.wsID, acctID, inboxID, int64(i+1), tid, "mid-"+mid+"@example.test", ts, ts, ts, nowStr, nowStr); err != nil {
				t.Fatalf("seed msg %d: %v", i, err)
			}
		}

		enteredBatch := make(chan struct{})
		releaseBatch := make(chan struct{})
		h.svc.mu.Lock()
		h.svc.viewsBackfillBatchSize = 2
		h.svc.beforeViewsBackfillBatch = func(ctx context.Context, _ string, _ string, batchIndex int) error {
			if batchIndex == 0 {
				close(enteredBatch)
				select {
				case <-releaseBatch:
				case <-ctx.Done():
					return ctx.Err()
				}
			}
			return nil
		}
		h.svc.mu.Unlock()

		if err := h.mgr.Start(t.Context()); err != nil {
			t.Fatalf("mgr.Start: %v", err)
		}
		t.Cleanup(func() { _ = h.mgr.Shutdown(context.Background()) })

		if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
			return h.svc.enqueueViewsBackfillTx(ctx, q, h.wsID, acctID, nowStr)
		}); err != nil {
			t.Fatalf("enqueueViewsBackfillTx: %v", err)
		}
		h.mgr.Wake()

		select {
		case <-t.Context().Done():
			t.Fatalf("timed out waiting for backfill to enter first batch: %v", t.Context().Err())
		case <-enteredBatch:
		}

		// Delete account while backfill is mid-flight; DeleteAccount cancels active ops for acctID.
		if err := h.svc.DeleteAccount(t.Context(), h.wsID, h.userID, acctID, ""); err != nil {
			t.Fatalf("DeleteAccount: %v", err)
		}
		close(releaseBatch)

		finalJob := h.waitJobTerminal(t, KindViewsBackfill)
		if finalJob.Status != jobs.StatusSucceeded && finalJob.Status != jobs.StatusCancelled {
			t.Fatalf("mid-run backfill status after account removal = %s (err=%v), want succeeded or cancelled quietly", finalJob.Status, finalJob.LastError)
		}

		// Verify no resurrected state rows or memberships remain for the removed account.
		_, err = h.store.Queries().GetMailViewsBackfillState(t.Context(), sqlcgen.GetMailViewsBackfillStateParams{
			WorkspaceID:   h.wsID,
			MailAccountID: acctID,
		})
		if !errors.Is(err, sql.ErrNoRows) {
			t.Fatalf("expected no mail_views_backfill_state row after removal, got err=%v", err)
		}
	})
}

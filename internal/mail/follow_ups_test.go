package mail

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"sync"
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
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

type followUpTestHarness struct {
	t          *testing.T
	clk        *clock.FakeClock
	store      *db.Store
	svc        *Service
	mgr        *jobs.Manager
	fake       *fakemail.Server
	wsID       string
	userID     string
	jobUpdates chan jobs.Job
	dueCh      chan FollowUpDueEvent
	dueMu      sync.Mutex
	dueEvs     []FollowUpDueEvent
}

func newFollowUpTestHarness(t *testing.T, now time.Time) *followUpTestHarness {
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
	h := &followUpTestHarness{
		t:          t,
		clk:        clk,
		store:      store,
		mgr:        mgr,
		fake:       fake,
		jobUpdates: make(chan jobs.Job, 256),
		dueCh:      make(chan FollowUpDueEvent, 64),
	}
	mgr.SetOnJobUpdated(func(j jobs.Job) {
		select {
		case h.jobUpdates <- j:
		default:
		}
	})

	svc, err := NewService(Options{
		Config:          func() *config.Config { return &config.Config{DataDir: dir} },
		Store:           store,
		Crypto:          crypt,
		Clock:           clk,
		Sync:            syncSvc,
		Jobs:            mgr,
		SSE:             hub,
		ProviderNetwork: fake.ProviderNetwork(true, "imap.example.test", "pop.example.test", "smtp.example.test"),
		OnFollowUpDue: func(_ context.Context, ev FollowUpDueEvent) {
			h.dueMu.Lock()
			h.dueEvs = append(h.dueEvs, ev)
			h.dueMu.Unlock()
			select {
			case h.dueCh <- ev:
			default:
			}
		},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatalf("RegisterJobs: %v", err)
	}
	mgr.Start(context.Background())
	t.Cleanup(func() { _ = mgr.Shutdown(context.Background()) })

	h.svc = svc
	h.userID = id.MustNew(id.PrefixUser)
	h.wsID = "wks_" + strings.TrimPrefix(h.userID, "usr_")
	nowStr := db.FormatTime(now)
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID:          h.userID,
			Email:       "alice@example.test",
			Username:    "alice",
			DisplayName: "Alice",
			Status:      "active",
			CreatedAt:   nowStr,
			UpdatedAt:   nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID:        h.wsID,
			UserID:    h.userID,
			CreatedAt: nowStr,
		}); err != nil {
			return err
		}
		if err := crypt.EnsureUserDEKTx(ctx, q, h.userID); err != nil {
			return err
		}
		return q.SavePreferences(ctx, sqlcgen.SavePreferencesParams{
			WorkspaceID: h.wsID,
			Document:    `{"mail_undo_send_seconds":0}`,
			UpdatedAt:   nowStr,
		})
	}); err != nil {
		t.Fatalf("seed user/workspace: %v", err)
	}
	return h
}

func (h *followUpTestHarness) syncIMAP(accountID string) {
	h.t.Helper()
	acct, err := h.store.Queries().GetMailAccountForSync(h.t.Context(), sqlcgen.GetMailAccountForSyncParams{
		WorkspaceID: h.wsID, ID: accountID,
	})
	if err != nil {
		h.t.Fatalf("GetMailAccountForSync(%s): %v", accountID, err)
	}
	creds, err := h.svc.AccountCredentials(h.t.Context(), h.wsID, h.userID, accountID)
	if err != nil {
		h.t.Fatalf("AccountCredentials(%s): %v", accountID, err)
	}
	if _, err := h.svc.runSyncAccountIMAP(h.t.Context(), acct, creds); err != nil {
		h.t.Fatalf("runSyncAccountIMAP(%s): %v", accountID, err)
	}
}

func (h *followUpTestHarness) addIMAPAccount(email string, savesSentMail bool) (*fakemail.Account, MailAccountResource) {
	h.t.Helper()
	box, err := h.fake.AddAccount(email, "secret")
	if err != nil {
		h.t.Fatalf("fake.AddAccount(%s): %v", email, err)
	}
	for _, mb := range []struct {
		name string
		attr imap.MailboxAttr
	}{
		{"Sent", imap.MailboxAttrSent},
		{"Trash", imap.MailboxAttrTrash},
		{"Junk", imap.MailboxAttrJunk},
		{"Drafts", imap.MailboxAttrDrafts},
	} {
		if err := box.CreateMailbox(mb.name, mb.attr); err != nil {
			h.t.Fatalf("CreateMailbox(%s): %v", mb.name, err)
		}
	}
	acct, err := h.svc.CreateAccount(h.t.Context(), h.wsID, h.userID, CreateAccountParams{
		Name:          "IMAP " + email,
		Email:         email,
		IMAPHost:      "imap.example.test",
		IMAPPort:      993,
		IMAPSecurity:  SecurityTLS,
		IMAPUsername:  email,
		IMAPPassword:  "secret",
		SMTPHost:      "smtp.example.test",
		SMTPPort:      465,
		SMTPSecurity:  SecurityTLS,
		SMTPUsername:  email,
		SMTPPassword:  "secret",
		SavesSentMail: &savesSentMail,
	})
	if err != nil {
		h.t.Fatalf("CreateAccount IMAP: %v", err)
	}
	h.syncIMAP(acct.ID)
	return box, acct
}

func (h *followUpTestHarness) addPOP3Account(email string) (*fakemail.Account, MailAccountResource) {
	h.t.Helper()
	box, err := h.fake.AddAccount(email, "secret")
	if err != nil {
		h.t.Fatalf("fake.AddAccount(%s): %v", email, err)
	}
	acct, err := h.svc.CreateAccount(h.t.Context(), h.wsID, h.userID, CreateAccountParams{
		Name:         "POP3 " + email,
		Email:        email,
		Provider:     "pop3",
		IMAPHost:     "pop.example.test",
		IMAPPort:     995,
		IMAPSecurity: SecurityTLS,
		IMAPUsername: email,
		IMAPPassword: "secret",
		SMTPHost:     "smtp.example.test",
		SMTPPort:     465,
		SMTPSecurity: SecurityTLS,
		SMTPUsername: email,
		SMTPPassword: "secret",
	})
	if err != nil {
		h.t.Fatalf("CreateAccount POP3: %v", err)
	}
	return box, acct
}

func (h *followUpTestHarness) waitOutboxSent(outboxID string) MailOutboxResource {
	h.t.Helper()
	for {
		out, err := h.svc.GetOutbox(h.t.Context(), h.wsID, outboxID)
		if err != nil {
			h.t.Fatalf("GetOutbox(%s): %v", outboxID, err)
		}
		if out.Status == OutboxSent {
			return out
		}
		if out.Status == OutboxFailed {
			h.t.Fatalf("outbox %s failed: %s", outboxID, out.LastError)
		}
		select {
		case <-h.jobUpdates:
		case <-h.t.Context().Done():
			h.t.Fatalf("timed out waiting for outbox %s (status=%s): %v", outboxID, out.Status, h.t.Context().Err())
		}
	}
}

func (h *followUpTestHarness) waitDueJobs(kinds ...string) {
	h.t.Helper()
	placeholders := strings.Repeat("?,", len(kinds))
	placeholders = strings.TrimSuffix(placeholders, ",")
	query := `SELECT count(*) FROM jobs WHERE workspace_id = ? AND kind IN (` + placeholders + `) AND status IN ('queued', 'running') AND run_at <= ?`
	for {
		args := make([]any, 0, len(kinds)+2)
		args = append(args, h.wsID)
		for _, k := range kinds {
			args = append(args, k)
		}
		args = append(args, db.FormatTime(h.clk.Now().UTC()))
		var n int
		if err := h.store.Reader().QueryRowContext(h.t.Context(), query, args...).Scan(&n); err != nil {
			h.t.Fatalf("count due jobs: %v", err)
		}
		if n == 0 {
			return
		}
		select {
		case <-h.jobUpdates:
		case <-h.t.Context().Done():
			h.t.Fatalf("timed out waiting for due jobs %v (remaining=%d): %v", kinds, n, h.t.Context().Err())
		}
	}
}

func (h *followUpTestHarness) waitDueEvent() FollowUpDueEvent {
	h.t.Helper()
	select {
	case ev := <-h.dueCh:
		return ev
	case <-h.t.Context().Done():
		h.t.Fatalf("timed out waiting for OnFollowUpDue event: %v", h.t.Context().Err())
		return FollowUpDueEvent{}
	}
}

func (h *followUpTestHarness) waitJobTerminal(kind string) jobs.Job {
	h.t.Helper()
	for {
		select {
		case j := <-h.jobUpdates:
			if j.Kind == kind && (j.Status == jobs.StatusSucceeded || j.Status == jobs.StatusFailed || j.Status == jobs.StatusCancelled) {
				return j
			}
		case <-h.t.Context().Done():
			h.t.Fatalf("timed out waiting for terminal %s job update: %v", kind, h.t.Context().Err())
			return jobs.Job{}
		}
	}
}

func (h *followUpTestHarness) dueEvents() []FollowUpDueEvent {
	h.dueMu.Lock()
	defer h.dueMu.Unlock()
	out := make([]FollowUpDueEvent, len(h.dueEvs))
	copy(out, h.dueEvs)
	return out
}

func TestFollowUpSpecValidationAndRemindAtMath(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	deliverAt := now.Add(24 * time.Hour)

	// Invalid shapes: neither set, both set, unknown preset.
	if _, err := normalizeFollowUpSpec(&MailFollowUpSpec{}, ErrFollowUpInvalid); !errors.Is(err, ErrFollowUpInvalid) {
		t.Fatalf("empty spec err = %v, want ErrFollowUpInvalid", err)
	}
	fixed := deliverAt.Add(time.Hour)
	if _, err := normalizeFollowUpSpec(&MailFollowUpSpec{Preset: FollowUpPreset2Days, RemindAt: &fixed}, ErrFollowUpInvalid); !errors.Is(err, ErrFollowUpInvalid) {
		t.Fatalf("both preset+remind_at err = %v, want ErrFollowUpInvalid", err)
	}
	if _, err := normalizeFollowUpSpec(&MailFollowUpSpec{Preset: "5d"}, ErrFollowUpInvalid); !errors.Is(err, ErrFollowUpInvalid) {
		t.Fatalf("unknown preset err = %v, want ErrFollowUpInvalid", err)
	}

	// Scheduled Send rejects fixed dates <= deliver_at.
	tooEarly := deliverAt.Add(-time.Minute)
	if err := validateFollowUpForDelivery(&MailFollowUpSpec{RemindAt: &tooEarly}, deliverAt, now, true); !errors.Is(err, ErrFollowUpTimeBeforeDeliverAt) {
		t.Fatalf("earlier than deliver_at err = %v, want ErrFollowUpTimeBeforeDeliverAt", err)
	}
	equalDeliver := deliverAt
	if err := validateFollowUpForDelivery(&MailFollowUpSpec{RemindAt: &equalDeliver}, deliverAt, now, true); !errors.Is(err, ErrFollowUpTimeBeforeDeliverAt) {
		t.Fatalf("equal to deliver_at err = %v, want ErrFollowUpTimeBeforeDeliverAt", err)
	}
	// Immediate send rejects fixed dates <= now.
	past := now.Add(-time.Second)
	if err := validateFollowUpForDelivery(&MailFollowUpSpec{RemindAt: &past}, now, now, false); !errors.Is(err, ErrFollowUpTimePassed) {
		t.Fatalf("past immediate err = %v, want ErrFollowUpTimePassed", err)
	}

	// Relative preset math from deliver_at.
	for preset, wantDelta := range map[string]time.Duration{
		FollowUpPreset2Days: 48 * time.Hour,
		FollowUpPreset3Days: 72 * time.Hour,
		FollowUpPreset1Week: 7 * 24 * time.Hour,
	} {
		got, err := computeFollowUpRemindAt(MailFollowUpSpec{Preset: preset}, deliverAt)
		if err != nil {
			t.Fatalf("computeFollowUpRemindAt(%s): %v", preset, err)
		}
		if !got.Equal(deliverAt.Add(wantDelta)) {
			t.Fatalf("preset %s = %s, want %s", preset, got, deliverAt.Add(wantDelta))
		}
	}
}

// TestFollowUpConcurrentBrandNewIMAPSendsAndSentResolution proves multiple
// concurrent brand-new IMAP sends can hold active follow-ups with empty
// thread_id before Sent sync, resolve thread_id + sent_message_id when Sent
// copies ingest, leave Sent completely untouched, and wake cleanly via
// mail.wake_follow_up with zero mail_accounts.version bumps.
func TestFollowUpConcurrentBrandNewIMAPSendsAndSentResolution(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	h := newFollowUpTestHarness(t, now)
	// savesSentMail=true simulates a provider (e.g., Gmail/Fastmail) that saves
	// Sent asynchronously so we can observe both brand-new follow-ups BEFORE
	// their Sent copies sync into SQLite.
	box, acct := h.addIMAPAccount("alice@example.test", true)

	var acctVersionBefore int64
	if err := h.store.Reader().QueryRowContext(t.Context(), `SELECT version FROM mail_accounts WHERE id = ?`, acct.ID).Scan(&acctVersionBefore); err != nil {
		t.Fatal(err)
	}

	sendNew := func(subject, preset string) (MailOutboxResource, string) {
		t.Helper()
		draft, err := h.svc.CreateDraft(t.Context(), h.wsID, h.userID, DraftParams{
			AccountID: acct.ID,
			To:        []MailAddress{{Address: "bob@external.test"}},
			Subject:   subject,
			BodyHTML:  "<p>Checking in on " + subject + "</p>",
			FollowUp:  &MailFollowUpSpec{Preset: preset},
		})
		if err != nil {
			t.Fatalf("CreateDraft(%s): %v", subject, err)
		}
		obx, _, err := h.svc.SendDraft(t.Context(), h.wsID, h.userID, draft.ID, draft.ETag, "")
		if err != nil {
			t.Fatalf("SendDraft(%s): %v", subject, err)
		}
		sent := h.waitOutboxSent(obx.ID)
		return sent, sent.MessageID
	}

	obx1, msgID1 := sendNew("Proposal Alpha", FollowUpPreset2Days)
	obx2, msgID2 := sendNew("Proposal Beta", FollowUpPreset3Days)

	list, err := h.svc.ListFollowUps(t.Context(), h.wsID, acct.ID)
	if err != nil {
		t.Fatalf("ListFollowUps: %v", err)
	}
	if list.DueCount != 0 || list.WaitingCount != 2 || len(list.Waiting) != 2 {
		t.Fatalf("before Sent sync list = due:%d waiting:%d, want 0/2", list.DueCount, list.WaitingCount)
	}
	byOutbox := map[string]MailFollowUpResource{}
	for _, fu := range list.Waiting {
		if fu.ThreadID != "" || fu.SentMessageID != "" {
			t.Fatalf("brand-new IMAP send before Sent sync should have empty thread_id/sent_message_id, got %+v", fu)
		}
		if fu.Subject == "" || len(fu.To) == 0 {
			t.Fatalf("expected outbox display metadata fallback before Sent sync, got %+v", fu)
		}
		byOutbox[fu.OutboxID] = fu
	}
	fu1 := byOutbox[obx1.ID]
	fu2 := byOutbox[obx2.ID]
	if fu1.RemindAt != now.Add(48*time.Hour).Format(time.RFC3339) {
		t.Fatalf("fu1.RemindAt = %s, want +48h", fu1.RemindAt)
	}
	if fu2.RemindAt != now.Add(72*time.Hour).Format(time.RFC3339) {
		t.Fatalf("fu2.RemindAt = %s, want +72h", fu2.RemindAt)
	}

	// Now deliver both Sent copies on the IMAP server and sync.
	for _, item := range []struct {
		subject, msgID string
	}{
		{"Proposal Alpha", msgID1},
		{"Proposal Beta", msgID2},
	} {
		if _, err := box.DeliverMessage("Sent", fakemail.SeedMessage{
			From:    "Alice <alice@example.test>",
			To:      []string{"bob@external.test"},
			Subject: item.subject,
			Body:    "Sent body for " + item.subject,
			Date:    now,
			Flags:   []imap.Flag{imap.FlagSeen},
			Headers: map[string]string{"Message-ID": "<" + item.msgID + ">"},
		}); err != nil {
			t.Fatalf("deliver Sent %s: %v", item.subject, err)
		}
	}
	h.syncIMAP(acct.ID)

	// Both follow-ups must now have distinct resolved thread_id and sent_message_id,
	// and both messages must remain untouched in Sent.
	got1, err := h.svc.GetFollowUp(t.Context(), h.wsID, fu1.ID)
	if err != nil {
		t.Fatal(err)
	}
	got2, err := h.svc.GetFollowUp(t.Context(), h.wsID, fu2.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got1.ThreadID == "" || got1.SentMessageID == "" || got2.ThreadID == "" || got2.SentMessageID == "" {
		t.Fatalf("expected resolved thread_id + sent_message_id after Sent sync: got1=%+v got2=%+v", got1, got2)
	}
	if got1.ThreadID == got2.ThreadID {
		t.Fatalf("distinct brand-new sends resolved to same thread_id %s", got1.ThreadID)
	}
	if sentMsgs, err := box.Messages("Sent"); err != nil || len(sentMsgs) != 2 {
		t.Fatalf("IMAP Sent count = %d (err=%v), want 2 untouched", len(sentMsgs), err)
	}

	// Advance clock by 48h -> fu1 wakes to due, fu2 remains pending, OnFollowUpDue fires,
	// and mail_accounts.version does NOT bump.
	h.clk.Advance(48 * time.Hour)
	h.mgr.Wake()
	dueEv := h.waitDueEvent()
	h.waitDueJobs(KindWakeFollowUp)

	list, err = h.svc.ListFollowUps(t.Context(), h.wsID, acct.ID)
	if err != nil {
		t.Fatal(err)
	}
	if list.DueCount != 1 || list.WaitingCount != 1 || list.Due[0].ID != fu1.ID || list.Waiting[0].ID != fu2.ID {
		t.Fatalf("after 48h wake list = %+v", list)
	}
	if dueEv.FollowUpID != fu1.ID || dueEv.ThreadID != got1.ThreadID || dueEv.SentMessageID != got1.SentMessageID {
		t.Fatalf("OnFollowUpDue event = %+v, want %s", dueEv, fu1.ID)
	}
	if evs := h.dueEvents(); len(evs) != 1 {
		t.Fatalf("OnFollowUpDue event count = %d, want 1", len(evs))
	}
	var acctVersionAfter int64
	if err := h.store.Reader().QueryRowContext(t.Context(), `SELECT version FROM mail_accounts WHERE id = ?`, acct.ID).Scan(&acctVersionAfter); err != nil {
		t.Fatal(err)
	}
	if acctVersionAfter != acctVersionBefore {
		t.Fatalf("mail_accounts.version bumped from %d to %d during follow-up lifecycle", acctVersionBefore, acctVersionAfter)
	}
}

// TestFollowUpEarlyReplyBeforeSentSyncAndFiltering verifies:
//   - reply arriving BEFORE IMAP Sent copy syncs cancels via In-Reply-To/References
//     and later Sent sync does not resurrect it
//   - drafts, Spam, Trash, Snoozed, own Sending Identity, and RFC 3834
//     auto_replied/auto_generated messages are all ignored
//   - first real non-self reply cancels active follow-up cleanly
func TestFollowUpEarlyReplyBeforeSentSyncAndFiltering(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	h := newFollowUpTestHarness(t, now)
	box, acct := h.addIMAPAccount("alice@example.test", true)

	// Add a secondary Sending Identity so we verify own Sending Identity replies are ignored.
	if _, err := h.svc.CreateIdentity(t.Context(), h.wsID, h.userID, IdentityParams{
		AccountID:   acct.ID,
		Email:       "alice+alias@example.test",
		DisplayName: "Alice Alias",
	}); err != nil {
		t.Fatalf("CreateIdentity: %v", err)
	}
	// Create Snoozed folder on fake IMAP so we can test Snoozed exclusion.
	if err := h.svc.ensureSnoozedFolder(t.Context(), h.wsID, acct.ID); err != nil {
		t.Fatalf("ensureSnoozedFolder: %v", err)
	}

	// Send A: will be cancelled by a real reply arriving BEFORE Sent copy syncs.
	draftA, err := h.svc.CreateDraft(t.Context(), h.wsID, h.userID, DraftParams{
		AccountID: acct.ID,
		To:        []MailAddress{{Address: "bob@external.test"}},
		Subject:   "Fast Reply Thread",
		BodyHTML:  "<p>Ping</p>",
		FollowUp:  &MailFollowUpSpec{Preset: FollowUpPreset2Days},
	})
	if err != nil {
		t.Fatal(err)
	}
	obxA, _, err := h.svc.SendDraft(t.Context(), h.wsID, h.userID, draftA.ID, draftA.ETag, "")
	if err != nil {
		t.Fatal(err)
	}
	sentA := h.waitOutboxSent(obxA.ID)

	// Send B: will receive ignored noise (draft, Spam, Trash, Snoozed, own identity,
	// auto_replied, auto_generated) and must STAY pending until a real reply arrives.
	draftB, err := h.svc.CreateDraft(t.Context(), h.wsID, h.userID, DraftParams{
		AccountID: acct.ID,
		To:        []MailAddress{{Address: "carol@external.test"}},
		Subject:   "Noise Filter Thread",
		BodyHTML:  "<p>Ping Carol</p>",
		FollowUp:  &MailFollowUpSpec{Preset: FollowUpPreset2Days},
	})
	if err != nil {
		t.Fatal(err)
	}
	obxB, _, err := h.svc.SendDraft(t.Context(), h.wsID, h.userID, draftB.ID, draftB.ETag, "")
	if err != nil {
		t.Fatal(err)
	}
	sentB := h.waitOutboxSent(obxB.ID)

	// Deliver Sent copy for B only (A has NOT synced to Sent yet).
	if _, err := box.DeliverMessage("Sent", fakemail.SeedMessage{
		From:    "Alice <alice@example.test>",
		To:      []string{"carol@external.test"},
		Subject: "Noise Filter Thread",
		Body:    "Ping Carol",
		Date:    now,
		Flags:   []imap.Flag{imap.FlagSeen},
		Headers: map[string]string{"Message-ID": "<" + sentB.MessageID + ">"},
	}); err != nil {
		t.Fatal(err)
	}
	h.syncIMAP(acct.ID)

	// Record follow-up IDs for A and B.
	list, err := h.svc.ListFollowUps(t.Context(), h.wsID, acct.ID)
	if err != nil {
		t.Fatal(err)
	}
	var fuA, fuB MailFollowUpResource
	for _, fu := range list.Waiting {
		if fu.OutboxID == obxA.ID {
			fuA = fu
		}
		if fu.OutboxID == obxB.ID {
			fuB = fu
		}
	}
	if fuA.ID == "" || fuB.ID == "" || fuA.ThreadID != "" || fuB.ThreadID == "" {
		t.Fatalf("unexpected initial state: fuA=%+v fuB=%+v", fuA, fuB)
	}

	replyTime := now.Add(5 * time.Minute)
	h.clk.Advance(5 * time.Minute)

	// 1. Real reply to A arrives in INBOX BEFORE A's Sent copy syncs (matched via References).
	if _, err := box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Bob <bob@external.test>",
		To:      []string{"alice@example.test"},
		Subject: "Re: Fast Reply Thread",
		Body:    "Got it, thanks!",
		Date:    replyTime,
		Headers: map[string]string{
			"Message-ID": "<bob-fast-reply@external.test>",
			"References": "<unrelated@external.test> <" + sentA.MessageID + ">",
		},
	}); err != nil {
		t.Fatal(err)
	}

	// 2. Deliver every ignored message type for B.
	ignoredForB := []struct {
		mailbox string
		msg     fakemail.SeedMessage
	}{
		{
			mailbox: "INBOX",
			msg: fakemail.SeedMessage{
				From: "Carol <carol@external.test>", To: []string{"alice@example.test"},
				Subject: "Re: Noise Filter Thread", Body: "Draft reply", Date: replyTime,
				Flags:   []imap.Flag{imap.FlagDraft},
				Headers: map[string]string{"Message-ID": "<b-draft@external.test>", "In-Reply-To": "<" + sentB.MessageID + ">"},
			},
		},
		{
			mailbox: "Junk",
			msg: fakemail.SeedMessage{
				From: "Carol <carol@external.test>", To: []string{"alice@example.test"},
				Subject: "Re: Noise Filter Thread", Body: "Spam copy", Date: replyTime,
				Headers: map[string]string{"Message-ID": "<b-spam@external.test>", "In-Reply-To": "<" + sentB.MessageID + ">"},
			},
		},
		{
			mailbox: "Trash",
			msg: fakemail.SeedMessage{
				From: "Carol <carol@external.test>", To: []string{"alice@example.test"},
				Subject: "Re: Noise Filter Thread", Body: "Trash copy", Date: replyTime,
				Headers: map[string]string{"Message-ID": "<b-trash@external.test>", "In-Reply-To": "<" + sentB.MessageID + ">"},
			},
		},
		{
			mailbox: "Snoozed",
			msg: fakemail.SeedMessage{
				From: "Carol <carol@external.test>", To: []string{"alice@example.test"},
				Subject: "Re: Noise Filter Thread", Body: "Snoozed copy", Date: replyTime,
				Headers: map[string]string{"Message-ID": "<b-snoozed@external.test>", "In-Reply-To": "<" + sentB.MessageID + ">"},
			},
		},
		{
			mailbox: "INBOX",
			msg: fakemail.SeedMessage{
				From: "Alice Alias <alice+alias@example.test>", To: []string{"carol@external.test"},
				Subject: "Re: Noise Filter Thread", Body: "Self follow-up from own identity", Date: replyTime,
				Headers: map[string]string{"Message-ID": "<b-self@example.test>", "In-Reply-To": "<" + sentB.MessageID + ">"},
			},
		},
		{
			mailbox: "INBOX",
			msg: fakemail.SeedMessage{
				From: "Carol <carol@external.test>", To: []string{"alice@example.test"},
				Subject: "Automatic reply: Noise Filter Thread", Body: "I am out of office.", Date: replyTime,
				Headers: map[string]string{
					"Message-ID":     "<b-ooo@external.test>",
					"In-Reply-To":    "<" + sentB.MessageID + ">",
					"Auto-Submitted": "auto-replied",
				},
			},
		},
		{
			mailbox: "INBOX",
			msg: fakemail.SeedMessage{
				From: "System <mailer@external.test>", To: []string{"alice@example.test"},
				Subject: "Re: Noise Filter Thread", Body: "Auto-generated ticket receipt.", Date: replyTime,
				Headers: map[string]string{
					"Message-ID":     "<b-autogen@external.test>",
					"In-Reply-To":    "<" + sentB.MessageID + ">",
					"Auto-Submitted": "auto-generated",
				},
			},
		},
	}
	for _, tc := range ignoredForB {
		if _, err := box.DeliverMessage(tc.mailbox, tc.msg); err != nil {
			t.Fatalf("deliver ignored %s: %v", tc.msg.Headers["Message-ID"], err)
		}
	}
	h.syncIMAP(acct.ID)

	gotA, err := h.svc.GetFollowUp(t.Context(), h.wsID, fuA.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotA.Status != FollowUpStatusCancelled {
		t.Fatalf("fuA status = %q, want cancelled (reply before Sent sync)", gotA.Status)
	}
	// Verify queued wake job for A was cancelled too.
	var queuedWakeA int
	if err := h.store.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM jobs WHERE workspace_id = ? AND kind = ? AND status = 'queued' AND payload_json LIKE ?`,
		h.wsID, KindWakeFollowUp, "%"+fuA.ID+"%",
	).Scan(&queuedWakeA); err != nil || queuedWakeA != 0 {
		t.Fatalf("queued wake jobs for cancelled fuA = %d (err=%v), want 0", queuedWakeA, err)
	}

	// Late Sent copy for A syncs afterward -> must NOT resurrect cancelled fuA.
	if _, err := box.DeliverMessage("Sent", fakemail.SeedMessage{
		From:    "Alice <alice@example.test>",
		To:      []string{"bob@external.test"},
		Subject: "Fast Reply Thread",
		Body:    "Ping",
		Date:    now,
		Flags:   []imap.Flag{imap.FlagSeen},
		Headers: map[string]string{"Message-ID": "<" + sentA.MessageID + ">"},
	}); err != nil {
		t.Fatal(err)
	}
	h.syncIMAP(acct.ID)
	gotA, err = h.svc.GetFollowUp(t.Context(), h.wsID, fuA.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotA.Status != FollowUpStatusCancelled {
		t.Fatalf("late Sent sync resurrected fuA: status=%q", gotA.Status)
	}

	// B must STILL be pending after all 7 ignored messages!
	gotB, err := h.svc.GetFollowUp(t.Context(), h.wsID, fuB.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotB.Status != FollowUpStatusPending {
		t.Fatalf("fuB was cancelled by ignored messages: status=%q", gotB.Status)
	}

	// 3. Now deliver a genuine non-self reply to B -> cancels B.
	if _, err := box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Carol <carol@external.test>",
		To:      []string{"alice@example.test"},
		Subject: "Re: Noise Filter Thread",
		Body:    "Real human reply from Carol!",
		Date:    replyTime.Add(time.Minute),
		Headers: map[string]string{
			"Message-ID":  "<b-real-reply@external.test>",
			"In-Reply-To": "<" + sentB.MessageID + ">",
		},
	}); err != nil {
		t.Fatal(err)
	}
	h.syncIMAP(acct.ID)
	gotB, err = h.svc.GetFollowUp(t.Context(), h.wsID, fuB.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotB.Status != FollowUpStatusCancelled {
		t.Fatalf("fuB status after real reply = %q, want cancelled", gotB.Status)
	}
}

// TestFollowUpScheduledSendUndoSendAndPOP3ImmediateLink covers:
//   - Scheduled Send deliver_at-relative preset math + fixed-date rejection
//   - Undo Send restoring follow_up_json on the reopened draft and cancelling any pending follow-up
//   - POP3 local Sent save linking thread_id & sent_message_id immediately and leaving Sent untouched
func TestFollowUpScheduledSendUndoSendAndPOP3ImmediateLink(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	h := newFollowUpTestHarness(t, now)
	_, popAcct := h.addPOP3Account("alice-pop@example.test")

	// 1. Draft with fixed follow_up before Scheduled Send deliver_at is rejected.
	deliverAt := now.Add(24 * time.Hour)
	tooEarly := deliverAt.Add(-time.Hour)
	draft1, err := h.svc.CreateDraft(t.Context(), h.wsID, h.userID, DraftParams{
		AccountID: popAcct.ID,
		To:        []MailAddress{{Address: "bob@external.test"}},
		Subject:   "Scheduled Check",
		BodyHTML:  "<p>Hi</p>",
		FollowUp:  &MailFollowUpSpec{RemindAt: &tooEarly},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := h.svc.SendDraftAt(t.Context(), h.wsID, h.userID, draft1.ID, draft1.ETag, "", &deliverAt); !errors.Is(err, ErrFollowUpTimeBeforeDeliverAt) {
		t.Fatalf("Scheduled Send with fixed date < deliver_at err = %v, want ErrFollowUpTimeBeforeDeliverAt", err)
	}

	// 2. Override with relative preset 2d on Scheduled Send -> Undo Send restores follow_up_json.
	obx1, _, err := h.svc.SendDraftWithOptions(t.Context(), h.wsID, h.userID, draft1.ID, draft1.ETag, "", SendDraftOptions{
		ScheduleAt:  &deliverAt,
		FollowUp:    &MailFollowUpSpec{Preset: FollowUpPreset2Days},
		FollowUpSet: true,
	})
	if err != nil {
		t.Fatalf("SendDraftWithOptions scheduled: %v", err)
	}
	if obx1.FollowUp == nil || obx1.FollowUp.Preset != FollowUpPreset2Days {
		t.Fatalf("scheduled outbox follow_up = %+v, want 2d", obx1.FollowUp)
	}
	reopened, err := h.svc.UndoSend(t.Context(), h.wsID, h.userID, obx1.ID)
	if err != nil {
		t.Fatalf("UndoSend: %v", err)
	}
	if reopened.FollowUp == nil || reopened.FollowUp.Preset != FollowUpPreset2Days {
		t.Fatalf("reopened draft after Undo Send follow_up = %+v, want 2d restored", reopened.FollowUp)
	}

	// 3. Re-schedule for deliverAt, advance to deliverAt so POP3 sends and saves local Sent copy.
	obx2, _, err := h.svc.SendDraftAt(t.Context(), h.wsID, h.userID, reopened.ID, reopened.ETag, "", &deliverAt)
	if err != nil {
		t.Fatalf("SendDraftAt reopened: %v", err)
	}
	// Reschedule deliverAt by +12h -> relative preset 2d shifts accordingly!
	newDeliverAt := deliverAt.Add(12 * time.Hour)
	if _, err := h.svc.RescheduleOutbox(t.Context(), h.wsID, h.userID, obx2.ID, obx2.ETag, newDeliverAt); err != nil {
		t.Fatalf("RescheduleOutbox: %v", err)
	}
	h.clk.Set(newDeliverAt)
	h.mgr.Wake()
	h.waitOutboxSent(obx2.ID)

	list, err := h.svc.ListFollowUps(t.Context(), h.wsID, popAcct.ID)
	if err != nil {
		t.Fatal(err)
	}
	if list.WaitingCount != 1 || len(list.Waiting) != 1 {
		t.Fatalf("POP3 follow-ups after scheduled send = %+v", list)
	}
	fu := list.Waiting[0]
	wantRemind := newDeliverAt.Add(48 * time.Hour).Format(time.RFC3339)
	if fu.RemindAt != wantRemind {
		t.Fatalf("POP3 scheduled relative remind_at = %s, want %s (deliver_at + 48h)", fu.RemindAt, wantRemind)
	}
	if fu.ThreadID == "" || fu.SentMessageID == "" {
		t.Fatalf("POP3 local Sent save must link thread_id + sent_message_id immediately, got %+v", fu)
	}
	// Confirm sent message sits untouched in POP3 local Sent folder.
	sentMsg, err := h.svc.GetMessage(t.Context(), h.wsID, fu.SentMessageID)
	if err != nil {
		t.Fatal(err)
	}
	if sentMsg.FollowUp == nil || sentMsg.FollowUp.ID != fu.ID {
		t.Fatalf("GetMessage.FollowUp = %+v, want %s", sentMsg.FollowUp, fu.ID)
	}
}

// TestFollowUpJWZMergeRepointingTrashCancelAndSnoozeIndependence verifies:
//   - JWZ thread merge repoints active follow-up thread_id (and resolves dual-active collision)
//   - Snooze and Follow-up run independently; a real reply cancels BOTH
//   - Trashing the sent thread cancels active follow-up
func TestFollowUpJWZMergeRepointingTrashCancelAndSnoozeIndependence(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	h := newFollowUpTestHarness(t, now)
	box, acct := h.addIMAPAccount("alice@example.test", false)

	// Part 1: JWZ merge repointing.
	// Deliver two separate messages with no shared headers yet: root and child (referencing unseen parent).
	if _, err := box.DeliverMessage("Sent", fakemail.SeedMessage{
		From:    "Alice <alice@example.test>",
		To:      []string{"bob@external.test"},
		Subject: "Merge Test",
		Body:    "Message 1",
		Date:    now.Add(-2 * time.Hour),
		Flags:   []imap.Flag{imap.FlagSeen},
		Headers: map[string]string{"Message-ID": "<merge-root@example.test>"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := box.DeliverMessage("Sent", fakemail.SeedMessage{
		From:    "Alice <alice@example.test>",
		To:      []string{"bob@external.test"},
		Subject: "Re: Merge Test",
		Body:    "Message 3 (later child)",
		Date:    now.Add(-time.Hour),
		Flags:   []imap.Flag{imap.FlagSeen},
		Headers: map[string]string{
			"Message-ID":  "<merge-leaf@example.test>",
			"In-Reply-To": "<merge-mid@example.test>",
		},
	}); err != nil {
		t.Fatal(err)
	}
	h.syncIMAP(acct.ID)

	folders, err := h.svc.ListFolders(t.Context(), h.wsID, acct.ID)
	if err != nil {
		t.Fatal(err)
	}
	var sentFolderID, inboxFolderID string
	for _, f := range folders {
		if f.Role == RoleSent {
			sentFolderID = f.ID
		}
		if f.Role == RoleInbox {
			inboxFolderID = f.ID
		}
	}
	sentPage, err := h.svc.ListMessages(t.Context(), h.wsID, ListMessagesParams{AccountID: acct.ID, FolderID: sentFolderID, Limit: 20})
	if err != nil {
		t.Fatal(err)
	}
	var rootMsg, leafMsg MailMessageSummary
	for _, m := range sentPage.Items {
		if m.Subject == "Merge Test" {
			rootMsg = m
		}
		if m.Subject == "Re: Merge Test" {
			leafMsg = m
		}
	}
	if rootMsg.ThreadID == "" || leafMsg.ThreadID == "" || rootMsg.ThreadID == leafMsg.ThreadID {
		t.Fatalf("expected two distinct pre-merge threads: root=%s leaf=%s", rootMsg.ThreadID, leafMsg.ThreadID)
	}

	// Arm follow-up on leafMsg's thread.
	fuMerge, err := h.svc.CreateFollowUp(t.Context(), h.wsID, h.userID, CreateFollowUpParams{
		MessageID: leafMsg.ID,
		RemindAt:  now.Add(48 * time.Hour),
	})
	if err != nil {
		t.Fatalf("CreateFollowUp on leafMsg: %v", err)
	}

	// Now deliver the bridge message (<merge-mid@example.test> replying to <merge-root@example.test>) in Sent
	// so JWZ merges leafMsg's thread and rootMsg's thread into one canonical thread.
	if _, err := box.DeliverMessage("Sent", fakemail.SeedMessage{
		From:    "Alice <alice@example.test>",
		To:      []string{"bob@external.test"},
		Subject: "Re: Merge Test",
		Body:    "Bridge message",
		Date:    now.Add(-90 * time.Minute),
		Flags:   []imap.Flag{imap.FlagSeen},
		Headers: map[string]string{
			"Message-ID":  "<merge-mid@example.test>",
			"In-Reply-To": "<merge-root@example.test>",
		},
	}); err != nil {
		t.Fatal(err)
	}
	h.syncIMAP(acct.ID)
	leafAfter, err := h.svc.GetMessage(t.Context(), h.wsID, leafMsg.ID)
	if err != nil {
		t.Fatal(err)
	}
	fuMergeAfter, err := h.svc.GetFollowUp(t.Context(), h.wsID, fuMerge.ID)
	if err != nil {
		t.Fatal(err)
	}
	if fuMergeAfter.ThreadID != leafAfter.ThreadID {
		t.Fatalf("JWZ merge did not repoint follow-up thread_id: got %s, want %s", fuMergeAfter.ThreadID, leafAfter.ThreadID)
	}
	conv, err := h.svc.GetConversation(t.Context(), h.wsID, leafAfter.ThreadID, false)
	if err != nil {
		t.Fatal(err)
	}
	if conv.FollowUp == nil || conv.FollowUp.ID != fuMerge.ID {
		t.Fatalf("GetConversation.FollowUp after JWZ merge = %+v, want %s", conv.FollowUp, fuMerge.ID)
	}

	// Trash the merged thread -> cancels fuMerge!
	if _, err := h.svc.ActOnMessages(t.Context(), h.wsID, h.userID, MessageActionParams{
		Action:          ActionTrash,
		ConversationIDs: []string{leafAfter.ThreadID},
		FolderID:        sentFolderID,
	}); err != nil {
		t.Fatalf("ActOnMessages ActionTrash: %v", err)
	}
	fuMergeAfterTrash, err := h.svc.GetFollowUp(t.Context(), h.wsID, fuMerge.ID)
	if err != nil {
		t.Fatal(err)
	}
	if fuMergeAfterTrash.Status != FollowUpStatusCancelled {
		t.Fatalf("fuMerge status after Trash = %q, want cancelled", fuMergeAfterTrash.Status)
	}

	// Part 2: Snooze independence + real reply cancels BOTH.
	if _, err := box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Samira <samira@external.test>",
		To:      []string{"alice@example.test"},
		Subject: "Dual Snooze FollowUp",
		Body:    "Initial question",
		Date:    now.Add(-10 * time.Minute),
		Headers: map[string]string{"Message-ID": "<dual-1@external.test>"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := box.DeliverMessage("Sent", fakemail.SeedMessage{
		From:    "Alice <alice@example.test>",
		To:      []string{"samira@external.test"},
		Subject: "Re: Dual Snooze FollowUp",
		Body:    "My reply waiting on answer",
		Date:    now.Add(-5 * time.Minute),
		Flags:   []imap.Flag{imap.FlagSeen},
		Headers: map[string]string{
			"Message-ID":  "<dual-2@example.test>",
			"In-Reply-To": "<dual-1@external.test>",
		},
	}); err != nil {
		t.Fatal(err)
	}
	h.syncIMAP(acct.ID)
	inboxPage, err := h.svc.ListMessages(t.Context(), h.wsID, ListMessagesParams{AccountID: acct.ID, FolderID: inboxFolderID, Limit: 20})
	if err != nil {
		t.Fatal(err)
	}
	var dualInboxMsg MailMessageSummary
	for _, m := range inboxPage.Items {
		if m.Subject == "Dual Snooze FollowUp" {
			dualInboxMsg = m
		}
	}
	sentPage, err = h.svc.ListMessages(t.Context(), h.wsID, ListMessagesParams{AccountID: acct.ID, FolderID: sentFolderID, Limit: 20})
	if err != nil {
		t.Fatal(err)
	}
	var dualSentMsg MailMessageSummary
	for _, m := range sentPage.Items {
		if m.Subject == "Re: Dual Snooze FollowUp" {
			dualSentMsg = m
		}
	}
	if dualInboxMsg.ThreadID == "" || dualInboxMsg.ThreadID != dualSentMsg.ThreadID {
		t.Fatalf("expected shared thread for dual snooze/follow-up: inbox=%s sent=%s", dualInboxMsg.ThreadID, dualSentMsg.ThreadID)
	}

	// Arm Follow-up AND Snooze on the same conversation.
	fuDual, err := h.svc.CreateFollowUp(t.Context(), h.wsID, h.userID, CreateFollowUpParams{
		MessageID: dualSentMsg.ID,
		RemindAt:  now.Add(72 * time.Hour),
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.Snooze(t.Context(), h.wsID, h.userID, SnoozeParams{
		ConversationIDs: []string{dualInboxMsg.ThreadID},
		FolderID:        inboxFolderID,
		WakeAt:          now.Add(24 * time.Hour),
	}); err != nil {
		t.Fatalf("Snooze: %v", err)
	}
	h.waitDueJobs(KindMoveMessages)

	// Snoozing must NOT cancel the follow-up.
	gotDual, err := h.svc.GetFollowUp(t.Context(), h.wsID, fuDual.ID)
	if err != nil || gotDual.Status != FollowUpStatusPending {
		t.Fatalf("Snoozing affected follow-up: got=%+v err=%v", gotDual, err)
	}

	// Now a real reply arrives from Samira -> cancels BOTH Snooze AND Follow-up!
	h.clk.Advance(time.Minute)
	if _, err := box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Samira <samira@external.test>",
		To:      []string{"alice@example.test"},
		Subject: "Re: Dual Snooze FollowUp",
		Body:    "Here is my answer!",
		Date:    h.clk.Now().UTC(),
		Headers: map[string]string{
			"Message-ID":  "<dual-3@external.test>",
			"In-Reply-To": "<dual-2@example.test>",
		},
	}); err != nil {
		t.Fatal(err)
	}
	h.syncIMAP(acct.ID)
	h.waitDueJobs(KindWakeSnooze, KindMoveMessages)

	gotDual, err = h.svc.GetFollowUp(t.Context(), h.wsID, fuDual.ID)
	if err != nil || gotDual.Status != FollowUpStatusCancelled {
		t.Fatalf("real reply did not cancel follow-up: got=%+v err=%v", gotDual, err)
	}
	if _, err := h.store.Queries().GetMailSnoozeByThread(t.Context(), sqlcgen.GetMailSnoozeByThreadParams{
		WorkspaceID: h.wsID, ThreadID: dualInboxMsg.ThreadID,
	}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("real reply did not wake/clear snooze: err=%v", err)
	}
}

// TestFollowUpAccountRemovalCancelsQueuedAndMidRunWakeJobs proves both:
//   - queued mail.wake_follow_up jobs are cancelled atomically on account removal
//   - a mail.wake_follow_up job executing when the account is removed mid-run exits quietly
func TestFollowUpAccountRemovalCancelsQueuedAndMidRunWakeJobs(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	h := newFollowUpTestHarness(t, now)
	_, acct1 := h.addPOP3Account("alice-rem1@example.test")
	_, acct2 := h.addPOP3Account("alice-rem2@example.test")

	// Send one message with follow-up on acct1 (queued future wake) and one on acct2 (mid-run removal).
	sendFollowUp := func(acctID, subj string) MailFollowUpResource {
		t.Helper()
		draft, err := h.svc.CreateDraft(t.Context(), h.wsID, h.userID, DraftParams{
			AccountID: acctID,
			To:        []MailAddress{{Address: "bob@external.test"}},
			Subject:   subj,
			BodyHTML:  "<p>Hi</p>",
			FollowUp:  &MailFollowUpSpec{Preset: FollowUpPreset2Days},
		})
		if err != nil {
			t.Fatal(err)
		}
		obx, _, err := h.svc.SendDraft(t.Context(), h.wsID, h.userID, draft.ID, draft.ETag, "")
		if err != nil {
			t.Fatal(err)
		}
		h.waitOutboxSent(obx.ID)
		list, err := h.svc.ListFollowUps(t.Context(), h.wsID, acctID)
		if err != nil || len(list.Waiting) != 1 {
			t.Fatalf("expected 1 waiting follow-up for %s, got %+v err=%v", acctID, list, err)
		}
		return list.Waiting[0]
	}

	fu1 := sendFollowUp(acct1.ID, "Queued Account Removal")
	fu2 := sendFollowUp(acct2.ID, "Mid-Run Account Removal")

	// 1. Removing acct1 cancels its queued mail.wake_follow_up job without touching acct2's job.
	if err := h.svc.DeleteAccount(t.Context(), h.wsID, h.userID, acct1.ID, ""); err != nil {
		t.Fatalf("RemoveAccount(acct1): %v", err)
	}
	var queued1, queued2 int
	if err := h.store.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM jobs WHERE workspace_id = ? AND kind = ? AND status = 'queued' AND payload_json LIKE ?`,
		h.wsID, KindWakeFollowUp, "%"+fu1.ID+"%",
	).Scan(&queued1); err != nil || queued1 != 0 {
		t.Fatalf("acct1 queued wake jobs after removal = %d (err=%v), want 0", queued1, err)
	}
	if err := h.store.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM jobs WHERE workspace_id = ? AND kind = ? AND status = 'queued' AND payload_json LIKE ?`,
		h.wsID, KindWakeFollowUp, "%"+fu2.ID+"%",
	).Scan(&queued2); err != nil || queued2 != 1 {
		t.Fatalf("acct2 queued wake jobs after acct1 removal = %d (err=%v), want 1", queued2, err)
	}

	// 2. Mid-run removal during mail.wake_follow_up exits quietly with zero OnFollowUpDue calls and zero failed jobs.
	entered := make(chan struct{})
	release := make(chan struct{})
	h.svc.mu.Lock()
	h.svc.beforeWakeFollowUp = func(_ context.Context, _, followUpID, _ string) error {
		if followUpID == fu2.ID {
			close(entered)
			<-release
		}
		return nil
	}
	h.svc.mu.Unlock()

	h.clk.Advance(48 * time.Hour)
	h.mgr.Wake()
	select {
	case <-entered:
	case <-t.Context().Done():
		t.Fatalf("timed out waiting for mail.wake_follow_up to enter hook: %v", t.Context().Err())
	}

	if err := h.svc.DeleteAccount(t.Context(), h.wsID, h.userID, acct2.ID, ""); err != nil {
		t.Fatalf("DeleteAccount(acct2) mid-run: %v", err)
	}
	close(release)
	// Wait for the job manager's post-handler callback so runWakeFollowUpJob has
	// completely returned (including any post-commit emitFollowUpDue path) before asserting.
	termJob := h.waitJobTerminal(KindWakeFollowUp)
	if termJob.Status == jobs.StatusFailed {
		t.Fatalf("mid-run removed wake job failed: %+v", termJob)
	}

	if evs := h.dueEvents(); len(evs) != 0 {
		t.Fatalf("removed account fired OnFollowUpDue: %+v", evs)
	}
	var failedCount int
	if err := h.store.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM jobs WHERE workspace_id = ? AND kind = ? AND status = 'failed'`,
		h.wsID, KindWakeFollowUp,
	).Scan(&failedCount); err != nil || failedCount != 0 {
		t.Fatalf("failed mail.wake_follow_up jobs = %d (err=%v), want 0", failedCount, err)
	}
}

// TestFollowUpTrashEmptyAndExternalArchiveScope verifies:
//   - emptying Trash containing an old message from a tracked thread keeps the live follow-up active
//   - trashing a single unrelated inbound message in a tracked thread keeps the follow-up active
//   - an external IMAP move of the sent copy from Sent to Archive preserves the follow-up (relinking sent_message_id)
//   - trashing the tracked sent message itself cancels the follow-up
func TestFollowUpTrashEmptyAndExternalArchiveScope(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	h := newFollowUpTestHarness(t, now)
	box, acct := h.addIMAPAccount("alice@example.test", false)
	if err := box.CreateMailbox("Archive", imap.MailboxAttrArchive); err != nil {
		t.Fatalf("CreateMailbox(Archive): %v", err)
	}

	if _, err := box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Samira <samira@external.test>",
		To:      []string{"alice@example.test"},
		Subject: "Scoped Trash Thread",
		Body:    "Inbound note",
		Date:    now.Add(-20 * time.Minute),
		Headers: map[string]string{"Message-ID": "<scope-in@external.test>"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := box.DeliverMessage("Trash", fakemail.SeedMessage{
		From:    "Samira <samira@external.test>",
		To:      []string{"alice@example.test"},
		Subject: "Re: Scoped Trash Thread",
		Body:    "Old trashed note in same thread",
		Date:    now.Add(-15 * time.Minute),
		Headers: map[string]string{
			"Message-ID":  "<scope-old-trash@external.test>",
			"In-Reply-To": "<scope-in@external.test>",
		},
	}); err != nil {
		t.Fatal(err)
	}
	sentUID, err := box.DeliverMessage("Sent", fakemail.SeedMessage{
		From:    "Alice <alice@example.test>",
		To:      []string{"samira@external.test"},
		Subject: "Re: Scoped Trash Thread",
		Body:    "My tracked sent reply",
		Date:    now.Add(-5 * time.Minute),
		Flags:   []imap.Flag{imap.FlagSeen},
		Headers: map[string]string{
			"Message-ID":  "<scope-sent@example.test>",
			"In-Reply-To": "<scope-in@external.test>",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	h.syncIMAP(acct.ID)

	folders, err := h.svc.ListFolders(t.Context(), h.wsID, acct.ID)
	if err != nil {
		t.Fatal(err)
	}
	var inboxID, sentID, trashID string
	for _, f := range folders {
		switch f.Role {
		case RoleInbox:
			inboxID = f.ID
		case RoleSent:
			sentID = f.ID
		case RoleTrash:
			trashID = f.ID
		}
	}
	inboxPage, err := h.svc.ListMessages(t.Context(), h.wsID, ListMessagesParams{AccountID: acct.ID, FolderID: inboxID, Limit: 20})
	if err != nil || len(inboxPage.Items) != 1 {
		t.Fatalf("inboxPage = %+v err=%v", inboxPage, err)
	}
	sentPage, err := h.svc.ListMessages(t.Context(), h.wsID, ListMessagesParams{AccountID: acct.ID, FolderID: sentID, Limit: 20})
	if err != nil || len(sentPage.Items) != 1 {
		t.Fatalf("sentPage = %+v err=%v", sentPage, err)
	}
	inboundMsg := inboxPage.Items[0]
	sentMsg := sentPage.Items[0]

	fu, err := h.svc.CreateFollowUp(t.Context(), h.wsID, h.userID, CreateFollowUpParams{
		MessageID: sentMsg.ID,
		RemindAt:  now.Add(48 * time.Hour),
	})
	if err != nil {
		t.Fatalf("CreateFollowUp: %v", err)
	}

	// 1. Emptying Trash (which has an old message from the same thread) MUST NOT cancel the live follow-up.
	if _, err := h.svc.EmptyFolder(t.Context(), h.wsID, h.userID, trashID); err != nil {
		t.Fatalf("EmptyFolder(Trash): %v", err)
	}
	got, err := h.svc.GetFollowUp(t.Context(), h.wsID, fu.ID)
	if err != nil || got.Status != FollowUpStatusPending {
		t.Fatalf("EmptyFolder(Trash) cancelled live follow-up: got=%+v err=%v", got, err)
	}

	// 2. Trashing ONLY the single inbound message MUST NOT cancel the follow-up while Sent copy is intact.
	if _, err := h.svc.ActOnMessages(t.Context(), h.wsID, h.userID, MessageActionParams{
		Action:     ActionTrash,
		MessageIDs: []string{inboundMsg.ID},
	}); err != nil {
		t.Fatalf("ActOnMessages(ActionTrash inbound): %v", err)
	}
	got, err = h.svc.GetFollowUp(t.Context(), h.wsID, fu.ID)
	if err != nil || got.Status != FollowUpStatusPending {
		t.Fatalf("trashing single inbound message cancelled follow-up: got=%+v err=%v", got, err)
	}

	// 3. External IMAP move of the sent message from Sent -> Archive MUST keep the follow-up active
	//    and relink sent_message_id to the live Archive copy.
	if _, err := box.Move("Sent", "Archive", sentUID); err != nil {
		t.Fatalf("box.Move Sent->Archive: %v", err)
	}
	h.syncIMAP(acct.ID)
	got, err = h.svc.GetFollowUp(t.Context(), h.wsID, fu.ID)
	if err != nil || got.Status != FollowUpStatusPending || got.SentMessageID == "" {
		t.Fatalf("external IMAP move Sent->Archive cancelled follow-up: got=%+v err=%v", got, err)
	}

	// 4. Trashing the tracked sent message itself DOES cancel the follow-up.
	if _, err := h.svc.ActOnMessages(t.Context(), h.wsID, h.userID, MessageActionParams{
		Action:     ActionTrash,
		MessageIDs: []string{got.SentMessageID},
	}); err != nil {
		t.Fatalf("ActOnMessages(ActionTrash tracked sent msg): %v", err)
	}
	got, err = h.svc.GetFollowUp(t.Context(), h.wsID, fu.ID)
	if err != nil || got.Status != FollowUpStatusCancelled {
		t.Fatalf("trashing tracked sent message did not cancel follow-up: got=%+v err=%v", got, err)
	}
}

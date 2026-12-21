package pushcoord

import (
	"context"
	"database/sql"
	"encoding/base64"
	"errors"
	"slices"
	"sync"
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
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/webpush"
)

type recordedEnqueue struct {
	WorkspaceID string
	Ref         webpush.NotificationRef
	TargetIDs   []string
	DedupeKey   string
}

type fakeTransport struct {
	mu           sync.Mutex
	name         string
	enabled      bool
	targets      map[string][]Target // workspaceID -> targets
	activeDedupe map[string]bool     // workspaceID|targetID|dedupeKey -> active
	enqueued     []recordedEnqueue
	enqueueErr   error
}

func newFakeTransport(name string, enabled bool) *fakeTransport {
	return &fakeTransport{
		name:         name,
		enabled:      enabled,
		targets:      make(map[string][]Target),
		activeDedupe: make(map[string]bool),
	}
}

func (f *fakeTransport) Name() string { return f.name }

func (f *fakeTransport) Enabled() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.enabled
}

func (f *fakeTransport) setEnabled(v bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.enabled = v
}

func (f *fakeTransport) addTarget(workspaceID string, tgt Target) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.targets[workspaceID] = append(f.targets[workspaceID], tgt)
}

func (f *fakeTransport) ListWorkspacesWithTargets(_ context.Context) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	ws := make([]string, 0, len(f.targets))
	for wsID, list := range f.targets {
		if len(list) > 0 {
			ws = append(ws, wsID)
		}
	}
	slices.Sort(ws)
	return ws, nil
}

func (f *fakeTransport) ListTargetsTx(_ context.Context, _ *sqlcgen.Queries, workspaceID string) ([]Target, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	list := f.targets[workspaceID]
	out := make([]Target, len(list))
	copy(out, list)
	return out, nil
}

func (f *fakeTransport) FilterNewTargetsTx(_ context.Context, _ *sqlcgen.Queries, workspaceID string, targets []Target, dedupeKey string) ([]Target, error) {
	if dedupeKey == "" {
		return targets, nil
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]Target, 0, len(targets))
	for _, tgt := range targets {
		if f.activeDedupe[workspaceID+"|"+tgt.ID+"|"+dedupeKey] {
			continue
		}
		out = append(out, tgt)
	}
	return out, nil
}

func (f *fakeTransport) EnqueueTx(_ context.Context, _ *sqlcgen.Queries, in EnqueueInput) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.enqueueErr != nil {
		return 0, f.enqueueErr
	}
	cp := make([]string, len(in.TargetIDs))
	copy(cp, in.TargetIDs)
	f.enqueued = append(f.enqueued, recordedEnqueue{
		WorkspaceID: in.WorkspaceID,
		Ref:         in.Ref,
		TargetIDs:   cp,
		DedupeKey:   in.DedupeKey,
	})
	if in.DedupeKey != "" {
		for _, tid := range in.TargetIDs {
			f.activeDedupe[in.WorkspaceID+"|"+tid+"|"+in.DedupeKey] = true
		}
	}
	return len(in.TargetIDs), nil
}

func (f *fakeTransport) snapshotEnqueued() []recordedEnqueue {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]recordedEnqueue, len(f.enqueued))
	copy(out, f.enqueued)
	return out
}

func seedTestWorkspace(t *testing.T, store *db.Store, now time.Time, slug string) (userID, wsID string) {
	t.Helper()
	ctx := t.Context()
	userID = id.MustNew(id.PrefixUser)
	wsID = "ws_" + userID
	nowStr := db.FormatTime(now.UTC())
	if _, err := store.Writer().ExecContext(ctx,
		`INSERT INTO users (id, email, username, display_name, is_admin, status, storage_slug, created_at, updated_at)
		 VALUES (?, ?, ?, ?, 0, 'active', ?, ?, ?)`,
		userID, slug+"@example.test", slug, slug, slug, nowStr, nowStr,
	); err != nil {
		t.Fatalf("insert user %s: %v", slug, err)
	}
	if _, err := store.Writer().ExecContext(ctx,
		`INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, ?)`,
		wsID, userID, nowStr,
	); err != nil {
		t.Fatalf("insert workspace %s: %v", slug, err)
	}
	return userID, wsID
}

func newTestWebPushService(t *testing.T, store *db.Store, fc *clock.FakeClock, enabled *bool) (*webpush.Service, *jobs.Manager) {
	t.Helper()
	masterKey := make([]byte, crypto.KeySize)
	ring, err := crypto.ParseKeyRing("k1:" + base64.StdEncoding.EncodeToString(masterKey))
	if err != nil {
		t.Fatalf("crypto.ParseKeyRing: %v", err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, fc)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(cryptoSvc.Close)

	mgr, err := jobs.NewManager(jobs.Options{Store: store, Clock: fc})
	if err != nil {
		t.Fatalf("jobs.NewManager: %v", err)
	}
	svc, err := webpush.NewService(webpush.Options{
		Store:  store,
		Crypto: cryptoSvc,
		Jobs:   mgr,
		Config: func() *config.Config { return &config.Config{WebPushEnabled: *enabled} },
		Clock:  fc,
	})
	if err != nil {
		t.Fatalf("webpush.NewService: %v", err)
	}
	t.Cleanup(svc.Close)
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatalf("webpush.RegisterJobs: %v", err)
	}
	return svc, mgr
}

func insertTestWebPushSub(t *testing.T, store *db.Store, userID, wsID, tz string, createdAt time.Time, suffix string) string {
	t.Helper()
	subID := id.MustNew(id.PrefixPushSub)
	if _, err := store.WriteQueries().InsertPushSubscription(t.Context(), sqlcgen.InsertPushSubscriptionParams{
		ID:          subID,
		UserID:      userID,
		WorkspaceID: wsID,
		SessionID:   "ses_" + suffix,
		Endpoint:    "https://fcm.googleapis.com/fcm/send/" + suffix,
		KeysCipher:  "{}",
		DeviceLabel: "Browser " + suffix,
		Timezone:    tz,
		CreatedAt:   db.FormatTime(createdAt.UTC()),
	}); err != nil {
		t.Fatalf("InsertPushSubscription: %v", err)
	}
	return subID
}

func TestOnNewMailEnforcesBatchCapAndSharesRefAcrossTransports(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	start := time.Date(2027, 4, 1, 10, 0, 0, 0, time.UTC)
	fc := clock.NewFake(start)
	store := dbtest.Open(t, db.OpenOptions{})
	defer store.Close()

	aliceUser, aliceWS := seedTestWorkspace(t, store, start, "alice")
	bobUser, bobWS := seedTestWorkspace(t, store, start, "bob")

	webEnabled := true
	wpSvc, _ := newTestWebPushService(t, store, fc, &webEnabled)
	insertTestWebPushSub(t, store, aliceUser, aliceWS, "UTC", start, "alice-browser")
	insertTestWebPushSub(t, store, bobUser, bobWS, "UTC", start, "bob-browser")

	mobile := newFakeTransport("mobilepush", true)
	mobile.addTarget(aliceWS, Target{ID: "mpd_alice_1", UserID: aliceUser, Timezone: "America/Los_Angeles", CreatedAt: db.FormatTime(start)})
	mobile.addTarget(bobWS, Target{ID: "mpd_bob_1", UserID: bobUser, Timezone: "UTC", CreatedAt: db.FormatTime(start)})

	coord, err := NewCoordinator(Options{
		Store: store,
		Clock: fc,
		Transports: []Transport{
			NewWebPushTransport(wpSvc),
			mobile,
		},
		Preferences: func(_ context.Context, wsID string) (WorkspacePreferences, error) {
			return WorkspacePreferences{
				MailNotifications: wsID == aliceWS, // Bob has mail notifications OFF
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewCoordinator: %v", err)
	}
	defer coord.Close()

	// Send 5 new mail messages (with a duplicate) for Alice and 1 for Bob.
	msgs := make([]string, 5)
	for i := range msgs {
		msgs[i] = id.MustNew(id.PrefixMessage)
	}
	arrivals := []NewMailArrival{
		{WorkspaceID: aliceWS, MessageID: msgs[0]},
		{WorkspaceID: aliceWS, MessageID: msgs[1]},
		{WorkspaceID: aliceWS, MessageID: msgs[2]},
		{WorkspaceID: aliceWS, MessageID: msgs[2]}, // duplicate collapsed
		{WorkspaceID: aliceWS, MessageID: msgs[3]},
		{WorkspaceID: aliceWS, MessageID: msgs[4]},
		{WorkspaceID: bobWS, MessageID: id.MustNew(id.PrefixMessage)},
	}
	coord.OnNewMail(ctx, arrivals)

	// MaxMailPushesPerBatch = 3: only msgs[2], msgs[3], msgs[4] should be queued.
	mobileReqs := mobile.snapshotEnqueued()
	if len(mobileReqs) != MaxMailPushesPerBatch {
		t.Fatalf("mobile enqueued = %d, want %d", len(mobileReqs), MaxMailPushesPerBatch)
	}
	for i, wantMsg := range msgs[2:] {
		if mobileReqs[i].Ref.ResourceID != wantMsg {
			t.Fatalf("mobile[%d] resource = %q, want %q", i, mobileReqs[i].Ref.ResourceID, wantMsg)
		}
		if err := wire.ValidateReference(mobileReqs[i].Ref.Reference); err != nil {
			t.Fatalf("invalid reference: %v", err)
		}
		if err := wire.ValidateCollapseID(mobileReqs[i].Ref.CollapseID); err != nil {
			t.Fatalf("invalid collapse_id: %v", err)
		}
	}

	// Verify Web Push queued 3 jobs with the EXACT SAME references and collapse_ids,
	// and only 3 total push_notification_refs rows exist (one shared per message).
	var refCount int
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM push_notification_refs`).Scan(&refCount); err != nil {
		t.Fatalf("count push_notification_refs: %v", err)
	}
	if refCount != MaxMailPushesPerBatch {
		t.Fatalf("push_notification_refs count = %d, want %d", refCount, MaxMailPushesPerBatch)
	}

	rows, err := store.Reader().QueryContext(ctx, `SELECT payload_json FROM jobs WHERE kind = ? ORDER BY id ASC`, webpush.JobKindDeliverPush)
	if err != nil {
		t.Fatalf("query webpush jobs: %v", err)
	}
	defer rows.Close()
	var webJobCount int
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err != nil {
			t.Fatal(err)
		}
		// Match each webpush job's reference & collapse_id to mobile's shared Ref.
		if webJobCount >= len(mobileReqs) {
			t.Fatalf("more webpush jobs than expected")
		}
		wantRef := mobileReqs[webJobCount].Ref.Reference
		wantCollapse := mobileReqs[webJobCount].Ref.CollapseID
		if !containsAll(raw, wantRef, wantCollapse) {
			t.Fatalf("webpush job[%d] payload %s missing shared ref=%q collapse=%q", webJobCount, raw, wantRef, wantCollapse)
		}
		webJobCount++
	}
	if webJobCount != MaxMailPushesPerBatch {
		t.Fatalf("webpush deliver job count = %d, want %d", webJobCount, MaxMailPushesPerBatch)
	}

	// Re-sending the same 3 messages while active dedupe keys exist allocates ZERO orphan refs.
	coord.OnNewMail(ctx, arrivals[2:6])
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM push_notification_refs`).Scan(&refCount); err != nil {
		t.Fatalf("re-count push_notification_refs: %v", err)
	}
	if refCount != MaxMailPushesPerBatch {
		t.Fatalf("push_notification_refs after duplicate = %d, want %d", refCount, MaxMailPushesPerBatch)
	}

	// Disable Web Push while keeping Mobile Push ON: new mail still notifies mobile.
	webEnabled = false
	msg6 := id.MustNew(id.PrefixMessage)
	coord.OnNewMail(ctx, []NewMailArrival{{WorkspaceID: aliceWS, MessageID: msg6}})
	mobileReqs = mobile.snapshotEnqueued()
	if len(mobileReqs) != MaxMailPushesPerBatch+1 || mobileReqs[MaxMailPushesPerBatch].Ref.ResourceID != msg6 {
		t.Fatalf("expected mobile push when web push is off, got %+v", mobileReqs)
	}
	var finalWebJobs int
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM jobs WHERE kind = ?`, webpush.JobKindDeliverPush).Scan(&finalWebJobs); err != nil {
		t.Fatal(err)
	}
	if finalWebJobs != MaxMailPushesPerBatch {
		t.Fatalf("webpush jobs increased while disabled: got %d want %d", finalWebJobs, MaxMailPushesPerBatch)
	}
}

func TestOnFollowUpDueWorksWithMobileOnlyAndStampsNotifiedAt(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	start := time.Date(2027, 4, 2, 9, 0, 0, 0, time.UTC)
	nowStr := db.FormatTime(start)
	fc := clock.NewFake(start)
	store := dbtest.Open(t, db.OpenOptions{})
	defer store.Close()

	aliceUser, aliceWS := seedTestWorkspace(t, store, start, "alice-fu")
	acctID := id.MustNew(id.PrefixMailAccount)
	inboxID := id.MustNew(id.PrefixMailFolder)
	msgID := id.MustNew(id.PrefixMessage)
	threadID := id.MustNew(id.PrefixThread)
	fuID := id.MustNew(id.PrefixMailFollowUp)

	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.CreateMailAccount(ctx, sqlcgen.CreateMailAccountParams{
			ID: acctID, WorkspaceID: aliceWS, Name: "Mail", Email: "alice@example.test",
			Color: "#3b82f6", Provider: "imap", Protocol: "imap", AuthKind: "password",
			ImapHost: "imap.example.test", ImapPort: 993, ImapSecurity: "tls", ImapUsername: "alice",
			SmtpHost: "smtp.example.test", SmtpPort: 465, SmtpSecurity: "tls", SmtpUsername: "alice",
			CredentialCipher: "enc", State: "ready", CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.UpsertMailFolder(ctx, sqlcgen.UpsertMailFolderParams{
			ID: inboxID, WorkspaceID: aliceWS, MailAccountID: acctID,
			ImapName: "INBOX", DisplayName: "Inbox", Delimiter: "/", Role: "inbox",
			LastSyncedAt: nowStr, CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.UpsertMailMessage(ctx, sqlcgen.UpsertMailMessageParams{
			ID: msgID, WorkspaceID: aliceWS, MailAccountID: acctID, FolderID: inboxID,
			Uidvalidity: 1, Uid: 1, ThreadID: threadID, MessageIDHeader: "<fu1@example.test>",
			Subject: "Follow up", FromName: "Alice", FromAddress: "alice@example.test",
			FromJson: "[]", ToJson: "[]", CcJson: "[]", BccJson: "[]",
			ReplyToJson: "[]", ReferencesJson: "[]", FlagsJson: "[]",
			BodyStructureJson: "{}", AttachmentsJson: "[]",
			SentAt: nowStr, ReceivedAt: nowStr, CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		_, err := q.CreateMailFollowUp(ctx, sqlcgen.CreateMailFollowUpParams{
			ID: fuID, WorkspaceID: aliceWS, MailAccountID: acctID,
			ThreadID: threadID, SentMessageID: msgID, MessageIDHeader: "<fu1@example.test>",
			RemindAt: nowStr, Status: "due", CreatedAt: nowStr, UpdatedAt: nowStr,
		})
		return err
	}); err != nil {
		t.Fatalf("seed follow-up: %v", err)
	}

	// Web Push OFF, Mobile Push ON.
	webEnabled := false
	wpSvc, _ := newTestWebPushService(t, store, fc, &webEnabled)
	mobile := newFakeTransport("mobilepush", true)
	mobile.addTarget(aliceWS, Target{ID: "mpd_alice_fu", UserID: aliceUser, Timezone: "UTC", CreatedAt: nowStr})

	coord, err := NewCoordinator(Options{
		Store: store,
		Clock: fc,
		Transports: []Transport{
			NewWebPushTransport(wpSvc),
			mobile,
		},
		Preferences: func(_ context.Context, _ string) (WorkspacePreferences, error) {
			return WorkspacePreferences{
				MailNotifications:         false,
				MailFollowUpNotifications: true,
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewCoordinator: %v", err)
	}
	defer coord.Close()

	coord.OnFollowUpDue(ctx, FollowUpDueEvent{
		WorkspaceID: aliceWS,
		UserID:      aliceUser,
		FollowUpID:  fuID,
		RemindAt:    start.Format(time.RFC3339),
	})

	reqs := mobile.snapshotEnqueued()
	if len(reqs) != 1 || reqs[0].Ref.EventType != webpush.EventTypeMailFollowUp || reqs[0].Ref.ResourceID != fuID {
		t.Fatalf("unexpected mobile follow-up enqueue: %+v", reqs)
	}
	fuRow, err := store.Queries().GetMailFollowUp(ctx, sqlcgen.GetMailFollowUpParams{WorkspaceID: aliceWS, ID: fuID})
	if err != nil {
		t.Fatalf("GetMailFollowUp: %v", err)
	}
	if fuRow.NotifiedAt == "" {
		t.Fatalf("expected mail_follow_ups.notified_at to be stamped, got %q", fuRow.NotifiedAt)
	}
}

func TestPollCalendarRemindersWithMobileOnlyAndMixedTimezones(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	// 2027-04-10T14:45:00Z:
	// - UTC timed event at 15:00Z with -PT15M alarm is due at 14:45Z in ALL zones.
	// - Floating local event at 10:00 with -PT15M alarm is due at:
	//   - 09:45 Europe/London (BST = UTC+1 -> 08:45Z)
	//   - 09:45 America/Los_Angeles (PDT = UTC-7 -> 16:45Z)
	start := time.Date(2027, 4, 10, 8, 44, 0, 0, time.UTC)
	fc := clock.NewFake(start)
	store := dbtest.Open(t, db.OpenOptions{})
	defer store.Close()

	aliceUser, aliceWS := seedTestWorkspace(t, store, start, "alice-cal")
	bobUser, bobWS := seedTestWorkspace(t, store, start, "bob-cal")

	aliceCalID := id.MustNew(id.PrefixCalendar)
	bobCalID := id.MustNew(id.PrefixCalendar)
	floatingEvtID := id.MustNew(id.PrefixEvent)
	timedEvtID := id.MustNew(id.PrefixEvent)
	bobEvtID := id.MustNew(id.PrefixEvent)

	floatingICS := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:float@example.test\r\nSUMMARY:Local Coffee\r\nDTSTART:20270410T100000\r\nDTEND:20270410T103000\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	timedICS := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:timed@example.test\r\nSUMMARY:Global Sync\r\nDTSTART:20270410T150000Z\r\nDTEND:20270410T153000Z\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"

	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.CreateCalendar(ctx, sqlcgen.CreateCalendarParams{
			ID: aliceCalID, WorkspaceID: aliceWS, Slug: "personal", Name: "Personal", Color: "#3b82f6",
		}); err != nil {
			return err
		}
		if _, err := q.CreateCalendarEvent(ctx, sqlcgen.CreateCalendarEventParams{
			ID: floatingEvtID, WorkspaceID: aliceWS, CalendarID: aliceCalID, Uid: "float@example.test",
			Ical: floatingICS, Summary: "Local Coffee", StartsAt: "2027-04-10T10:00:00Z", EndsAt: "2027-04-10T10:30:00Z",
		}); err != nil {
			return err
		}
		if _, err := q.CreateCalendarEvent(ctx, sqlcgen.CreateCalendarEventParams{
			ID: timedEvtID, WorkspaceID: aliceWS, CalendarID: aliceCalID, Uid: "timed@example.test",
			Ical: timedICS, Summary: "Global Sync", StartsAt: "2027-04-10T15:00:00Z", EndsAt: "2027-04-10T15:30:00Z",
		}); err != nil {
			return err
		}
		if _, err := q.CreateCalendar(ctx, sqlcgen.CreateCalendarParams{
			ID: bobCalID, WorkspaceID: bobWS, Slug: "personal", Name: "Personal", Color: "#3b82f6",
		}); err != nil {
			return err
		}
		_, err := q.CreateCalendarEvent(ctx, sqlcgen.CreateCalendarEventParams{
			ID: bobEvtID, WorkspaceID: bobWS, CalendarID: bobCalID, Uid: "bob-timed@example.test",
			Ical: timedICS, Summary: "Bob Global Sync", StartsAt: "2027-04-10T15:00:00Z", EndsAt: "2027-04-10T15:30:00Z",
		})
		return err
	}); err != nil {
		t.Fatalf("seed calendars: %v", err)
	}

	// Web Push starts OFF; Alice has a London mobile phone AND an LA browser sub;
	// Bob has ONLY a London mobile phone (no browser sub at all!).
	webEnabled := false
	wpSvc, _ := newTestWebPushService(t, store, fc, &webEnabled)
	insertTestWebPushSub(t, store, aliceUser, aliceWS, "America/Los_Angeles", start, "alice-la-browser")

	mobile := newFakeTransport("mobilepush", true)
	mobile.addTarget(aliceWS, Target{ID: "mpd_alice_ldn", UserID: aliceUser, Timezone: "Europe/London", CreatedAt: db.FormatTime(start)})
	mobile.addTarget(bobWS, Target{ID: "mpd_bob_ldn", UserID: bobUser, Timezone: "Europe/London", CreatedAt: db.FormatTime(start)})

	coord, err := NewCoordinator(Options{
		Store: store,
		Clock: fc,
		Transports: []Transport{
			NewWebPushTransport(wpSvc),
			mobile,
		},
		Preferences: func(_ context.Context, _ string) (WorkspacePreferences, error) {
			return WorkspacePreferences{
				CalendarNotifications: true,
				Timezone:              "", // Device timezones!
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewCoordinator: %v", err)
	}
	defer coord.Close()

	// 1. Advance to 08:45Z (09:45 Europe/London): Web Push is OFF, Mobile Push is ON.
	//    Alice's floating event fires ONLY to Alice's London mobile device!
	fc.Advance(time.Minute)
	n, err := coord.PollCalendarReminders(ctx)
	if err != nil || n != 1 {
		t.Fatalf("08:45Z PollCalendarReminders = (%d, %v), want (1, nil)", n, err)
	}
	reqs := mobile.snapshotEnqueued()
	if len(reqs) != 1 || reqs[0].WorkspaceID != aliceWS || reqs[0].Ref.ResourceID != floatingEvtID || !slices.Equal(reqs[0].TargetIDs, []string{"mpd_alice_ldn"}) {
		t.Fatalf("unexpected 08:45Z mobile enqueue: %+v", reqs)
	}

	// 2. Turn Web Push ON and advance to 14:45Z (UTC timed event due in BOTH LA and London).
	//    - Alice gets ONE shared ref dispatched to BOTH her LA browser AND London phone!
	//    - Bob (mobile-only, zero browser subs) gets his mobile push too!
	webEnabled = true
	fc.Set(time.Date(2027, 4, 10, 14, 45, 0, 0, time.UTC))
	n, err = coord.PollCalendarReminders(ctx)
	if err != nil || n != 3 { // Alice browser + Alice mobile + Bob mobile
		t.Fatalf("14:45Z PollCalendarReminders = (%d, %v), want (3, nil)", n, err)
	}

	reqs = mobile.snapshotEnqueued()
	var aliceTimedRef webpush.NotificationRef
	var bobTimedCount int
	for _, r := range reqs[1:] {
		if r.WorkspaceID == aliceWS && r.Ref.ResourceID == timedEvtID {
			aliceTimedRef = r.Ref
		}
		if r.WorkspaceID == bobWS && r.Ref.ResourceID == bobEvtID {
			bobTimedCount++
		}
	}
	if aliceTimedRef.Reference == "" || bobTimedCount != 1 {
		t.Fatalf("expected timed event for Alice and Bob, reqs=%+v", reqs)
	}

	// Verify Alice's webpush job carries the EXACT SAME reference & collapse_id as her mobile push.
	var webPayload string
	if err := store.Reader().QueryRowContext(ctx, `SELECT payload_json FROM jobs WHERE kind = ? AND workspace_id = ?`, webpush.JobKindDeliverPush, aliceWS).Scan(&webPayload); err != nil {
		t.Fatalf("load alice webpush job: %v", err)
	}
	if !containsAll(webPayload, aliceTimedRef.Reference, aliceTimedRef.CollapseID) {
		t.Fatalf("alice webpush payload %s did not share ref=%q collapse=%q", webPayload, aliceTimedRef.Reference, aliceTimedRef.CollapseID)
	}

	// 3. Advance to 16:45Z (09:45 America/Los_Angeles): Alice's floating event fires ONLY to her LA browser!
	fc.Set(time.Date(2027, 4, 10, 16, 45, 0, 0, time.UTC))
	n, err = coord.PollCalendarReminders(ctx)
	if err != nil || n != 1 {
		t.Fatalf("16:45Z PollCalendarReminders = (%d, %v), want (1, nil)", n, err)
	}
	if gotMobile := len(mobile.snapshotEnqueued()); gotMobile != len(reqs) {
		t.Fatalf("LA floating event should not push to London phone: mobile count went from %d to %d", len(reqs), gotMobile)
	}
}

func TestPollTaskRemindersWithMobileOnlyAndGuards(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	// 2027-04-10T16:59:00Z == 09:59 America/Los_Angeles (PDT = UTC-7).
	start := time.Date(2027, 4, 10, 16, 59, 0, 0, time.UTC)
	nowStr := db.FormatTime(start)
	fc := clock.NewFake(start)
	store := dbtest.Open(t, db.OpenOptions{})
	defer store.Close()

	aliceUser, aliceWS := seedTestWorkspace(t, store, start, "alice-task")
	colID := id.MustNew(id.PrefixTaskColumn)
	taskID := id.MustNew(id.PrefixTask)

	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertTaskColumn(ctx, sqlcgen.InsertTaskColumnParams{
			ID: colID, WorkspaceID: aliceWS, Name: "Inbox", Role: "inbox", Position: "a0",
			CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		_, err := q.InsertTask(ctx, sqlcgen.InsertTaskParams{
			ID: taskID, WorkspaceID: aliceWS, ColumnID: colID, TaskNumber: 1,
			Title: "Ship Wave 4", Priority: "none",
			DueDate:            sql.NullString{String: "2027-04-10", Valid: true},
			DueTime:            sql.NullString{String: "10:00", Valid: true},
			RecurrenceInterval: 1, RecurrenceWeekdays: "[]",
			ReminderKind: "at_time", FollowKind: "", Position: "a0",
			CreatedAt: nowStr, UpdatedAt: nowStr,
		})
		return err
	}); err != nil {
		t.Fatalf("seed task: %v", err)
	}

	// Guards: all transports disabled -> (0, nil) without calling Preferences.
	mobile := newFakeTransport("mobilepush", false)
	mobile.addTarget(aliceWS, Target{ID: "mpd_alice_la", UserID: aliceUser, Timezone: "America/Los_Angeles", CreatedAt: nowStr})

	prefsCalls := 0
	coord, err := NewCoordinator(Options{
		Store:      store,
		Clock:      fc,
		Transports: []Transport{mobile},
		Preferences: func(_ context.Context, _ string) (WorkspacePreferences, error) {
			prefsCalls++
			return WorkspacePreferences{
				TasksNotifications:    true,
				Timezone:              "",
				TasksDateReminderTime: "09:00",
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewCoordinator: %v", err)
	}
	defer coord.Close()

	if n, err := coord.PollTaskReminders(ctx); err != nil || n != 0 || prefsCalls != 0 {
		t.Fatalf("disabled PollTaskReminders = (%d, %v, prefsCalls=%d), want (0, nil, 0)", n, err, prefsCalls)
	}

	// Enable mobile transport (Web Push absent/disabled) and advance 1m to 10:00 PDT (17:00Z).
	mobile.setEnabled(true)
	fc.Advance(time.Minute)
	n, err := coord.PollTaskReminders(ctx)
	if err != nil || n != 1 {
		t.Fatalf("mobile-only PollTaskReminders = (%d, %v), want (1, nil)", n, err)
	}
	reqs := mobile.snapshotEnqueued()
	if len(reqs) != 1 || reqs[0].Ref.EventType != webpush.EventTypeTaskReminder || reqs[0].Ref.ResourceID != taskID {
		t.Fatalf("unexpected task enqueue: %+v", reqs)
	}
	// Second poll in lookback window must not duplicate.
	fc.Advance(30 * time.Second)
	if n, err := coord.PollTaskReminders(ctx); err != nil || n != 0 {
		t.Fatalf("repeat PollTaskReminders = (%d, %v), want (0, nil)", n, err)
	}

	// Nil prefs guard returns (0, nil) cleanly.
	noPrefsCoord, err := NewCoordinator(Options{
		Store:      store,
		Clock:      fc,
		Transports: []Transport{mobile},
	})
	if err != nil {
		t.Fatalf("NewCoordinator(nil prefs): %v", err)
	}
	defer noPrefsCoord.Close()
	if n, err := noPrefsCoord.PollCalendarReminders(ctx); err != nil || n != 0 {
		t.Fatalf("nil prefs PollCalendarReminders = (%d, %v), want (0, nil)", n, err)
	}
	if n, err := noPrefsCoord.PollTaskReminders(ctx); err != nil || n != 0 {
		t.Fatalf("nil prefs PollTaskReminders = (%d, %v), want (0, nil)", n, err)
	}
}

func TestDismissalObserverDebounceFilteringAndLiveResolution(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	start := time.Date(2027, 5, 10, 14, 0, 0, 0, time.UTC)
	nowStr := db.FormatTime(start)
	fc := clock.NewFake(start)
	store := dbtest.Open(t, db.OpenOptions{})
	defer store.Close()

	syncSvc := wsync.NewService(store, fc)
	aliceUser, aliceWS := seedTestWorkspace(t, store, start, "alice-obs")
	_, bobWS := seedTestWorkspace(t, store, start, "bob-obs")

	// Seed mail message, follow-up, calendar event, and task for Alice.
	acctID := id.MustNew(id.PrefixMailAccount)
	inboxID := id.MustNew(id.PrefixMailFolder)
	archiveID := id.MustNew(id.PrefixMailFolder)
	msg1ID := id.MustNew(id.PrefixMessage)
	msg2ID := id.MustNew(id.PrefixMessage)
	thread1ID := id.MustNew(id.PrefixThread)
	thread2ID := id.MustNew(id.PrefixThread)
	fuID := id.MustNew(id.PrefixMailFollowUp)
	calID := id.MustNew(id.PrefixCalendar)
	evID := id.MustNew(id.PrefixEvent)
	colID := id.MustNew(id.PrefixTaskColumn)
	taskID := id.MustNew(id.PrefixTask)

	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.CreateMailAccount(ctx, sqlcgen.CreateMailAccountParams{
			ID: acctID, WorkspaceID: aliceWS, Name: "Mail", Email: "alice@example.test",
			Color: "#3b82f6", Provider: "imap", Protocol: "imap", AuthKind: "password",
			ImapHost: "imap.example.test", ImapPort: 993, ImapSecurity: "tls", ImapUsername: "alice",
			SmtpHost: "smtp.example.test", SmtpPort: 465, SmtpSecurity: "tls", SmtpUsername: "alice",
			CredentialCipher: "enc", State: "ready", CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.UpsertMailFolder(ctx, sqlcgen.UpsertMailFolderParams{
			ID: inboxID, WorkspaceID: aliceWS, MailAccountID: acctID,
			ImapName: "INBOX", DisplayName: "Inbox", Delimiter: "/", Role: "inbox",
			LastSyncedAt: nowStr, CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.UpsertMailFolder(ctx, sqlcgen.UpsertMailFolderParams{
			ID: archiveID, WorkspaceID: aliceWS, MailAccountID: acctID,
			ImapName: "Archive", DisplayName: "Archive", Delimiter: "/", Role: "archive",
			LastSyncedAt: nowStr, CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		for i, pair := range []struct{ msgID, threadID string }{{msg1ID, thread1ID}, {msg2ID, thread2ID}} {
			if _, err := q.UpsertMailMessage(ctx, sqlcgen.UpsertMailMessageParams{
				ID: pair.msgID, WorkspaceID: aliceWS, MailAccountID: acctID, FolderID: inboxID,
				Uidvalidity: 1, Uid: int64(i + 1), ThreadID: pair.threadID, MessageIDHeader: "<m" + pair.msgID + "@example.test>",
				Subject: "Msg", FromName: "Ada", FromAddress: "ada@example.test",
				FromJson: "[]", ToJson: "[]", CcJson: "[]", BccJson: "[]",
				ReplyToJson: "[]", ReferencesJson: "[]", FlagsJson: "[]",
				BodyStructureJson: "{}", AttachmentsJson: "[]",
				SentAt: nowStr, ReceivedAt: nowStr, CreatedAt: nowStr, UpdatedAt: nowStr,
			}); err != nil {
				return err
			}
		}
		if _, err := q.CreateMailFollowUp(ctx, sqlcgen.CreateMailFollowUpParams{
			ID: fuID, WorkspaceID: aliceWS, MailAccountID: acctID,
			ThreadID: thread1ID, SentMessageID: msg1ID, MessageIDHeader: "<m" + msg1ID + "@example.test>",
			RemindAt: nowStr, Status: "due", CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.CreateCalendar(ctx, sqlcgen.CreateCalendarParams{
			ID: calID, WorkspaceID: aliceWS, Slug: "personal", Name: "Personal", Color: "#3b82f6",
		}); err != nil {
			return err
		}
		if _, err := q.CreateCalendarEvent(ctx, sqlcgen.CreateCalendarEventParams{
			ID: evID, WorkspaceID: aliceWS, CalendarID: calID, Uid: "ev-obs",
			Ical:    "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nBEGIN:VALARM\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
			Summary: "Standup", StartsAt: "2027-05-10T15:00:00Z", EndsAt: "2027-05-10T15:30:00Z",
		}); err != nil {
			return err
		}
		if _, err := q.InsertTaskColumn(ctx, sqlcgen.InsertTaskColumnParams{
			ID: colID, WorkspaceID: aliceWS, Name: "Inbox", Role: "inbox", Position: "a0",
			CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		_, err := q.InsertTask(ctx, sqlcgen.InsertTaskParams{
			ID: taskID, WorkspaceID: aliceWS, ColumnID: colID, TaskNumber: 1,
			Title: "Task", Priority: "none",
			DueDate:            sql.NullString{String: "2027-05-10", Valid: true},
			RecurrenceInterval: 1, RecurrenceWeekdays: "[]",
			ReminderKind: "at_time", FollowKind: "", Position: "a0",
			CreatedAt: nowStr, UpdatedAt: nowStr,
		})
		return err
	}); err != nil {
		t.Fatalf("seed observer fixtures: %v", err)
	}

	dismissedCh := make(chan DismissalEvent, 8)
	evalDoneCh := make(chan int, 8)
	debounce := 300 * time.Millisecond

	coord, err := NewCoordinator(Options{
		Store:             store,
		Sync:              syncSvc,
		Clock:             fc,
		DismissalDebounce: debounce,
		Preferences: func(_ context.Context, _ string) (WorkspacePreferences, error) {
			return WorkspacePreferences{Timezone: "UTC"}, nil
		},
		OnEvaluationDone: func(_ string, resolvedCount int, evalErr error) {
			if evalErr != nil {
				t.Errorf("unexpected evaluation error: %v", evalErr)
			}
			evalDoneCh <- resolvedCount
		},
	})
	if err != nil {
		t.Fatalf("NewCoordinator: %v", err)
	}
	defer coord.Close()
	coord.RegisterDismissalListener(func(_ context.Context, _ *sqlcgen.Queries, ev DismissalEvent) error {
		dismissedCh <- ev
		return nil
	})

	// 1. Changes when NO unresolved push_notification_refs exist MUST NOT arm any timer!
	syncSvc.NotifyChange(wsync.Change{WorkspaceID: aliceWS, Pillar: "mail", ResourceType: "mail_folder", ResourceID: inboxID, Op: wsync.OpUpsert})
	syncSvc.NotifyChange(wsync.Change{WorkspaceID: bobWS, Pillar: "tasks", ResourceType: "task", ResourceID: "tsk_none", Op: wsync.OpUpsert})
	if got := fc.ActiveTimers(); got != 0 {
		t.Fatalf("expected 0 active timers when no unresolved refs exist, got %d", got)
	}

	// Allocate unresolved refs for Alice: msg1, msg2, follow-up, calendar event (twice -> same collapse_id), task.
	alloc := func(tgt webpush.NotificationTarget) webpush.NotificationRef {
		t.Helper()
		var out webpush.NotificationRef
		if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			out, err = webpush.AllocateNotificationRefTx(ctx, q, fc.Now(), aliceWS, aliceUser, tgt)
			return err
		}); err != nil {
			t.Fatalf("AllocateNotificationRefTx: %v", err)
		}
		return out
	}
	refMsg1 := alloc(webpush.NotificationTarget{EventType: webpush.EventTypeMail, ResourceID: msg1ID})
	refMsg2 := alloc(webpush.NotificationTarget{EventType: webpush.EventTypeMail, ResourceID: msg2ID})
	refFU := alloc(webpush.NotificationTarget{EventType: webpush.EventTypeMailFollowUp, ResourceID: fuID})
	refCal1 := alloc(webpush.NotificationTarget{EventType: webpush.EventTypeCalendarReminder, ResourceID: evID})
	refCal2 := alloc(webpush.NotificationTarget{EventType: webpush.EventTypeCalendarReminder, ResourceID: evID})
	refTask := alloc(webpush.NotificationTarget{EventType: webpush.EventTypeTaskReminder, ResourceID: taskID})
	if refCal1.CollapseID != refCal2.CollapseID {
		t.Fatalf("expected repeated calendar refs to share collapse_id")
	}

	// 2. Unrelated pillars ("drive", "contacts", "notes") MUST NOT arm any timer even when unresolved refs exist.
	for _, pillar := range []string{"drive", "contacts", "notes", "settings"} {
		syncSvc.NotifyChange(wsync.Change{WorkspaceID: aliceWS, Pillar: pillar, ResourceType: "item", ResourceID: "x", Op: wsync.OpUpsert})
	}
	if got := fc.ActiveTimers(); got != 0 {
		t.Fatalf("expected 0 active timers for unrelated pillars, got %d", got)
	}

	// 3. Simulate external IMAP folder sync marking msg1 read + moving msg2 to Archive,
	//    emitting only a folder-level mail change + a follow-up update burst inside the debounce window.
	if _, err := store.Writer().ExecContext(ctx, `UPDATE mail_messages SET is_read = 1 WHERE id = ?`, msg1ID); err != nil {
		t.Fatalf("mark msg1 read: %v", err)
	}
	if _, err := store.Writer().ExecContext(ctx, `UPDATE mail_messages SET folder_id = ? WHERE id = ?`, archiveID, msg2ID); err != nil {
		t.Fatalf("archive msg2: %v", err)
	}
	syncSvc.NotifyChange(wsync.Change{WorkspaceID: aliceWS, Pillar: "mail", ResourceType: "mail_folder", ResourceID: inboxID, Op: wsync.OpUpsert})
	if got := fc.ActiveTimers(); got != 1 {
		t.Fatalf("expected 1 debounce timer after mail change, got %d", got)
	}

	// Advance halfway through debounce, then emit another change (follow-up done) -> resets timer!
	fc.Advance(200 * time.Millisecond)
	if _, err := store.Writer().ExecContext(ctx, `UPDATE mail_follow_ups SET status = 'done' WHERE id = ?`, fuID); err != nil {
		t.Fatalf("mark follow-up done: %v", err)
	}
	syncSvc.NotifyChange(wsync.Change{WorkspaceID: aliceWS, Pillar: "mail", ResourceType: "mail_follow_up", ResourceID: fuID, Op: wsync.OpUpsert})

	// Advancing another 200ms (total 400ms from first event, only 200ms from reset) must NOT fire yet!
	fc.Advance(200 * time.Millisecond)
	select {
	case ev := <-dismissedCh:
		t.Fatalf("debounced observer fired too early before reset window elapsed: %+v", ev)
	default:
	}

	// Advancing remaining 100ms fires ONCE with all 3 newly resolved refs (msg1, msg2, fu).
	fc.Advance(100 * time.Millisecond)
	var ev1 DismissalEvent
	select {
	case ev1 = <-dismissedCh:
	case <-ctx.Done():
		t.Fatalf("timed out waiting for first dismissal event")
	}
	if n := <-evalDoneCh; n != 3 {
		t.Fatalf("first eval resolvedCount = %d, want 3", n)
	}
	if ev1.WorkspaceID != aliceWS || ev1.UserID != aliceUser || len(ev1.Refs) != 3 {
		t.Fatalf("unexpected first DismissalEvent: %+v", ev1)
	}
	gotRefs := map[string]bool{}
	for _, r := range ev1.Refs {
		gotRefs[r.Reference] = true
	}
	for _, want := range []string{refMsg1.Reference, refMsg2.Reference, refFU.Reference} {
		if !gotRefs[want] {
			t.Fatalf("first DismissalEvent missing reference %q: %+v", want, ev1.Refs)
		}
	}

	// 4. Calendar dismissal via notification_dismissals + direct hook NotifyWorkspaceChanged
	//    (proving direct hook works for mutations that skip sync_changes) resolves BOTH calendar refs
	//    and deduplicates their shared collapse_id!
	fc.Advance(time.Minute)
	if _, err := store.WriteQueries().UpsertNotificationDismissal(ctx, sqlcgen.UpsertNotificationDismissalParams{
		UserID:          aliceUser,
		WorkspaceID:     aliceWS,
		ItemID:          "calendar:" + evID,
		Revision:        "1",
		NotificationTag: refCal1.Tag,
		DismissedAt:     db.FormatTime(fc.Now()),
	}); err != nil {
		t.Fatalf("insert dismissal: %v", err)
	}
	coord.NotifyWorkspaceChanged(aliceWS)
	fc.Advance(debounce)
	var ev2 DismissalEvent
	select {
	case ev2 = <-dismissedCh:
	case <-ctx.Done():
		t.Fatalf("timed out waiting for calendar dismissal event")
	}
	if n := <-evalDoneCh; n != 2 {
		t.Fatalf("calendar eval resolvedCount = %d, want 2", n)
	}
	if len(ev2.Refs) != 2 || len(ev2.CollapseIDs) != 1 || ev2.CollapseIDs[0] != refCal1.CollapseID {
		t.Fatalf("expected 2 resolved refs with 1 deduplicated collapse_id %q, got %+v", refCal1.CollapseID, ev2)
	}

	// 5. Task completion via "tasks" sync change resolves refTask, leaving 0 unresolved refs.
	if _, err := store.Writer().ExecContext(ctx, `UPDATE tasks SET completed_at = ? WHERE id = ?`, db.FormatTime(fc.Now()), taskID); err != nil {
		t.Fatalf("complete task: %v", err)
	}
	syncSvc.NotifyChange(wsync.Change{WorkspaceID: aliceWS, Pillar: "tasks", ResourceType: "task", ResourceID: taskID, Op: wsync.OpUpsert})
	fc.Advance(debounce)
	var ev3 DismissalEvent
	select {
	case ev3 = <-dismissedCh:
	case <-ctx.Done():
		t.Fatalf("timed out waiting for task dismissal event")
	}
	if n := <-evalDoneCh; n != 1 {
		t.Fatalf("task eval resolvedCount = %d, want 1", n)
	}
	if len(ev3.Refs) != 1 || ev3.Refs[0].Reference != refTask.Reference {
		t.Fatalf("unexpected task DismissalEvent: %+v", ev3)
	}

	// 6. Now all refs are resolved (resolved_at stamped); further changes arm ZERO timers!
	syncSvc.NotifyChange(wsync.Change{WorkspaceID: aliceWS, Pillar: "notifications", ResourceType: "notification_dismissal", ResourceID: "x", Op: wsync.OpUpsert})
	if got := fc.ActiveTimers(); got != 0 {
		t.Fatalf("expected 0 active timers after all refs resolved, got %d", got)
	}
}

func TestDismissalObserverCloseCancelsPendingTimerCleanly(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	start := time.Date(2027, 5, 10, 14, 0, 0, 0, time.UTC)
	fc := clock.NewFake(start)
	store := dbtest.Open(t, db.OpenOptions{})
	defer store.Close()

	syncSvc := wsync.NewService(store, fc)
	aliceUser, aliceWS := seedTestWorkspace(t, store, start, "alice-close")
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := webpush.AllocateNotificationRefTx(ctx, q, start, aliceWS, aliceUser, webpush.NotificationTarget{
			EventType:  webpush.EventTypeMail,
			ResourceID: id.MustNew(id.PrefixMessage),
		})
		return err
	}); err != nil {
		t.Fatalf("allocate ref: %v", err)
	}

	coord, err := NewCoordinator(Options{
		Store:             store,
		Sync:              syncSvc,
		Clock:             fc,
		DismissalDebounce: time.Second,
	})
	if err != nil {
		t.Fatalf("NewCoordinator: %v", err)
	}
	syncSvc.NotifyChange(wsync.Change{WorkspaceID: aliceWS, Pillar: "mail", ResourceType: "mail_folder", ResourceID: "f1", Op: wsync.OpUpsert})
	if got := fc.ActiveTimers(); got != 1 {
		t.Fatalf("expected 1 active timer before Close, got %d", got)
	}
	coord.Close()
	coord.Close() // idempotent

	// After Close, new sync changes are ignored and timer was stopped.
	syncSvc.NotifyChange(wsync.Change{WorkspaceID: aliceWS, Pillar: "mail", ResourceType: "mail_folder", ResourceID: "f2", Op: wsync.OpUpsert})
	if got := fc.ActiveTimers(); got != 0 {
		t.Fatalf("expected 0 active timers after Close, got %d", got)
	}
}

func TestNotifyValidationAndTransportErrors(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	start := time.Date(2027, 4, 1, 10, 0, 0, 0, time.UTC)
	fc := clock.NewFake(start)
	store := dbtest.Open(t, db.OpenOptions{})
	defer store.Close()

	aliceUser, aliceWS := seedTestWorkspace(t, store, start, "alice-err")
	mobile := newFakeTransport("mobilepush", true)
	mobile.addTarget(aliceWS, Target{ID: "mpd_1", UserID: aliceUser, CreatedAt: db.FormatTime(start)})
	mobile.enqueueErr = errors.New("boom")

	coord, err := NewCoordinator(Options{
		Store:      store,
		Clock:      fc,
		Transports: []Transport{mobile},
	})
	if err != nil {
		t.Fatalf("NewCoordinator: %v", err)
	}
	defer coord.Close()

	if _, err := coord.NotifyNewMail(ctx, aliceWS, []string{id.MustNew(id.PrefixEvent)}); !errors.Is(err, webpush.ErrInvalidPayload) {
		t.Fatalf("invalid mail ID err = %v, want ErrInvalidPayload", err)
	}
	if _, err := coord.NotifyMailFollowUp(ctx, aliceWS, id.MustNew(id.PrefixMessage), ""); !errors.Is(err, webpush.ErrInvalidPayload) {
		t.Fatalf("invalid follow-up ID err = %v, want ErrInvalidPayload", err)
	}

	// Transport enqueue error rolls back the WriteTx so no orphan ref is persisted!
	if _, err := coord.NotifyNewMail(ctx, aliceWS, []string{id.MustNew(id.PrefixMessage)}); err == nil {
		t.Fatal("expected error from failing transport")
	}
	var refCount int
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM push_notification_refs`).Scan(&refCount); err != nil {
		t.Fatal(err)
	}
	if refCount != 0 {
		t.Fatalf("expected WriteTx rollback to leave 0 push_notification_refs, got %d", refCount)
	}
}

func TestDismissalObserverMaxWaitPreventsStarvation(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	start := time.Date(2027, 5, 11, 10, 0, 0, 0, time.UTC)
	nowStr := db.FormatTime(start)
	fc := clock.NewFake(start)
	store := dbtest.Open(t, db.OpenOptions{})
	defer store.Close()

	syncSvc := wsync.NewService(store, fc)
	aliceUser, aliceWS := seedTestWorkspace(t, store, start, "alice-maxwait")

	// Allocate an unresolved ref for a deleted/missing message (immediately live-resolved).
	ref, err := func() (webpush.NotificationRef, error) {
		var out webpush.NotificationRef
		err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var aerr error
			out, aerr = webpush.AllocateNotificationRefTx(ctx, q, start, aliceWS, aliceUser, webpush.NotificationTarget{
				EventType:  webpush.EventTypeMail,
				ResourceID: id.MustNew(id.PrefixMessage),
			})
			return aerr
		})
		return out, err
	}()
	if err != nil {
		t.Fatalf("AllocateNotificationRefTx: %v", err)
	}
	_ = nowStr

	dismissedCh := make(chan DismissalEvent, 4)
	evalDoneCh := make(chan int, 4)
	coord, err := NewCoordinator(Options{
		Store:             store,
		Sync:              syncSvc,
		Clock:             fc,
		DismissalDebounce: 300 * time.Millisecond,
		DismissalMaxWait:  1 * time.Second,
		OnEvaluationDone: func(_ string, resolvedCount int, evalErr error) {
			if evalErr != nil {
				t.Errorf("evaluation error: %v", evalErr)
			}
			evalDoneCh <- resolvedCount
		},
	})
	if err != nil {
		t.Fatalf("NewCoordinator: %v", err)
	}
	defer coord.Close()
	coord.RegisterDismissalListener(func(_ context.Context, _ *sqlcgen.Queries, ev DismissalEvent) error {
		dismissedCh <- ev
		return nil
	})

	// Emit a steady stream of mail changes every 200ms (faster than 300ms debounce).
	// Even with continuous resets, the 1s maxWait ceiling MUST force evaluation at T=1000ms.
	for i := 0; i < 5; i++ {
		syncSvc.NotifyChange(wsync.Change{
			WorkspaceID:  aliceWS,
			Pillar:       "mail",
			ResourceType: "mail_folder",
			ResourceID:   "mfl_burst",
			Op:           wsync.OpUpsert,
		})
		fc.Advance(200 * time.Millisecond)
	}

	var ev DismissalEvent
	select {
	case ev = <-dismissedCh:
	case <-ctx.Done():
		t.Fatalf("timed out waiting for maxWait-capped dismissal event")
	}
	if n := <-evalDoneCh; n != 1 {
		t.Fatalf("evalDoneCount = %d, want 1", n)
	}
	if len(ev.Refs) != 1 || ev.Refs[0].Reference != ref.Reference {
		t.Fatalf("unexpected DismissalEvent: %+v", ev)
	}
}

func TestDismissalListenerRollsBackResolvedAtOnErrorAndHandlesAllocationRotation(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	start := time.Date(2027, 5, 12, 10, 0, 0, 0, time.UTC)
	nowStr := db.FormatTime(start)
	fc := clock.NewFake(start)
	store := dbtest.Open(t, db.OpenOptions{})
	defer store.Close()

	aliceUser, aliceWS := seedTestWorkspace(t, store, start, "alice-tx")
	calID := id.MustNew(id.PrefixCalendar)
	evID := id.MustNew(id.PrefixEvent)
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.CreateCalendar(ctx, sqlcgen.CreateCalendarParams{
			ID: calID, WorkspaceID: aliceWS, Slug: "personal", Name: "Personal", Color: "#3b82f6",
		}); err != nil {
			return err
		}
		_, err := q.CreateCalendarEvent(ctx, sqlcgen.CreateCalendarEventParams{
			ID: evID, WorkspaceID: aliceWS, CalendarID: calID, Uid: "ev-rot",
			Ical:    "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nBEGIN:VALARM\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
			Summary: "Standup", StartsAt: "2027-05-12T15:00:00Z", EndsAt: "2027-05-12T15:30:00Z",
		})
		return err
	}); err != nil {
		t.Fatalf("seed calendar: %v", err)
	}

	// 1. Transactional rollback: if a DismissalListener fails, resolved_at MUST roll back.
	missingRef := webpush.NotificationTarget{EventType: webpush.EventTypeMail, ResourceID: id.MustNew(id.PrefixMessage)}
	var refRow webpush.NotificationRef
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		refRow, err = webpush.AllocateNotificationRefTx(ctx, q, start, aliceWS, aliceUser, missingRef)
		return err
	}); err != nil {
		t.Fatalf("allocate missing ref: %v", err)
	}

	failListener := true
	var gotEvents []DismissalEvent
	mobile := newFakeTransport("mobilepush", true)
	mobile.addTarget(aliceWS, Target{ID: "mpd_1", UserID: aliceUser, Timezone: "UTC", CreatedAt: nowStr})

	coord, err := NewCoordinator(Options{
		Store:      store,
		Clock:      fc,
		Transports: []Transport{mobile},
	})
	if err != nil {
		t.Fatalf("NewCoordinator: %v", err)
	}
	defer coord.Close()
	coord.RegisterDismissalListener(func(_ context.Context, q *sqlcgen.Queries, ev DismissalEvent) error {
		if q == nil {
			return errors.New("expected non-nil WriteTx *sqlcgen.Queries")
		}
		if failListener {
			return errors.New("transient enqueue failure")
		}
		gotEvents = append(gotEvents, ev)
		return nil
	})

	if _, err := coord.EvaluateWorkspace(ctx, aliceWS); err == nil {
		t.Fatal("expected EvaluateWorkspace to return listener error")
	}
	loaded, err := store.Queries().GetPushNotificationRef(ctx, sqlcgen.GetPushNotificationRefParams{
		WorkspaceID: aliceWS,
		Reference:   refRow.Reference,
	})
	if err != nil {
		t.Fatalf("GetPushNotificationRef: %v", err)
	}
	if loaded.ResolvedAt.Valid {
		t.Fatalf("expected resolved_at to roll back on listener error, got %q", loaded.ResolvedAt.String)
	}

	// Retry once listener succeeds -> commits resolved_at and dispatches event.
	failListener = false
	marked, err := coord.EvaluateWorkspace(ctx, aliceWS)
	if err != nil || len(marked) != 1 || len(gotEvents) != 1 {
		t.Fatalf("retry EvaluateWorkspace = (%d, %v, events=%d), want (1, nil, 1)", len(marked), err, len(gotEvents))
	}

	// 2. Silent resolution discovered during collapse_id rotation inside AllocateNotificationRefWithResolvedTx:
	//    Seed an active ref for a follow-up that becomes done silently, then trigger a new push for that tag.
	fuID := id.MustNew(id.PrefixMailFollowUp)
	fuTarget := webpush.NotificationTarget{EventType: webpush.EventTypeMailFollowUp, ResourceID: fuID}
	var oldRef webpush.NotificationRef
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		oldRef, err = webpush.AllocateNotificationRefTx(ctx, q, start, aliceWS, aliceUser, fuTarget)
		return err
	}); err != nil {
		t.Fatalf("allocate old follow-up ref: %v", err)
	}
	// Because fuID does not exist in mail_follow_ups, live resolution sees oldRef as resolved.
	fc.Advance(time.Minute)
	gotEvents = nil
	if n, err := coord.NotifyMailFollowUp(ctx, aliceWS, fuID, "2027-05-12T10:01:00Z"); err != nil || n != 1 {
		t.Fatalf("NotifyMailFollowUp = (%d, %v), want (1, nil)", n, err)
	}
	if len(gotEvents) != 1 || len(gotEvents[0].Refs) != 1 || gotEvents[0].Refs[0].Reference != oldRef.Reference ||
		len(gotEvents[0].CollapseIDs) != 1 || gotEvents[0].CollapseIDs[0] != oldRef.CollapseID {
		t.Fatalf("expected rotation to dispatch DismissalEvent for oldRef %q (collapse %q), got %+v",
			oldRef.Reference, oldRef.CollapseID, gotEvents)
	}
}

func containsAll(s string, subs ...string) bool {
	for _, sub := range subs {
		if sub == "" {
			continue
		}
		found := false
		for i := 0; i+len(sub) <= len(s); i++ {
			if s[i:i+len(sub)] == sub {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	return true
}

package webpush

import (
	"context"
	"database/sql"
	"encoding/base64"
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
)

func seedPushRefWorkspace(t *testing.T, store *db.Store, now time.Time, slug string) (userID, wsID string) {
	t.Helper()
	ctx := t.Context()
	userID = id.MustNew(id.PrefixUser)
	wsID = "ws_" + userID
	nowStr := db.FormatTime(now)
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

func TestAllocateNotificationRefCollapseReuseAndRotation(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	start := time.Date(2027, 4, 1, 10, 0, 0, 0, time.UTC)
	fc := clock.NewFake(start)
	store := dbtest.Open(t, db.OpenOptions{})
	defer store.Close()

	aliceUser, aliceWS := seedPushRefWorkspace(t, store, start, "alice")
	_, bobWS := seedPushRefWorkspace(t, store, start, "bob")

	// Seed real Calendar events with active VALARMs so live resolution sees them
	// as unresolved until dismissed/stripped.
	aliceCalID := id.MustNew(id.PrefixCalendar)
	bobCalID := id.MustNew(id.PrefixCalendar)
	evtID := id.MustNew(id.PrefixEvent)
	bobEvtID := id.MustNew(id.PrefixEvent)
	alarmICS := "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nBEGIN:VALARM\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.CreateCalendar(ctx, sqlcgen.CreateCalendarParams{
			ID: aliceCalID, WorkspaceID: aliceWS, Slug: "personal", Name: "Personal", Color: "#3b82f6",
		}); err != nil {
			return err
		}
		if _, err := q.CreateCalendarEvent(ctx, sqlcgen.CreateCalendarEventParams{
			ID: evtID, WorkspaceID: aliceWS, CalendarID: aliceCalID, Uid: "uid-alice-rot",
			Ical: alarmICS, Summary: "Standup", StartsAt: "2027-04-01T12:00:00Z", EndsAt: "2027-04-01T12:30:00Z",
		}); err != nil {
			return err
		}
		if _, err := q.CreateCalendar(ctx, sqlcgen.CreateCalendarParams{
			ID: bobCalID, WorkspaceID: bobWS, Slug: "personal", Name: "Personal", Color: "#3b82f6",
		}); err != nil {
			return err
		}
		if _, err := q.CreateCalendarEvent(ctx, sqlcgen.CreateCalendarEventParams{
			ID: bobEvtID, WorkspaceID: bobWS, CalendarID: bobCalID, Uid: "uid-bob-rot",
			Ical: alarmICS, Summary: "Bob Standup", StartsAt: "2027-04-01T12:00:00Z", EndsAt: "2027-04-01T12:30:00Z",
		}); err != nil {
			return err
		}
		return nil
	}); err != nil {
		t.Fatalf("seed calendars: %v", err)
	}

	target := NotificationTarget{
		EventType:  EventTypeCalendarReminder,
		ResourceID: evtID,
		Occurrence: "20270401T120000Z",
	}

	var ref1, ref2, refOtherOcc, refBob, refAfterResolve, refAfterLiveDismiss NotificationRef
	alloc := func(wsID string, tgt NotificationTarget) NotificationRef {
		t.Helper()
		var out NotificationRef
		if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			out, err = AllocateNotificationRefTx(ctx, q, fc.Now(), wsID, "", tgt)
			return err
		}); err != nil {
			t.Fatalf("AllocateNotificationRefTx: %v", err)
		}
		if err := wire.ValidateReference(out.Reference); err != nil {
			t.Fatalf("invalid reference %q: %v", out.Reference, err)
		}
		if err := wire.ValidateCollapseID(out.CollapseID); err != nil {
			t.Fatalf("invalid collapse_id %q: %v", out.CollapseID, err)
		}
		if err := out.Payload().Validate(); err != nil {
			t.Fatalf("invalid payload %+v: %v", out.Payload(), err)
		}
		return out
	}

	// 1. First allocation produces prf_... and op_... bound to Alice's user/workspace/tag.
	ref1 = alloc(aliceWS, target)
	if ref1.UserID != aliceUser || ref1.Tag != "outpost-calendar-"+evtID+"-20270401T120000Z" {
		t.Fatalf("unexpected ref1 metadata: %+v", ref1)
	}

	// 2. Repeated notification for the same unresolved (workspace, tag) allocates a fresh
	//    random reference while REUSING the same collapse_id and preserving collapse_started_at.
	fc.Advance(5 * time.Minute)
	ref2 = alloc(aliceWS, target)
	if ref2.Reference == ref1.Reference {
		t.Fatalf("second allocation reused reference %q", ref2.Reference)
	}
	if ref2.CollapseID != ref1.CollapseID {
		t.Fatalf("repeated unresolved notification rotated collapse_id: got %q want %q", ref2.CollapseID, ref1.CollapseID)
	}
	if !ref2.CollapseStartedAt.Equal(ref1.CollapseStartedAt) {
		t.Fatalf("repeated reuse shifted collapse_started_at: got %v want %v", ref2.CollapseStartedAt, ref1.CollapseStartedAt)
	}

	// 3. Different occurrence or different Workspace gets an independent collapse_id.
	refOtherOcc = alloc(aliceWS, NotificationTarget{
		EventType:  EventTypeCalendarReminder,
		ResourceID: evtID,
		Occurrence: "20270402T120000Z",
	})
	if refOtherOcc.CollapseID == ref1.CollapseID {
		t.Fatalf("different occurrence reused collapse_id %q", ref1.CollapseID)
	}
	refBob = alloc(bobWS, NotificationTarget{
		EventType:  EventTypeCalendarReminder,
		ResourceID: bobEvtID,
		Occurrence: "20270401T120000Z",
	})
	if refBob.CollapseID == ref1.CollapseID {
		t.Fatalf("different workspace reused collapse_id %q", ref1.CollapseID)
	}

	// 4. After marking the tag resolved, the next notification rotates to a fresh collapse_id.
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		n, err := q.MarkPushNotificationRefsResolvedByTag(ctx, sqlcgen.MarkPushNotificationRefsResolvedByTagParams{
			ResolvedAt:  sql.NullString{String: db.FormatTime(fc.Now()), Valid: true},
			WorkspaceID: aliceWS,
			Tag:         ref1.Tag,
		})
		if err != nil {
			return err
		}
		if n != 2 {
			t.Fatalf("MarkPushNotificationRefsResolvedByTag affected %d rows, want 2", n)
		}
		return nil
	}); err != nil {
		t.Fatalf("mark resolved: %v", err)
	}

	fc.Advance(time.Minute)
	refAfterResolve = alloc(aliceWS, target)
	if refAfterResolve.CollapseID == ref1.CollapseID {
		t.Fatalf("post-resolution notification failed to rotate collapse_id: still %q", refAfterResolve.CollapseID)
	}

	// 5. Live resolution (dismissal via notification_dismissals without manual
	//    MarkNotificationTagResolved) automatically stamps resolved_at and rotates collapse_id.
	fc.Advance(time.Minute)
	if _, err := store.WriteQueries().UpsertNotificationDismissal(ctx, sqlcgen.UpsertNotificationDismissalParams{
		UserID:          aliceUser,
		WorkspaceID:     aliceWS,
		ItemID:          "calendar:live-rot",
		Revision:        "1",
		NotificationTag: target.Tag(),
		DismissedAt:     db.FormatTime(fc.Now()),
	}); err != nil {
		t.Fatalf("insert dismissal: %v", err)
	}
	fc.Advance(time.Minute)
	refAfterLiveDismiss = alloc(aliceWS, target)
	if refAfterLiveDismiss.CollapseID == refAfterResolve.CollapseID {
		t.Fatalf("post-live-dismissal notification failed to rotate collapse_id: still %q", refAfterLiveDismiss.CollapseID)
	}

	// 6. Non-sliding 30-day ceiling: repeated allocations every 10 days (day 0, 10, 20, 30)
	//    reuse the same collapse_id, then day 35 (even after pruning the day-0 row!) MUST rotate.
	day0 := alloc(aliceWS, refOtherOccTarget(evtID))
	fc.Advance(10 * 24 * time.Hour)
	day10 := alloc(aliceWS, refOtherOccTarget(evtID))
	if day10.CollapseID != day0.CollapseID {
		t.Fatalf("day 10 rotated early: got %q want %q", day10.CollapseID, day0.CollapseID)
	}
	fc.Advance(10 * 24 * time.Hour)
	day20 := alloc(aliceWS, refOtherOccTarget(evtID))
	if day20.CollapseID != day0.CollapseID {
		t.Fatalf("day 20 rotated early: got %q want %q", day20.CollapseID, day0.CollapseID)
	}
	fc.Advance(10 * 24 * time.Hour)
	day30 := alloc(aliceWS, refOtherOccTarget(evtID))
	if day30.CollapseID != day0.CollapseID {
		t.Fatalf("day 30 rotated early: got %q want %q", day30.CollapseID, day0.CollapseID)
	}
	// Advance to day 35 and run the 30-day unresolved prune (deleting day0's row):
	// day30 still carries day0's collapse_started_at, so day35 MUST rotate!
	fc.Advance(5 * 24 * time.Hour)
	cutoff := db.FormatTime(fc.Now().Add(-NotificationRefRetention))
	if _, err := store.WriteQueries().PruneUnresolvedPushNotificationRefs(ctx, cutoff); err != nil {
		t.Fatalf("PruneUnresolvedPushNotificationRefs: %v", err)
	}
	day35 := alloc(aliceWS, refOtherOccTarget(evtID))
	if day35.CollapseID == day0.CollapseID {
		t.Fatalf("day 35 failed to rotate collapse_id after 30d non-sliding ceiling: still %q", day35.CollapseID)
	}
}

func refOtherOccTarget(evtID string) NotificationTarget {
	return NotificationTarget{
		EventType:  EventTypeCalendarReminder,
		ResourceID: evtID,
		Occurrence: "20270415T120000Z",
	}
}

func TestEnqueueDedupeSkipsOrphanRefsAndEnqueuePayloadWorks(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	start := time.Date(2027, 4, 1, 10, 0, 0, 0, time.UTC)
	fc := clock.NewFake(start)
	store := dbtest.Open(t, db.OpenOptions{})
	defer store.Close()

	userID, wsID := seedPushRefWorkspace(t, store, start, "dedupe")
	masterKey := make([]byte, crypto.KeySize)
	ring, err := crypto.ParseKeyRing("k1:" + base64.StdEncoding.EncodeToString(masterKey))
	if err != nil {
		t.Fatalf("crypto.ParseKeyRing: %v", err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, fc)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	defer cryptoSvc.Close()
	mgr, err := jobs.NewManager(jobs.Options{Store: store, Clock: fc})
	if err != nil {
		t.Fatalf("jobs.NewManager: %v", err)
	}
	svc, err := NewService(Options{
		Store:  store,
		Crypto: cryptoSvc,
		Jobs:   mgr,
		Config: func() *config.Config { return &config.Config{WebPushEnabled: true} },
		Clock:  fc,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}

	nowStr := db.FormatTime(start)
	if _, err := store.WriteQueries().InsertPushSubscription(ctx, sqlcgen.InsertPushSubscriptionParams{
		ID:          id.MustNew(id.PrefixPushSub),
		UserID:      userID,
		WorkspaceID: wsID,
		SessionID:   "ses_1",
		Endpoint:    "https://fcm.googleapis.com/fcm/send/dedupe-test",
		KeysCipher:  "{}",
		DeviceLabel: "Chrome",
		Timezone:    "UTC",
		CreatedAt:   nowStr,
	}); err != nil {
		t.Fatalf("InsertPushSubscription: %v", err)
	}

	msgID := id.MustNew(id.PrefixMessage)
	target := NotificationTarget{EventType: EventTypeMail, ResourceID: msgID}

	n1, err := svc.EnqueueNotification(ctx, wsID, target, "mail:"+msgID)
	if err != nil || n1 != 1 {
		t.Fatalf("first EnqueueNotification = (%d, %v), want (1, nil)", n1, err)
	}
	// Duplicate call with the same active dedupeKey skips allocating an orphan ref.
	n2, err := svc.EnqueueNotification(ctx, wsID, target, "mail:"+msgID)
	if err != nil || n2 != 0 {
		t.Fatalf("duplicate EnqueueNotification = (%d, %v), want (0, nil)", n2, err)
	}

	var refCount int
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM push_notification_refs WHERE workspace_id = ?`, wsID).Scan(&refCount); err != nil {
		t.Fatalf("count push_notification_refs: %v", err)
	}
	if refCount != 1 {
		t.Fatalf("push_notification_refs count after duplicate enqueue = %d, want 1", refCount)
	}

	// EnqueuePayload queues a pre-allocated Payload cleanly for shared coordinators.
	n3, err := svc.EnqueuePayload(ctx, wsID, Payload{
		Type:       EventTypeMail,
		Reference:  wire.MustNewReference(),
		CollapseID: wire.MustNewCollapseID(),
	}, "prealloc:1")
	if err != nil || n3 != 1 {
		t.Fatalf("EnqueuePayload = (%d, %v), want (1, nil)", n3, err)
	}
}

func TestSharedLiveResolverAcrossAllEventTypes(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	now := time.Date(2027, 5, 10, 14, 0, 0, 0, time.UTC)
	nowStr := db.FormatTime(now)
	store := dbtest.Open(t, db.OpenOptions{})
	defer store.Close()

	userID, wsID := seedPushRefWorkspace(t, store, now, "resolver")

	// Seed mail account, inbox & archive folders, and a message.
	acctID := id.MustNew(id.PrefixMailAccount)
	inboxID := id.MustNew(id.PrefixMailFolder)
	archiveID := id.MustNew(id.PrefixMailFolder)
	msgID := id.MustNew(id.PrefixMessage)
	threadID := id.MustNew(id.PrefixThread)
	fuID := id.MustNew(id.PrefixMailFollowUp)
	calID := id.MustNew(id.PrefixCalendar)
	evID := id.MustNew(id.PrefixEvent)
	colID := id.MustNew(id.PrefixTaskColumn)
	taskID := id.MustNew(id.PrefixTask)

	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.CreateMailAccount(ctx, sqlcgen.CreateMailAccountParams{
			ID: acctID, WorkspaceID: wsID, Name: "Work", Email: "resolver@example.test",
			Color: "#3b82f6", Provider: "imap", Protocol: "imap", AuthKind: "password",
			ImapHost: "imap.example.test", ImapPort: 993, ImapSecurity: "tls", ImapUsername: "resolver",
			SmtpHost: "smtp.example.test", SmtpPort: 465, SmtpSecurity: "tls", SmtpUsername: "resolver",
			CredentialCipher: "enc", State: "ready", CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.UpsertMailFolder(ctx, sqlcgen.UpsertMailFolderParams{
			ID: inboxID, WorkspaceID: wsID, MailAccountID: acctID,
			ImapName: "INBOX", DisplayName: "Inbox", Delimiter: "/", Role: "inbox",
			Uidvalidity: 1, LastSyncedUid: 1, UnreadCount: 1, TotalCount: 1,
			LastSyncedAt: nowStr, CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.UpsertMailFolder(ctx, sqlcgen.UpsertMailFolderParams{
			ID: archiveID, WorkspaceID: wsID, MailAccountID: acctID,
			ImapName: "Archive", DisplayName: "Archive", Delimiter: "/", Role: "archive",
			Uidvalidity: 1, LastSyncedUid: 1, UnreadCount: 0, TotalCount: 0,
			LastSyncedAt: nowStr, CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.UpsertMailMessage(ctx, sqlcgen.UpsertMailMessageParams{
			ID: msgID, WorkspaceID: wsID, MailAccountID: acctID, FolderID: inboxID,
			Uidvalidity: 1, Uid: 1, ThreadID: threadID, MessageIDHeader: "<r1@example.test>",
			Subject: "Hello", FromName: "Ada", FromAddress: "ada@example.test",
			FromJson: "[]", ToJson: "[]", CcJson: "[]", BccJson: "[]",
			ReplyToJson: "[]", ReferencesJson: "[]", FlagsJson: "[]",
			BodyStructureJson: "{}", AttachmentsJson: "[]",
			SentAt: nowStr, ReceivedAt: nowStr, CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.CreateMailFollowUp(ctx, sqlcgen.CreateMailFollowUpParams{
			ID: fuID, WorkspaceID: wsID, MailAccountID: acctID,
			ThreadID: threadID, SentMessageID: msgID, MessageIDHeader: "<r1@example.test>",
			RemindAt: nowStr, Status: "due",
			CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.CreateCalendar(ctx, sqlcgen.CreateCalendarParams{
			ID: calID, WorkspaceID: wsID, Slug: "personal", Name: "Personal", Color: "#3b82f6",
		}); err != nil {
			return err
		}
		if _, err := q.CreateCalendarEvent(ctx, sqlcgen.CreateCalendarEventParams{
			ID: evID, WorkspaceID: wsID, CalendarID: calID, Uid: "uid-1",
			Ical:    "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nBEGIN:VALARM\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
			Summary: "Standup", StartsAt: "2027-05-10T15:00:00Z", EndsAt: "2027-05-10T15:30:00Z",
			DavName: sql.NullString{String: "ev1.ics", Valid: true},
		}); err != nil {
			return err
		}
		if _, err := q.InsertTaskColumn(ctx, sqlcgen.InsertTaskColumnParams{
			ID: colID, WorkspaceID: wsID, Name: "Inbox", Role: "inbox", Position: "a0",
			CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.InsertTask(ctx, sqlcgen.InsertTaskParams{
			ID: taskID, WorkspaceID: wsID, ColumnID: colID, TaskNumber: 1,
			Title: "Review PR", Priority: "none",
			DueDate: sql.NullString{String: "2027-05-10", Valid: true},
			RecurrenceInterval: 1, RecurrenceWeekdays: "[]",
			ReminderKind: "at_time", FollowKind: "", Position: "a0",
			CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		return nil
	}); err != nil {
		t.Fatalf("seed fixtures: %v", err)
	}

	check := func(target NotificationTarget, opts ResolveOptions, want bool, label string) {
		t.Helper()
		got, err := IsTargetResolved(ctx, store.Queries(), wsID, target, opts)
		if err != nil {
			t.Fatalf("%s: IsTargetResolved: %v", label, err)
		}
		if got != want {
			t.Errorf("%s: resolved = %v, want %v", label, got, want)
		}
	}

	mailTarget := NotificationTarget{EventType: EventTypeMail, ResourceID: msgID}
	fuTarget := NotificationTarget{EventType: EventTypeMailFollowUp, ResourceID: fuID}
	calTarget := NotificationTarget{EventType: EventTypeCalendarReminder, ResourceID: evID}
	taskTarget := NotificationTarget{EventType: EventTypeTaskReminder, ResourceID: taskID}

	// Initially all four are unresolved.
	check(mailTarget, ResolveOptions{}, false, "unread inbox mail")
	check(fuTarget, ResolveOptions{RefCreatedAt: nowStr}, false, "due follow-up")
	check(calTarget, ResolveOptions{RefCreatedAt: nowStr}, false, "calendar event with VALARM")
	check(taskTarget, ResolveOptions{Today: "2027-05-10", RefCreatedAt: nowStr}, false, "open task with reminder")

	// 1. Mail: snoozed -> resolved; unsnoozed + moved to Archive -> resolved; moved back + read -> resolved.
	snoozeID := id.MustNew(id.PrefixMailSnooze)
	if _, err := store.WriteQueries().UpsertMailSnooze(ctx, sqlcgen.UpsertMailSnoozeParams{
		ID:            snoozeID,
		WorkspaceID:   wsID,
		MailAccountID: acctID,
		ThreadID:      threadID,
		WakeAt:        db.FormatTime(now.Add(time.Hour)),
		CreatedAt:     nowStr,
		UpdatedAt:     nowStr,
	}); err != nil {
		t.Fatalf("snooze thread: %v", err)
	}
	check(mailTarget, ResolveOptions{}, true, "snoozed mail")
	if err := store.WriteQueries().DeleteMailSnooze(ctx, sqlcgen.DeleteMailSnoozeParams{
		WorkspaceID: wsID,
		ID:          snoozeID,
	}); err != nil {
		t.Fatalf("unsnooze thread: %v", err)
	}
	check(mailTarget, ResolveOptions{}, false, "unsnoozed mail")

	_, _ = store.Writer().ExecContext(ctx, `UPDATE mail_messages SET folder_id = ? WHERE id = ?`, archiveID, msgID)
	check(mailTarget, ResolveOptions{}, true, "archived mail")
	_, _ = store.Writer().ExecContext(ctx, `UPDATE mail_messages SET folder_id = ?, is_read = 1 WHERE id = ?`, inboxID, msgID)
	check(mailTarget, ResolveOptions{}, true, "read mail")

	// 2. Mail follow-up: pending/done -> resolved.
	_, _ = store.Writer().ExecContext(ctx, `UPDATE mail_follow_ups SET status = 'done' WHERE id = ?`, fuID)
	check(fuTarget, ResolveOptions{RefCreatedAt: nowStr}, true, "done follow-up")

	// 3. Calendar reminder: dismissal BEFORE ref creation does NOT resolve; dismissal AFTER resolves.
	earlierStr := db.FormatTime(now.Add(-5 * time.Minute))
	laterStr := db.FormatTime(now.Add(1 * time.Minute))
	if _, err := store.WriteQueries().UpsertNotificationDismissal(ctx, sqlcgen.UpsertNotificationDismissalParams{
		UserID: userID, WorkspaceID: wsID, ItemID: "calendar:1", Revision: "1",
		NotificationTag: calTarget.Tag(), DismissedAt: earlierStr,
	}); err != nil {
		t.Fatalf("insert earlier dismissal: %v", err)
	}
	check(calTarget, ResolveOptions{RefCreatedAt: nowStr}, false, "calendar dismissed before ref created")
	if _, err := store.WriteQueries().UpsertNotificationDismissal(ctx, sqlcgen.UpsertNotificationDismissalParams{
		UserID: userID, WorkspaceID: wsID, ItemID: "calendar:1", Revision: "2",
		NotificationTag: calTarget.Tag(), DismissedAt: laterStr,
	}); err != nil {
		t.Fatalf("insert later dismissal: %v", err)
	}
	check(calTarget, ResolveOptions{RefCreatedAt: nowStr}, true, "calendar dismissed after ref created")

	// Removing VALARM resolves even without RefCreatedAt.
	_, _ = store.Writer().ExecContext(ctx, `UPDATE calendar_events SET ical = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n' WHERE id = ?`, evID)
	check(calTarget, ResolveOptions{}, true, "calendar event without VALARM")

	// 4. Task reminder: completed recurring task waiting for return -> resolved; on return_date -> open (unresolved).
	_, _ = store.Writer().ExecContext(ctx, `UPDATE tasks SET completed_at = ?, return_date = '2027-05-11' WHERE id = ?`, nowStr, taskID)
	check(taskTarget, ResolveOptions{Today: "2027-05-10"}, true, "completed recurring task before return_date")
	check(taskTarget, ResolveOptions{Today: "2027-05-11"}, false, "lazily returned recurring task on return_date")

	// 5. Missing/deleted items evaluate as resolved.
	check(NotificationTarget{EventType: EventTypeMail, ResourceID: id.MustNew(id.PrefixMessage)}, ResolveOptions{}, true, "missing mail")
	check(NotificationTarget{EventType: EventTypeTaskReminder, ResourceID: id.MustNew(id.PrefixTask)}, ResolveOptions{}, true, "missing task")

	// 6. IsRefResolved short-circuits to true when resolved_at is already set even if live item is open.
	_, _ = store.Writer().ExecContext(ctx, `UPDATE tasks SET completed_at = NULL, return_date = NULL WHERE id = ?`, taskID)
	resolvedRow := sqlcgen.PushNotificationRef{
		Reference:   wire.MustNewReference(),
		WorkspaceID: wsID,
		UserID:      userID,
		EventType:   EventTypeTaskReminder,
		ResourceID:  taskID,
		Tag:         taskTarget.Tag(),
		CollapseID:  wire.MustNewCollapseID(),
		CreatedAt:   nowStr,
		ResolvedAt:  sql.NullString{String: laterStr, Valid: true},
	}
	got, err := IsRefResolved(ctx, store.Queries(), resolvedRow, "2027-05-10")
	if err != nil || !got {
		t.Fatalf("IsRefResolved with stored resolved_at = (%v, %v), want (true, nil)", got, err)
	}
}

func TestComputeWorkspaceBadgeCountModesAndTimezone(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	now := time.Date(2027, 6, 15, 2, 0, 0, 0, time.UTC)
	nowStr := db.FormatTime(now)
	store := dbtest.Open(t, db.OpenOptions{})
	defer store.Close()

	_, wsID := seedPushRefWorkspace(t, store, now, "badge")

	incAcct := id.MustNew(id.PrefixMailAccount)
	excAcct := id.MustNew(id.PrefixMailAccount)
	colID := id.MustNew(id.PrefixTaskColumn)

	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		for _, a := range []struct {
			id    string
			email string
		}{
			{incAcct, "inc@example.test"},
			{excAcct, "exc@example.test"},
		} {
			if _, err := q.CreateMailAccount(ctx, sqlcgen.CreateMailAccountParams{
				ID: a.id, WorkspaceID: wsID, Name: a.email, Email: a.email,
				Color: "#3b82f6", Provider: "imap", Protocol: "imap", AuthKind: "password",
				ImapHost: "imap.example.test", ImapPort: 993, ImapSecurity: "tls", ImapUsername: a.email,
				SmtpHost: "smtp.example.test", SmtpPort: 465, SmtpSecurity: "tls", SmtpUsername: a.email,
				CredentialCipher: "enc", State: "ready", CreatedAt: nowStr, UpdatedAt: nowStr,
			}); err != nil {
				return err
			}
		}
		if _, err := q.UpsertMailFolder(ctx, sqlcgen.UpsertMailFolderParams{
			ID: id.MustNew(id.PrefixMailFolder), WorkspaceID: wsID, MailAccountID: incAcct,
			ImapName: "INBOX", DisplayName: "Inbox", Delimiter: "/", Role: "inbox",
			UnreadCount: 3, TotalCount: 5, LastSyncedAt: nowStr, CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.UpsertMailFolder(ctx, sqlcgen.UpsertMailFolderParams{
			ID: id.MustNew(id.PrefixMailFolder), WorkspaceID: wsID, MailAccountID: incAcct,
			ImapName: "Archive", DisplayName: "Archive", Delimiter: "/", Role: "archive",
			UnreadCount: 7, TotalCount: 10, LastSyncedAt: nowStr, CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.UpsertMailFolder(ctx, sqlcgen.UpsertMailFolderParams{
			ID: id.MustNew(id.PrefixMailFolder), WorkspaceID: wsID, MailAccountID: excAcct,
			ImapName: "INBOX", DisplayName: "Inbox", Delimiter: "/", Role: "inbox",
			UnreadCount: 4, TotalCount: 4, LastSyncedAt: nowStr, CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.InsertTaskColumn(ctx, sqlcgen.InsertTaskColumnParams{
			ID: colID, WorkspaceID: wsID, Name: "Inbox", Role: "inbox", Position: "a0",
			CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		// One task overdue (2027-06-13) and one due 2027-06-15 (today in UTC, tomorrow in LA!).
		for i, due := range []string{"2027-06-13", "2027-06-15"} {
			if _, err := q.InsertTask(ctx, sqlcgen.InsertTaskParams{
				ID: id.MustNew(id.PrefixTask), WorkspaceID: wsID, ColumnID: colID, TaskNumber: int64(i + 1),
				Title: "Task " + due, Priority: "none",
				DueDate: sql.NullString{String: due, Valid: true},
				RecurrenceInterval: 1, RecurrenceWeekdays: "[]",
				ReminderKind: "none", FollowKind: "", Position: "a0",
				CreatedAt: nowStr, UpdatedAt: nowStr,
			}); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatalf("seed badge fixtures: %v", err)
	}
	if _, err := store.Writer().ExecContext(ctx, `UPDATE mail_accounts SET include_in_all_inboxes = 0 WHERE id = ?`, excAcct); err != nil {
		t.Fatalf("exclude mail account: %v", err)
	}

	// UTC today = 2027-06-15 -> 3 unread inbox mail + 2 due/overdue tasks = 5.
	gotUTC, err := ComputeWorkspaceBadgeCount(ctx, store.Queries(), wsID, "count", "2027-06-15")
	if err != nil || gotUTC != 5 {
		t.Fatalf("count/UTC badge = (%d, %v), want (5, nil)", gotUTC, err)
	}
	// America/Los_Angeles today = 2027-06-14 -> 3 unread inbox mail + 1 overdue task = 4.
	gotLA, err := ComputeWorkspaceBadgeCount(ctx, store.Queries(), wsID, "count", "2027-06-14")
	if err != nil || gotLA != 4 {
		t.Fatalf("count/LA badge = (%d, %v), want (4, nil)", gotLA, err)
	}
	// Dot and Off modes both report 0 for numeric OS home screen badge.
	for _, mode := range []string{"dot", "off"} {
		got, err := ComputeWorkspaceBadgeCount(ctx, store.Queries(), wsID, mode, "2027-06-15")
		if err != nil || got != 0 {
			t.Fatalf("mode %q badge = (%d, %v), want (0, nil)", mode, got, err)
		}
	}
}

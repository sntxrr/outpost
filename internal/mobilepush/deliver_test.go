package mobilepush_test

import (
	"context"
	"database/sql"
	"encoding/pem"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mobilepush"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/webpush"
)

type deliverUpstreamSender struct {
	mu       sync.Mutex
	messages []pushrelay.UpstreamMessage
	nextErr  func(msg pushrelay.UpstreamMessage) error
	sentCh   chan pushrelay.UpstreamMessage
}

func newDeliverUpstreamSender() *deliverUpstreamSender {
	return &deliverUpstreamSender{
		sentCh: make(chan pushrelay.UpstreamMessage, 64),
	}
}

func (c *deliverUpstreamSender) Send(_ context.Context, msg pushrelay.UpstreamMessage) error {
	c.mu.Lock()
	errFn := c.nextErr
	c.messages = append(c.messages, msg)
	c.mu.Unlock()
	if errFn != nil {
		if err := errFn(msg); err != nil {
			return err
		}
	}
	select {
	case c.sentCh <- msg:
	default:
	}
	return nil
}

func (c *deliverUpstreamSender) setNextErr(fn func(msg pushrelay.UpstreamMessage) error) {
	c.mu.Lock()
	c.nextErr = fn
	c.mu.Unlock()
}

func (c *deliverUpstreamSender) lastChallenge() (pushrelay.UpstreamMessage, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for i := len(c.messages) - 1; i >= 0; i-- {
		if c.messages[i].Op == wire.OpChallenge {
			return c.messages[i], true
		}
	}
	return pushrelay.UpstreamMessage{}, false
}

func (c *deliverUpstreamSender) snapshotNonChallenge() []pushrelay.UpstreamMessage {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]pushrelay.UpstreamMessage, 0, len(c.messages))
	for _, m := range c.messages {
		if m.Op != wire.OpChallenge {
			out = append(out, m)
		}
	}
	return out
}

func (c *deliverUpstreamSender) waitOp(t *testing.T, wantOp string) pushrelay.UpstreamMessage {
	t.Helper()
	for {
		select {
		case msg := <-c.sentCh:
			if msg.Op == wantOp {
				return msg
			}
		case <-t.Context().Done():
			t.Fatalf("timed out waiting for upstream op %q", wantOp)
		}
	}
}

type deliverHarness struct {
	svc        *mobilepush.Service
	store      *db.Store
	jobs       *jobs.Manager
	crypto     *crypto.Service
	clock      *clock.FakeClock
	cfg        atomic.Pointer[config.Config]
	relayStore *pushrelay.Store
	relayReqs  *atomic.Int64
	upstream   *deliverUpstreamSender
	relayHook  func(w http.ResponseWriter, r *http.Request) bool
	hookMu     sync.Mutex
	prefsMu    sync.Mutex
	prefs      mobilepush.WorkspacePreferences
	jobDoneCh  chan jobs.Job
	changesMu  sync.Mutex
	changes    []wsync.Change
	changeCh   chan wsync.Change
}

func (h *deliverHarness) takeChanges() []wsync.Change {
	h.changesMu.Lock()
	defer h.changesMu.Unlock()
	out := append([]wsync.Change(nil), h.changes...)
	h.changes = nil
	return out
}

func (h *deliverHarness) waitChange(t *testing.T) wsync.Change {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	select {
	case ch := <-h.changeCh:
		return ch
	case <-ctx.Done():
		t.Fatal("timed out waiting for workspace push_device change")
		return wsync.Change{}
	}
}

func newDeliverHarness(t *testing.T) *deliverHarness {
	t.Helper()
	clk := clock.NewFake(time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC))
	relayStore, err := pushrelay.OpenStore(t.Context(), pushrelay.StoreOptions{
		DBPath: filepath.Join(t.TempDir(), "relay.db"),
		Clock:  clk,
	})
	if err != nil {
		t.Fatalf("pushrelay.OpenStore: %v", err)
	}
	t.Cleanup(func() { _ = relayStore.Close() })

	upstream := newDeliverUpstreamSender()
	relaySrv := pushrelay.NewServer(pushrelay.ServerConfig{
		Store:  relayStore,
		Clock:  clk,
		Sender: upstream,
	})
	var reqCount atomic.Int64
	h := &deliverHarness{
		clock:      clk,
		relayStore: relayStore,
		relayReqs:  &reqCount,
		upstream:   upstream,
		prefs:      mobilepush.WorkspacePreferences{BadgeMode: "dot", Timezone: "UTC"},
		jobDoneCh:  make(chan jobs.Job, 64),
		changeCh:   make(chan wsync.Change, 64),
	}

	tlsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reqCount.Add(1)
		h.hookMu.Lock()
		hook := h.relayHook
		h.hookMu.Unlock()
		if hook != nil && hook(w, r) {
			return
		}
		relaySrv.ServeHTTP(w, r)
	}))
	t.Cleanup(tlsSrv.Close)

	caPath := filepath.Join(t.TempDir(), "relay-ca.pem")
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: tlsSrv.Certificate().Raw})
	if err := os.WriteFile(caPath, pemBytes, 0o600); err != nil {
		t.Fatalf("write relay CA file: %v", err)
	}

	store := dbtest.Open(t, db.OpenOptions{Clock: clk})
	h.store = store
	ring, err := crypto.GenerateMasterKey("k1")
	if err != nil {
		t.Fatalf("GenerateMasterKey: %v", err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(cryptoSvc.Close)
	if err := cryptoSvc.EnsureInstanceDEK(t.Context()); err != nil {
		t.Fatalf("EnsureInstanceDEK: %v", err)
	}
	h.crypto = cryptoSvc

	cfg, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_MOBILE_PUSH_RELAY_URL":     tlsSrv.URL,
			"OUTPOST_MOBILE_PUSH_RELAY_CA_FILE": caPath,
		},
	})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}
	h.cfg.Store(cfg)

	mgr, err := jobs.NewManager(jobs.Options{
		Store:       store,
		Clock:       clk,
		BaseBackoff: 10 * time.Second,
	})
	if err != nil {
		t.Fatalf("jobs.NewManager: %v", err)
	}
	mgr.SetOnAdminJobUpdated(func(j jobs.Job) {
		if j.Kind == mobilepush.JobKindDeliver && (j.Status == jobs.StatusSucceeded || j.Status == jobs.StatusFailed) {
			select {
			case h.jobDoneCh <- j:
			default:
			}
		}
	})
	h.jobs = mgr

	svc, err := mobilepush.NewService(mobilepush.Options{
		Store:       store,
		Crypto:      cryptoSvc,
		Jobs:        mgr,
		Config:      func() *config.Config { return h.cfg.Load() },
		ApplyConfig: func(next *config.Config) { h.cfg.Store(next) },
		OnWorkspaceChange: func(ch wsync.Change) {
			h.changesMu.Lock()
			h.changes = append(h.changes, ch)
			h.changesMu.Unlock()
			select {
			case h.changeCh <- ch:
			default:
			}
		},
		Clock: clk,
		WorkspacePreferences: func(_ context.Context, _ string) (mobilepush.WorkspacePreferences, error) {
			h.prefsMu.Lock()
			defer h.prefsMu.Unlock()
			return h.prefs, nil
		},
	})
	if err != nil {
		t.Fatalf("mobilepush.NewService: %v", err)
	}
	t.Cleanup(svc.Close)
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatalf("svc.RegisterJobs: %v", err)
	}
	if err := mgr.Start(t.Context()); err != nil {
		t.Fatalf("mgr.Start: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Shutdown(context.Background()) })
	h.svc = svc
	return h
}

func (h *deliverHarness) seedUser(t *testing.T, email, username string, isAdmin bool) (string, string) {
	t.Helper()
	userID := id.MustNew(id.PrefixUser)
	wsID := "ws_" + strings.TrimPrefix(userID, "usr_")
	nowStr := db.FormatTime(h.clock.Now().UTC())
	adminFlag := int64(0)
	if isAdmin {
		adminFlag = 1
	}
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID:           userID,
			Email:        email,
			Username:     username,
			DisplayName:  username,
			PasswordHash: sql.NullString{String: "hash", Valid: true},
			IsAdmin:      adminFlag,
			Status:       "active",
			StorageSlug:  username,
			CreatedAt:    nowStr,
			UpdatedAt:    nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID:        wsID,
			UserID:    userID,
			CreatedAt: nowStr,
		}); err != nil {
			return err
		}
		return h.crypto.EnsureUserDEKTx(ctx, q, userID)
	}); err != nil {
		t.Fatalf("seedUser(%s): %v", username, err)
	}
	return userID, wsID
}

func (h *deliverHarness) seedOAuthFamily(t *testing.T, userID, label, platform string) string {
	t.Helper()
	u, err := uuid.NewV7()
	if err != nil {
		t.Fatal(err)
	}
	famID := "oaf_" + u.String()
	nowStr := db.FormatTime(h.clock.Now().UTC())
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		return q.InsertOAuthFamily(ctx, sqlcgen.InsertOAuthFamilyParams{
			ID:             famID,
			ClientID:       auth.ClientIDMobile,
			UserID:         userID,
			CreatedAt:      nowStr,
			DeviceName:     label,
			DevicePlatform: platform,
			AppVersion:     "1.0.0",
		})
	}); err != nil {
		t.Fatalf("seedOAuthFamily: %v", err)
	}
	return famID
}

func (h *deliverHarness) setPrefs(p mobilepush.WorkspacePreferences) {
	h.prefsMu.Lock()
	h.prefs = p
	h.prefsMu.Unlock()
}

func (h *deliverHarness) setRelayHook(fn func(w http.ResponseWriter, r *http.Request) bool) {
	h.hookMu.Lock()
	h.relayHook = fn
	h.hookMu.Unlock()
}

func (h *deliverHarness) enroll(t *testing.T, p *authctx.Principal) string {
	t.Helper()
	st, err := h.svc.Enroll(t.Context(), p, nil, "127.0.0.1")
	if err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	return *st.RelayInstanceID
}

func (h *deliverHarness) registerActiveDevice(
	t *testing.T,
	userID, wsID, platform, token, label, tz string,
) mobilepush.Device {
	t.Helper()
	famID := h.seedOAuthFamily(t, userID, label, platform)
	p := &authctx.Principal{
		UserID:        userID,
		WorkspaceID:   wsID,
		AuthKind:      authctx.AuthKindOAuthBearer,
		OAuthFamilyID: famID,
		Scopes:        []string{auth.ScopeRead, auth.ScopeWrite},
	}
	priv, pub := newTestDeviceKey(t)
	appID := "com.tumbleweedlabs.outpost"
	apnsEnv := ""
	if platform == wire.PlatformIOS {
		apnsEnv = wire.APNsEnvProduction
	}
	sig, err := wire.SignES256(priv, wire.DeviceRegisterSigningPayload(platform, wire.SHA256Hex(token), appID, 1))
	if err != nil {
		t.Fatalf("SignES256: %v", err)
	}
	res, err := h.svc.RegisterDevice(t.Context(), p, mobilepush.RegisterDeviceInput{
		Platform:           platform,
		DeviceToken:        token,
		AppID:              appID,
		APNsEnvironment:    apnsEnv,
		DeviceLabel:        label,
		DevicePublicKeyAlg: wire.DeviceKeyAlgES256,
		DevicePublicKey:    pub,
		KeyCounter:         1,
		DeviceSignature:    sig,
		Timezone:           tz,
	})
	if err != nil {
		t.Fatalf("RegisterDevice(%s): %v", platform, err)
	}
	if !res.ChallengePending {
		return res.Device
	}
	chal, ok := h.upstream.lastChallenge()
	if !ok {
		t.Fatal("missing challenge push")
	}
	vsig, err := wire.SignES256(priv, wire.DeviceChallengeSigningPayload(chal.ChallengeNonce, wire.SHA256Hex(token), chal.InstanceIDHash))
	if err != nil {
		t.Fatalf("SignES256 verify: %v", err)
	}
	dev, err := h.svc.VerifyDevice(t.Context(), p, res.Device.ID, mobilepush.VerifyDeviceInput{
		ChallengeNonce:     chal.ChallengeNonce,
		DevicePublicKeyAlg: wire.DeviceKeyAlgES256,
		DevicePublicKey:    pub,
		DeviceSignature:    vsig,
	})
	if err != nil {
		t.Fatalf("VerifyDevice(%s): %v", platform, err)
	}
	return dev
}

func (h *deliverHarness) waitDeliverJob(t *testing.T, wantStatus jobs.Status) jobs.Job {
	t.Helper()
	select {
	case j := <-h.jobDoneCh:
		if j.Status != wantStatus {
			t.Fatalf("deliver job %s status = %q (err=%v), want %q", j.ID, j.Status, j.LastError, wantStatus)
		}
		return j
	case <-t.Context().Done():
		t.Fatalf("timed out waiting for %s job with status %q", mobilepush.JobKindDeliver, wantStatus)
		return jobs.Job{}
	}
}

func seedDeliverMailMessage(t *testing.T, store *db.Store, wsID string, isRead int64, folderRole string) string {
	t.Helper()
	nowStr := db.FormatTime(time.Date(2026, 12, 10, 11, 0, 0, 0, time.UTC))
	acctID := id.MustNew(id.PrefixMailAccount)
	folderID := id.MustNew(id.PrefixMailFolder)
	msgID := id.MustNew(id.PrefixMessage)
	threadID := "mth_" + uuid.NewString()
	unreadCount := int64(0)
	if isRead == 0 && folderRole == "inbox" {
		unreadCount = 1
	}
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.CreateMailAccount(ctx, sqlcgen.CreateMailAccountParams{
			ID: acctID, WorkspaceID: wsID, Name: "Personal", Email: "alice@example.test",
			Color: "#3b82f6", Provider: "imap", Protocol: "imap", AuthKind: "password",
			ImapHost: "imap.example.test", ImapPort: 993, ImapSecurity: "tls", ImapUsername: "alice@example.test",
			SmtpHost: "smtp.example.test", SmtpPort: 465, SmtpSecurity: "tls", SmtpUsername: "alice@example.test",
			CredentialCipher: "enc", State: "ready", CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.UpsertMailFolder(ctx, sqlcgen.UpsertMailFolderParams{
			ID: folderID, WorkspaceID: wsID, MailAccountID: acctID,
			ImapName: "INBOX", DisplayName: "Inbox", Delimiter: "/", Role: folderRole,
			UnreadCount: unreadCount, TotalCount: 1, LastSyncedAt: nowStr, CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		_, err := q.UpsertMailMessage(ctx, sqlcgen.UpsertMailMessageParams{
			ID: msgID, WorkspaceID: wsID, MailAccountID: acctID, FolderID: folderID,
			Uidvalidity: 1, Uid: 1, ThreadID: threadID,
			MessageIDHeader: "<" + msgID + "@example.test>",
			ReferencesJson:  "[]", Subject: "Hello", FromName: "Sender", FromAddress: "sender@example.test",
			FromJson: "[]", ToJson: "[]", CcJson: "[]", BccJson: "[]", ReplyToJson: "[]",
			SentAt: nowStr, ReceivedAt: nowStr, Snippet: "Body",
			BodyStructureJson: "{}", AttachmentsJson: "[]",
			IsRead: isRead, IsDraft: 0, FlagsJson: "[]", CreatedAt: nowStr, UpdatedAt: nowStr,
		})
		return err
	}); err != nil {
		t.Fatalf("seedDeliverMailMessage: %v", err)
	}
	return msgID
}

func seedDeliverTask(t *testing.T, store *db.Store, wsID, dueDate string) string {
	t.Helper()
	nowStr := db.FormatTime(time.Date(2026, 12, 10, 11, 0, 0, 0, time.UTC))
	colID := id.MustNew(id.PrefixTaskColumn)
	taskID := id.MustNew(id.PrefixTask)
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertTaskColumn(ctx, sqlcgen.InsertTaskColumnParams{
			ID: colID, WorkspaceID: wsID, Name: "Inbox", Role: "inbox", Position: "a0",
			CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		_, err := q.InsertTask(ctx, sqlcgen.InsertTaskParams{
			ID: taskID, WorkspaceID: wsID, ColumnID: colID, TaskNumber: 1,
			Title: "Due Task", Priority: "none",
			DueDate:            sql.NullString{String: dueDate, Valid: true},
			RecurrenceInterval: 1, RecurrenceWeekdays: "[]",
			ReminderKind: "at_time", FollowKind: "", Position: "a0",
			CreatedAt: nowStr, UpdatedAt: nowStr,
		})
		return err
	}); err != nil {
		t.Fatalf("seedDeliverTask: %v", err)
	}
	return taskID
}

func seedDeliverCalendarEvent(t *testing.T, store *db.Store, wsID string) string {
	t.Helper()
	calID := id.MustNew(id.PrefixCalendar)
	evID := id.MustNew(id.PrefixEvent)
	ical := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:ev-1@example.test\r\nSUMMARY:Team Sync\r\nDTSTART:20261210T120000Z\r\nDTEND:20261210T123000Z\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.CreateCalendar(ctx, sqlcgen.CreateCalendarParams{
			ID: calID, WorkspaceID: wsID, Slug: "personal", Name: "Personal", Color: "#2563eb",
		}); err != nil {
			return err
		}
		_, err := q.CreateCalendarEvent(ctx, sqlcgen.CreateCalendarEventParams{
			ID: evID, WorkspaceID: wsID, CalendarID: calID, Uid: "ev-1@example.test",
			Ical: ical, Summary: "Team Sync", StartsAt: "2026-12-10T12:00:00Z", EndsAt: "2026-12-10T12:30:00Z",
		})
		return err
	}); err != nil {
		t.Fatalf("seedDeliverCalendarEvent: %v", err)
	}
	return evID
}

func allocateTestRef(t *testing.T, store *db.Store, now time.Time, wsID, userID string, target webpush.NotificationTarget) webpush.NotificationRef {
	t.Helper()
	var ref webpush.NotificationRef
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		ref, err = webpush.AllocateNotificationRefTx(ctx, q, now, wsID, userID, target)
		return err
	}); err != nil {
		t.Fatalf("AllocateNotificationRefTx: %v", err)
	}
	return ref
}

func TestDeliverNotifySuccessBadgeAndTTL(t *testing.T) {
	t.Parallel()

	h := newDeliverHarness(t)
	aliceID, aliceWS := h.seedUser(t, "alice@example.test", "alice", true)
	h.enroll(t, &authctx.Principal{UserID: aliceID, WorkspaceID: aliceWS, IsAdmin: true})

	iosDev := h.registerActiveDevice(t, aliceID, aliceWS, wire.PlatformIOS, "apns-deliver-1", "Alice iPhone", "UTC")
	andDev := h.registerActiveDevice(t, aliceID, aliceWS, wire.PlatformAndroid, "fcm-deliver-1", "Alice Pixel", "UTC")

	// Seed 1 unread Inbox mail + 1 due-today task -> badge count should be 2 when badge_mode == "count".
	msgID := seedDeliverMailMessage(t, h.store, aliceWS, 0, "inbox")
	taskID := seedDeliverTask(t, h.store, aliceWS, "2026-12-10")
	evID := seedDeliverCalendarEvent(t, h.store, aliceWS)

	h.setPrefs(mobilepush.WorkspacePreferences{BadgeMode: "count", Timezone: "UTC"})

	mailRef := allocateTestRef(t, h.store, h.clock.Now(), aliceWS, aliceID, webpush.NotificationTarget{
		EventType:  webpush.EventTypeMail,
		ResourceID: msgID,
	})
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		n, err := h.svc.EnqueueNotificationForDeviceIDsTx(ctx, q, aliceWS, []string{iosDev.ID, andDev.ID}, mailRef, "mail:"+msgID)
		if err != nil {
			return err
		}
		if n != 2 {
			t.Fatalf("enqueued = %d, want 2", n)
		}
		return nil
	}); err != nil {
		t.Fatalf("EnqueueNotificationForDeviceIDsTx(mail): %v", err)
	}

	h.waitDeliverJob(t, jobs.StatusSucceeded)
	h.waitDeliverJob(t, jobs.StatusSucceeded)

	msgs := h.upstream.snapshotNonChallenge()
	if len(msgs) != 2 {
		t.Fatalf("upstream messages = %d, want 2: %+v", len(msgs), msgs)
	}
	var gotIOS, gotAnd pushrelay.UpstreamMessage
	for _, m := range msgs {
		if m.Platform == wire.PlatformIOS {
			gotIOS = m
		} else {
			gotAnd = m
		}
	}
	if gotIOS.Op != wire.OpNotify || gotIOS.Reference != mailRef.Reference || gotIOS.CollapseID != mailRef.CollapseID {
		t.Fatalf("unexpected iOS mail msg: %+v", gotIOS)
	}
	if gotIOS.Badge == nil || *gotIOS.Badge != 2 {
		t.Fatalf("iOS badge = %v, want 2 (1 unread mail + 1 due task)", gotIOS.Badge)
	}
	if gotIOS.TTLSeconds == nil || *gotIOS.TTLSeconds != wire.DefaultMailTTLSeconds {
		t.Fatalf("iOS mail ttl_seconds = %v, want %d", gotIOS.TTLSeconds, wire.DefaultMailTTLSeconds)
	}
	if gotAnd.Badge != nil {
		t.Fatalf("Android must not receive badge, got %v", *gotAnd.Badge)
	}
	if gotAnd.TTLSeconds == nil || *gotAnd.TTLSeconds != wire.DefaultMailTTLSeconds {
		t.Fatalf("Android mail ttl_seconds = %v, want %d", gotAnd.TTLSeconds, wire.DefaultMailTTLSeconds)
	}

	// Verify last_push_at was updated on both devices.
	devs, err := h.svc.ListDevices(t.Context(), aliceWS, "")
	if err != nil {
		t.Fatalf("ListDevices: %v", err)
	}
	for _, d := range devs {
		if d.LastPushAt == nil {
			t.Fatalf("device %s (%s) last_push_at is nil after 2xx notify", d.ID, d.Platform)
		}
	}

	// Switch badge_mode to "dot" and send a calendar_reminder -> iOS badge omitted, TTL == 3600s.
	h.setPrefs(mobilepush.WorkspacePreferences{BadgeMode: "dot", Timezone: "UTC"})
	calRef := allocateTestRef(t, h.store, h.clock.Now(), aliceWS, aliceID, webpush.NotificationTarget{
		EventType:  webpush.EventTypeCalendarReminder,
		ResourceID: evID,
	})
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := h.svc.EnqueueNotificationForDeviceIDsTx(ctx, q, aliceWS, []string{iosDev.ID}, calRef, "cal:"+evID)
		return err
	}); err != nil {
		t.Fatalf("enqueue calendar: %v", err)
	}
	h.waitDeliverJob(t, jobs.StatusSucceeded)
	msgs = h.upstream.snapshotNonChallenge()
	lastCal := msgs[len(msgs)-1]
	if lastCal.EventType != wire.EventTypeCalendarReminder || lastCal.Badge != nil {
		t.Fatalf("iOS calendar reminder with badge_mode=dot: %+v, want nil badge", lastCal)
	}
	if lastCal.TTLSeconds == nil || *lastCal.TTLSeconds != wire.DefaultReminderTTLSeconds {
		t.Fatalf("calendar reminder ttl_seconds = %v, want %d", lastCal.TTLSeconds, wire.DefaultReminderTTLSeconds)
	}

	// Task reminder also uses 1h TTL (3600s).
	taskRef := allocateTestRef(t, h.store, h.clock.Now(), aliceWS, aliceID, webpush.NotificationTarget{
		EventType:  webpush.EventTypeTaskReminder,
		ResourceID: taskID,
	})
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := h.svc.EnqueueNotificationForDeviceIDsTx(ctx, q, aliceWS, []string{andDev.ID}, taskRef, "tsk:"+taskID)
		return err
	}); err != nil {
		t.Fatalf("enqueue task: %v", err)
	}
	h.waitDeliverJob(t, jobs.StatusSucceeded)
	msgs = h.upstream.snapshotNonChallenge()
	lastTask := msgs[len(msgs)-1]
	if lastTask.EventType != wire.EventTypeTaskReminder || lastTask.TTLSeconds == nil || *lastTask.TTLSeconds != wire.DefaultReminderTTLSeconds {
		t.Fatalf("task reminder msg = %+v, want ttl_seconds=%d", lastTask, wire.DefaultReminderTTLSeconds)
	}
}

func TestDeliverLastPushAtOnlyUpdatedOnVisibleNotify(t *testing.T) {
	t.Parallel()

	h := newDeliverHarness(t)
	aliceID, aliceWS := h.seedUser(t, "alice@example.test", "alice", true)
	h.enroll(t, &authctx.Principal{UserID: aliceID, WorkspaceID: aliceWS, IsAdmin: true})

	iosDev := h.registerActiveDevice(t, aliceID, aliceWS, wire.PlatformIOS, "apns-lastpush-1", "Alice iPhone", "UTC")
	andDev := h.registerActiveDevice(t, aliceID, aliceWS, wire.PlatformAndroid, "fcm-lastpush-1", "Alice Pixel", "UTC")

	getRow := func(devID string) sqlcgen.MobilePushDevice {
		t.Helper()
		row, err := h.store.Queries().GetMobilePushDevice(t.Context(), sqlcgen.GetMobilePushDeviceParams{
			WorkspaceID: aliceWS,
			ID:          devID,
		})
		if err != nil {
			t.Fatalf("GetMobilePushDevice(%s): %v", devID, err)
		}
		return row
	}

	// 1. Before any notify, silent Android dismiss and iOS sweep must leave last_push_at NULL,
	//    while iOS sweep still stamps last_sweep_push_at.
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := h.svc.EnqueueDismissalsTx(ctx, q, aliceWS, []string{wire.MustNewCollapseID()}, h.clock.Now())
		return err
	}); err != nil {
		t.Fatalf("EnqueueDismissalsTx(initial): %v", err)
	}
	h.waitDeliverJob(t, jobs.StatusSucceeded)
	h.waitDeliverJob(t, jobs.StatusSucceeded)

	andBefore := getRow(andDev.ID)
	if andBefore.LastPushAt.Valid {
		t.Fatalf("Android last_push_at = %q after silent dismiss, want NULL", andBefore.LastPushAt.String)
	}
	iosBefore := getRow(iosDev.ID)
	if iosBefore.LastPushAt.Valid {
		t.Fatalf("iOS last_push_at = %q after silent sweep, want NULL", iosBefore.LastPushAt.String)
	}
	if !iosBefore.LastSweepPushAt.Valid {
		t.Fatal("iOS last_sweep_push_at is NULL after silent sweep, want stamped")
	}

	// 2. Visible op="notify" stamps last_push_at on both iOS and Android.
	h.clock.Advance(5 * time.Minute)
	notifyTime := db.FormatTime(h.clock.Now().UTC())
	msgID := seedDeliverMailMessage(t, h.store, aliceWS, 0, "inbox")
	mailRef := allocateTestRef(t, h.store, h.clock.Now(), aliceWS, aliceID, webpush.NotificationTarget{
		EventType:  webpush.EventTypeMail,
		ResourceID: msgID,
	})
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := h.svc.EnqueueNotificationForDeviceIDsTx(ctx, q, aliceWS, []string{iosDev.ID, andDev.ID}, mailRef, "mail:"+msgID)
		return err
	}); err != nil {
		t.Fatalf("EnqueueNotificationForDeviceIDsTx: %v", err)
	}
	h.waitDeliverJob(t, jobs.StatusSucceeded)
	h.waitDeliverJob(t, jobs.StatusSucceeded)

	if got := getRow(iosDev.ID).LastPushAt; !got.Valid || got.String != notifyTime {
		t.Fatalf("iOS last_push_at after notify = %+v, want %q", got, notifyTime)
	}
	if got := getRow(andDev.ID).LastPushAt; !got.Valid || got.String != notifyTime {
		t.Fatalf("Android last_push_at after notify = %+v, want %q", got, notifyTime)
	}

	// 3. Subsequent silent Android burst sweep (>10) and post-cooldown iOS sweep MUST NOT
	//    overwrite last_push_at, while iOS last_sweep_push_at advances.
	h.clock.Advance(25 * time.Minute)
	sweepTime := db.FormatTime(h.clock.Now().UTC())
	burstCIDs := make([]string, mobilepush.AndroidDismissBurstThreshold+1)
	for i := range burstCIDs {
		burstCIDs[i] = wire.MustNewCollapseID()
	}
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := h.svc.EnqueueDismissalsTx(ctx, q, aliceWS, burstCIDs, h.clock.Now())
		return err
	}); err != nil {
		t.Fatalf("EnqueueDismissalsTx(burst sweep): %v", err)
	}
	h.waitDeliverJob(t, jobs.StatusSucceeded)
	h.waitDeliverJob(t, jobs.StatusSucceeded)

	andAfter := getRow(andDev.ID)
	if !andAfter.LastPushAt.Valid || andAfter.LastPushAt.String != notifyTime {
		t.Fatalf("Android last_push_at after silent sweep = %+v, want unchanged %q", andAfter.LastPushAt, notifyTime)
	}
	iosAfter := getRow(iosDev.ID)
	if !iosAfter.LastPushAt.Valid || iosAfter.LastPushAt.String != notifyTime {
		t.Fatalf("iOS last_push_at after silent sweep = %+v, want unchanged %q", iosAfter.LastPushAt, notifyTime)
	}
	if !iosAfter.LastSweepPushAt.Valid || iosAfter.LastSweepPushAt.String != sweepTime {
		t.Fatalf("iOS last_sweep_push_at after silent sweep = %+v, want %q", iosAfter.LastSweepPushAt, sweepTime)
	}
}

func TestDeliverSkipsPreSendResolvedAndIneligibleDevice(t *testing.T) {
	t.Parallel()

	h := newDeliverHarness(t)
	aliceID, aliceWS := h.seedUser(t, "alice@example.test", "alice", true)
	h.enroll(t, &authctx.Principal{UserID: aliceID, WorkspaceID: aliceWS, IsAdmin: true})

	iosDev := h.registerActiveDevice(t, aliceID, aliceWS, wire.PlatformIOS, "apns-skip-1", "Alice iPhone", "UTC")
	// Seed an ALREADY-READ mail message so live pre-send check resolves it as true!
	readMsgID := seedDeliverMailMessage(t, h.store, aliceWS, 1, "inbox")
	readRef := allocateTestRef(t, h.store, h.clock.Now(), aliceWS, aliceID, webpush.NotificationTarget{
		EventType:  webpush.EventTypeMail,
		ResourceID: readMsgID,
	})

	beforeReqs := h.relayReqs.Load()
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := h.svc.EnqueueNotificationForDeviceIDsTx(ctx, q, aliceWS, []string{iosDev.ID}, readRef, "mail:"+readMsgID)
		return err
	}); err != nil {
		t.Fatalf("enqueue resolved mail: %v", err)
	}
	h.waitDeliverJob(t, jobs.StatusSucceeded)
	if got := h.relayReqs.Load(); got != beforeReqs {
		t.Fatalf("relay received %d requests for already-resolved ref, want 0", got-beforeReqs)
	}

	// Disable OS notifications on the device -> deliver skips cleanly with zero relay traffic.
	unreadMsgID := seedDeliverMailMessage(t, h.store, aliceWS, 0, "inbox")
	unreadRef := allocateTestRef(t, h.store, h.clock.Now(), aliceWS, aliceID, webpush.NotificationTarget{
		EventType:  webpush.EventTypeMail,
		ResourceID: unreadMsgID,
	})
	osOff := false
	if _, err := h.svc.PatchDevice(t.Context(), &authctx.Principal{UserID: aliceID, WorkspaceID: aliceWS}, iosDev.ID, mobilepush.PatchDeviceInput{
		OSNotificationsEnabled: &osOff,
	}); err != nil {
		t.Fatalf("PatchDevice(os_notifications_enabled=false): %v", err)
	}
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := h.svc.EnqueueNotificationForDeviceIDsTx(ctx, q, aliceWS, []string{iosDev.ID}, unreadRef, "mail:"+unreadMsgID)
		return err
	}); err != nil {
		t.Fatalf("enqueue ineligible device: %v", err)
	}
	h.waitDeliverJob(t, jobs.StatusSucceeded)
	if got := h.relayReqs.Load(); got != beforeReqs {
		t.Fatalf("relay received %d requests for os_notifications_enabled=false device, want 0", got-beforeReqs)
	}
}

func TestDeliverRelayErrorHandling(t *testing.T) {
	t.Parallel()

	t.Run("410_device_unregistered_deletes_row_without_outbox_leak", func(t *testing.T) {
		t.Parallel()
		h := newDeliverHarness(t)
		aliceID, aliceWS := h.seedUser(t, "alice@example.test", "alice", true)
		h.enroll(t, &authctx.Principal{UserID: aliceID, WorkspaceID: aliceWS, IsAdmin: true})
		dev := h.registerActiveDevice(t, aliceID, aliceWS, wire.PlatformIOS, "apns-dead-410", "Dead iPhone", "UTC")
		msgID := seedDeliverMailMessage(t, h.store, aliceWS, 0, "inbox")
		ref := allocateTestRef(t, h.store, h.clock.Now(), aliceWS, aliceID, webpush.NotificationTarget{
			EventType:  webpush.EventTypeMail,
			ResourceID: msgID,
		})

		h.upstream.setNextErr(func(msg pushrelay.UpstreamMessage) error {
			if msg.Op == wire.OpNotify {
				return pushrelay.ErrDeviceUnregistered
			}
			return nil
		})
		if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
			_, err := h.svc.EnqueueNotificationForDeviceIDsTx(ctx, q, aliceWS, []string{dev.ID}, ref, "mail:"+msgID)
			return err
		}); err != nil {
			t.Fatal(err)
		}
		h.waitDeliverJob(t, jobs.StatusSucceeded)

		devs, err := h.svc.ListDevices(t.Context(), aliceWS, "")
		if err != nil {
			t.Fatal(err)
		}
		if len(devs) != 0 {
			t.Fatalf("device was not deleted on 410 device_unregistered: %+v", devs)
		}
		outboxCount, err := h.store.Queries().CountMobilePushUnregisterOutbox(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		if outboxCount != 0 {
			t.Fatalf("unregister outbox count = %d, want 0 after relay-reported 410 device_unregistered", outboxCount)
		}
	})

	t.Run("410_device_rebound_deletes_row", func(t *testing.T) {
		t.Parallel()
		h := newDeliverHarness(t)
		aliceID, aliceWS := h.seedUser(t, "alice@example.test", "alice", true)
		h.enroll(t, &authctx.Principal{UserID: aliceID, WorkspaceID: aliceWS, IsAdmin: true})
		dev := h.registerActiveDevice(t, aliceID, aliceWS, wire.PlatformIOS, "apns-rebound-410", "Moved iPhone", "UTC")
		msgID := seedDeliverMailMessage(t, h.store, aliceWS, 0, "inbox")
		ref := allocateTestRef(t, h.store, h.clock.Now(), aliceWS, aliceID, webpush.NotificationTarget{
			EventType:  webpush.EventTypeMail,
			ResourceID: msgID,
		})

		h.setRelayHook(func(w http.ResponseWriter, r *http.Request) bool {
			if r.URL.Path == "/v1/push/send" {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusGone)
				_, _ = w.Write([]byte(`{"error":"device_rebound","message":"rebound to another instance"}`))
				return true
			}
			return false
		})
		if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
			_, err := h.svc.EnqueueNotificationForDeviceIDsTx(ctx, q, aliceWS, []string{dev.ID}, ref, "mail:"+msgID)
			return err
		}); err != nil {
			t.Fatal(err)
		}
		h.waitDeliverJob(t, jobs.StatusSucceeded)

		devs, err := h.svc.ListDevices(t.Context(), aliceWS, "")
		if err != nil {
			t.Fatal(err)
		}
		if len(devs) != 0 {
			t.Fatalf("device was not deleted on 410 device_rebound: %+v", devs)
		}
	})

	t.Run("410_device_not_registered_marks_needs_reregister", func(t *testing.T) {
		t.Parallel()
		h := newDeliverHarness(t)
		aliceID, aliceWS := h.seedUser(t, "alice@example.test", "alice", true)
		relayID := h.enroll(t, &authctx.Principal{UserID: aliceID, WorkspaceID: aliceWS, IsAdmin: true})
		const tok = "apns-pruned-410"
		dev := h.registerActiveDevice(t, aliceID, aliceWS, wire.PlatformIOS, tok, "Pruned iPhone", "UTC")
		// Remove binding on relay so /v1/push/send returns 410 device_not_registered.
		if err := h.relayStore.UnregisterDevice(t.Context(), relayID, wire.PlatformIOS, wire.SHA256Hex(tok)); err != nil {
			t.Fatal(err)
		}
		msgID := seedDeliverMailMessage(t, h.store, aliceWS, 0, "inbox")
		ref := allocateTestRef(t, h.store, h.clock.Now(), aliceWS, aliceID, webpush.NotificationTarget{
			EventType:  webpush.EventTypeMail,
			ResourceID: msgID,
		})
		if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
			_, err := h.svc.EnqueueNotificationForDeviceIDsTx(ctx, q, aliceWS, []string{dev.ID}, ref, "mail:"+msgID)
			return err
		}); err != nil {
			t.Fatal(err)
		}
		h.waitDeliverJob(t, jobs.StatusSucceeded)

		row, err := h.store.Queries().GetMobilePushDevice(t.Context(), sqlcgen.GetMobilePushDeviceParams{
			WorkspaceID: aliceWS,
			ID:          dev.ID,
		})
		if err != nil {
			t.Fatal(err)
		}
		if row.RegistrationState != mobilepush.RegistrationStateNeedsReregister {
			t.Fatalf("registration_state = %q, want needs_reregister", row.RegistrationState)
		}
	})

	t.Run("403_instance_revoked_halts_permanently", func(t *testing.T) {
		t.Parallel()
		h := newDeliverHarness(t)
		aliceID, aliceWS := h.seedUser(t, "alice@example.test", "alice", true)
		relayID := h.enroll(t, &authctx.Principal{UserID: aliceID, WorkspaceID: aliceWS, IsAdmin: true})
		dev := h.registerActiveDevice(t, aliceID, aliceWS, wire.PlatformIOS, "apns-revoked-403", "Revoked iPhone", "UTC")
		if err := h.relayStore.RevokeInstance(t.Context(), relayID, "abuse"); err != nil {
			t.Fatal(err)
		}
		msgID := seedDeliverMailMessage(t, h.store, aliceWS, 0, "inbox")
		ref := allocateTestRef(t, h.store, h.clock.Now(), aliceWS, aliceID, webpush.NotificationTarget{
			EventType:  webpush.EventTypeMail,
			ResourceID: msgID,
		})
		if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
			_, err := h.svc.EnqueueNotificationForDeviceIDsTx(ctx, q, aliceWS, []string{dev.ID}, ref, "mail:"+msgID)
			return err
		}); err != nil {
			t.Fatal(err)
		}
		h.waitDeliverJob(t, jobs.StatusSucceeded)

		st, err := h.svc.Status(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		if st.Status != mobilepush.StatusRevoked {
			t.Fatalf("status = %q, want revoked", st.Status)
		}
		if h.svc.CanDeliver() {
			t.Fatal("CanDeliver() = true after 403 instance_revoked, want false")
		}
	})

	t.Run("404_instance_not_found_reenrolls_and_marks_needs_reregister", func(t *testing.T) {
		t.Parallel()
		h := newDeliverHarness(t)
		aliceID, aliceWS := h.seedUser(t, "alice@example.test", "alice", true)
		firstID := h.enroll(t, &authctx.Principal{UserID: aliceID, WorkspaceID: aliceWS, IsAdmin: true})
		dev := h.registerActiveDevice(t, aliceID, aliceWS, wire.PlatformIOS, "apns-404-dev", "Quiet iPhone", "UTC")

		// Advance 31 days and prune the Instance on the relay.
		h.clock.Advance(31 * 24 * time.Hour)
		if _, err := h.relayStore.Prune(t.Context(), 90*24*time.Hour, 30*24*time.Hour); err != nil {
			t.Fatal(err)
		}
		msgID := seedDeliverMailMessage(t, h.store, aliceWS, 0, "inbox")
		ref := allocateTestRef(t, h.store, h.clock.Now(), aliceWS, aliceID, webpush.NotificationTarget{
			EventType:  webpush.EventTypeMail,
			ResourceID: msgID,
		})
		if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
			_, err := h.svc.EnqueueNotificationForDeviceIDsTx(ctx, q, aliceWS, []string{dev.ID}, ref, "mail:"+msgID)
			return err
		}); err != nil {
			t.Fatal(err)
		}
		h.waitDeliverJob(t, jobs.StatusSucceeded)

		st, err := h.svc.Status(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		if st.Status != mobilepush.StatusEnabled || st.RelayInstanceID == nil || *st.RelayInstanceID == firstID {
			t.Fatalf("expected auto-re-enrolled relay_instance_id != %q, got %+v", firstID, st)
		}
		row, err := h.store.Queries().GetMobilePushDevice(t.Context(), sqlcgen.GetMobilePushDeviceParams{
			WorkspaceID: aliceWS,
			ID:          dev.ID,
		})
		if err != nil {
			t.Fatal(err)
		}
		if row.RegistrationState != mobilepush.RegistrationStateNeedsReregister {
			t.Fatalf("registration_state = %q, want needs_reregister", row.RegistrationState)
		}
	})

	t.Run("429_and_503_retry_via_pool_io", func(t *testing.T) {
		t.Parallel()
		h := newDeliverHarness(t)
		aliceID, aliceWS := h.seedUser(t, "alice@example.test", "alice", true)
		h.enroll(t, &authctx.Principal{UserID: aliceID, WorkspaceID: aliceWS, IsAdmin: true})
		dev := h.registerActiveDevice(t, aliceID, aliceWS, wire.PlatformAndroid, "fcm-retry-1", "Retry Pixel", "UTC")
		msgID := seedDeliverMailMessage(t, h.store, aliceWS, 0, "inbox")
		ref := allocateTestRef(t, h.store, h.clock.Now(), aliceWS, aliceID, webpush.NotificationTarget{
			EventType:  webpush.EventTypeMail,
			ResourceID: msgID,
		})

		var attempt atomic.Int32
		retryQueued := make(chan jobs.Job, 4)
		h.jobs.SetOnAdminJobUpdated(func(j jobs.Job) {
			if j.Kind != mobilepush.JobKindDeliver {
				return
			}
			if j.Status == jobs.StatusQueued && j.Attempts > 0 {
				select {
				case retryQueued <- j:
				default:
				}
			}
			if j.Status == jobs.StatusSucceeded || j.Status == jobs.StatusFailed {
				select {
				case h.jobDoneCh <- j:
				default:
				}
			}
		})
		h.setRelayHook(func(w http.ResponseWriter, r *http.Request) bool {
			if r.URL.Path != "/v1/push/send" {
				return false
			}
			n := attempt.Add(1)
			if n == 1 {
				w.Header().Set("Retry-After", "120")
				w.WriteHeader(http.StatusTooManyRequests)
				_, _ = w.Write([]byte(`{"error":"rate_limited","message":"slow down"}`))
				return true
			}
			if n == 2 {
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":"upstream_error","message":"try again"}`))
				return true
			}
			return false
		})

		retryStart := h.clock.Now().UTC()
		if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
			_, err := h.svc.EnqueueNotificationForDeviceIDsTx(ctx, q, aliceWS, []string{dev.ID}, ref, "mail:"+msgID)
			return err
		}); err != nil {
			t.Fatal(err)
		}

		// Wait for attempt 1 (429 Retry-After: 120) to requeue, verify Retry-After is honored, then advance clock.
		var retry1 jobs.Job
		select {
		case retry1 = <-retryQueued:
		case <-t.Context().Done():
			t.Fatal("timed out waiting for retry after 429")
		}
		if retry1.RunAt.Before(retryStart.Add(120 * time.Second)) {
			t.Fatalf("429 retry run_at = %v, want >= %v (honoring Retry-After: 120)", retry1.RunAt, retryStart.Add(120*time.Second))
		}
		h.clock.Advance(120 * time.Second)

		// Wait for attempt 2 (503) to requeue, then advance clock past backoff.
		select {
		case <-retryQueued:
		case <-t.Context().Done():
			t.Fatal("timed out waiting for retry after 503")
		}
		h.clock.Advance(60 * time.Second)

		j := h.waitDeliverJob(t, jobs.StatusSucceeded)
		if j.MaxAttempts != 5 {
			t.Fatalf("MaxAttempts = %d, want 5", j.MaxAttempts)
		}
		if got := attempt.Load(); got != 3 {
			t.Fatalf("relay send attempts = %d, want 3", got)
		}
	})
}

func TestDeliverSingleDeviceStatusAndGoneSyncChanges(t *testing.T) {
	t.Parallel()
	h := newDeliverHarness(t)

	aliceUser, aliceWS := h.seedUser(t, "alice-deliv-sync@example.test", "alice-deliv-sync", true)
	h.enroll(t, &authctx.Principal{UserID: aliceUser, WorkspaceID: aliceWS, IsAdmin: true})

	// Subtest 1: Relay 410 device_not_registered marks single device needs_reregister and emits OpUpsert.
	dev1 := h.registerActiveDevice(t, aliceUser, aliceWS, wire.PlatformIOS, "tok-410-not-reg-sync", "Alice iPhone", "UTC")
	// Drain register + verify changes.
	for len(h.changeCh) > 0 {
		<-h.changeCh
	}
	h.takeChanges()

	msgID1 := seedDeliverMailMessage(t, h.store, aliceWS, 0, "inbox")
	ref1 := allocateTestRef(t, h.store, h.clock.Now(), aliceWS, aliceUser, webpush.NotificationTarget{
		EventType:  webpush.EventTypeMail,
		ResourceID: msgID1,
	})

	h.setRelayHook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path != "/v1/push/send" {
			return false
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusGone)
		_, _ = w.Write([]byte(`{"error":"device_not_registered","message":"missing"}`))
		return true
	})

	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := h.svc.EnqueueNotificationForDeviceIDsTx(ctx, q, aliceWS, []string{dev1.ID}, ref1, "mail:"+msgID1)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	h.waitDeliverJob(t, jobs.StatusSucceeded)
	ch1 := h.waitChange(t)
	if ch1.WorkspaceID != aliceWS || ch1.Pillar != "settings" || ch1.ResourceType != "push_device" || ch1.ResourceID != dev1.ID || ch1.Op != wsync.OpUpsert {
		t.Fatalf("device_not_registered change = %+v, want ws=%q id=%q op=upsert", ch1, aliceWS, dev1.ID)
	}
	row, err := h.store.Queries().GetMobilePushDevice(t.Context(), sqlcgen.GetMobilePushDeviceParams{
		WorkspaceID: aliceWS, ID: dev1.ID,
	})
	if err != nil || row.RegistrationState != mobilepush.RegistrationStateNeedsReregister {
		t.Fatalf("device state after 410 device_not_registered = (%q, %v), want needs_reregister", row.RegistrationState, err)
	}

	// Subtest 2: Relay 410 device_unregistered deletes device and emits OpDelete.
	h.setRelayHook(nil)
	dev2 := h.registerActiveDevice(t, aliceUser, aliceWS, wire.PlatformAndroid, "tok-410-unreg-sync", "Alice Pixel", "UTC")
	for len(h.changeCh) > 0 {
		<-h.changeCh
	}
	h.takeChanges()

	msgID2 := seedDeliverMailMessage(t, h.store, aliceWS, 0, "inbox")
	ref2 := allocateTestRef(t, h.store, h.clock.Now(), aliceWS, aliceUser, webpush.NotificationTarget{
		EventType:  webpush.EventTypeMail,
		ResourceID: msgID2,
	})

	h.setRelayHook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path != "/v1/push/send" {
			return false
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusGone)
		_, _ = w.Write([]byte(`{"error":"device_unregistered","message":"gone"}`))
		return true
	})

	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := h.svc.EnqueueNotificationForDeviceIDsTx(ctx, q, aliceWS, []string{dev2.ID}, ref2, "mail:"+msgID2)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	h.waitDeliverJob(t, jobs.StatusSucceeded)
	ch2 := h.waitChange(t)
	if ch2.WorkspaceID != aliceWS || ch2.Pillar != "settings" || ch2.ResourceType != "push_device" || ch2.ResourceID != dev2.ID || ch2.Op != wsync.OpDelete {
		t.Fatalf("device_unregistered change = %+v, want ws=%q id=%q op=delete", ch2, aliceWS, dev2.ID)
	}
	if _, err := h.store.Queries().GetMobilePushDevice(t.Context(), sqlcgen.GetMobilePushDeviceParams{
		WorkspaceID: aliceWS, ID: dev2.ID,
	}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected deleted device after 410 device_unregistered, err=%v", err)
	}
}

// Keep unused imports guard happy for sql/errors if needed.
var _ = errors.New
var _ = sql.ErrNoRows

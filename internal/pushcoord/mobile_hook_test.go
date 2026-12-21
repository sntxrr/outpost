package pushcoord

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"encoding/pem"
	"net/http/httptest"
	"os"
	"path/filepath"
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
	"github.com/tumbleweedlabs/outpost/internal/webpush"
)

type coordUpstreamCapture struct {
	mu       sync.Mutex
	messages []pushrelay.UpstreamMessage
}

func (c *coordUpstreamCapture) Send(_ context.Context, msg pushrelay.UpstreamMessage) error {
	c.mu.Lock()
	c.messages = append(c.messages, msg)
	c.mu.Unlock()
	return nil
}

func (c *coordUpstreamCapture) lastChallenge() (pushrelay.UpstreamMessage, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for i := len(c.messages) - 1; i >= 0; i-- {
		if c.messages[i].Op == wire.OpChallenge {
			return c.messages[i], true
		}
	}
	return pushrelay.UpstreamMessage{}, false
}

func TestMobilePushHookMobileOnlyAllFourTriggersAndDismissals(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	// Start at 2027-04-10T16:44:00Z == 09:44 America/Los_Angeles (PDT = UTC-7).
	start := time.Date(2027, 4, 10, 16, 44, 0, 0, time.UTC)
	fc := clock.NewFake(start)
	store := dbtest.Open(t, db.OpenOptions{Clock: fc})
	defer store.Close()

	ring, err := crypto.GenerateMasterKey("k1")
	if err != nil {
		t.Fatalf("GenerateMasterKey: %v", err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, fc)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(cryptoSvc.Close)
	if err := cryptoSvc.EnsureInstanceDEK(ctx); err != nil {
		t.Fatalf("EnsureInstanceDEK: %v", err)
	}

	relayStore, err := pushrelay.OpenStore(ctx, pushrelay.StoreOptions{
		DBPath: filepath.Join(t.TempDir(), "relay.db"),
		Clock:  fc,
	})
	if err != nil {
		t.Fatalf("pushrelay.OpenStore: %v", err)
	}
	t.Cleanup(func() { _ = relayStore.Close() })
	upstream := &coordUpstreamCapture{}
	relaySrv := pushrelay.NewServer(pushrelay.ServerConfig{
		Store:  relayStore,
		Clock:  fc,
		Sender: upstream,
	})
	tlsSrv := httptest.NewTLSServer(relaySrv)
	t.Cleanup(tlsSrv.Close)

	caPath := filepath.Join(t.TempDir(), "relay-ca.pem")
	if err := os.WriteFile(caPath, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: tlsSrv.Certificate().Raw}), 0o600); err != nil {
		t.Fatalf("write ca: %v", err)
	}

	cfg, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_WEB_PUSH_ENABLED":          "false",
			"OUTPOST_MOBILE_PUSH_RELAY_URL":     tlsSrv.URL,
			"OUTPOST_MOBILE_PUSH_RELAY_CA_FILE": caPath,
		},
	})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}
	var cfgAtom atomic.Pointer[config.Config]
	cfgAtom.Store(cfg)

	mgr, err := jobs.NewManager(jobs.Options{Store: store, Clock: fc})
	if err != nil {
		t.Fatalf("jobs.NewManager: %v", err)
	}

	wpSvc, err := webpush.NewService(webpush.Options{
		Store:  store,
		Crypto: cryptoSvc,
		Jobs:   mgr,
		Config: func() *config.Config { return cfgAtom.Load() },
		Clock:  fc,
	})
	if err != nil {
		t.Fatalf("webpush.NewService: %v", err)
	}
	t.Cleanup(wpSvc.Close)
	if err := wpSvc.RegisterJobs(mgr); err != nil {
		t.Fatalf("webpush.RegisterJobs: %v", err)
	}

	mpSvc, err := mobilepush.NewService(mobilepush.Options{
		Store:       store,
		Crypto:      cryptoSvc,
		Jobs:        mgr,
		Config:      func() *config.Config { return cfgAtom.Load() },
		ApplyConfig: func(next *config.Config) { cfgAtom.Store(next) },
		Clock:       fc,
	})
	if err != nil {
		t.Fatalf("mobilepush.NewService: %v", err)
	}
	t.Cleanup(mpSvc.Close)
	if err := mpSvc.RegisterJobs(mgr); err != nil {
		t.Fatalf("mobilepush.RegisterJobs: %v", err)
	}

	coord, err := NewCoordinator(Options{
		Store: store,
		Clock: fc,
		Transports: []Transport{
			NewWebPushTransport(wpSvc),
			NewMobilePushTransport(mpSvc),
		},
		DismissalListeners: []DismissalListener{
			NewMobilePushDismissalListener(mpSvc),
		},
		Preferences: func(_ context.Context, _ string) (WorkspacePreferences, error) {
			return WorkspacePreferences{
				MailNotifications:         true,
				MailFollowUpNotifications: true,
				CalendarNotifications:     true,
				TasksNotifications:        true,
				Timezone:                  "", // empty: must fall back to mobile device timezone!
				TasksDateReminderTime:     "09:00",
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewCoordinator: %v", err)
	}
	t.Cleanup(coord.Close)

	// Before mobile push enrolls (and Web Push is OFF), Coordinator.Enabled() must be false.
	if coord.Enabled() {
		t.Fatal("coord.Enabled() = true before mobile push enrollment with Web Push off")
	}

	// Seed Alice (mobile-only, zero browser subscriptions) and enroll mobile push.
	aliceUser, aliceWS := seedTestWorkspace(t, store, start, "alice")
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return cryptoSvc.EnsureUserDEKTx(ctx, q, aliceUser)
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := mpSvc.Enroll(ctx, &authctx.Principal{UserID: aliceUser, WorkspaceID: aliceWS, IsAdmin: true}, nil, "127.0.0.1"); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if !coord.Enabled() {
		t.Fatal("coord.Enabled() = false after mobile push enrollment, want true even with Web Push off")
	}

	registerActive := func(platform, token, label, tz string) mobilepush.Device {
		t.Helper()
		u, _ := uuid.NewV7()
		famID := "oaf_" + u.String()
		if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			return q.InsertOAuthFamily(ctx, sqlcgen.InsertOAuthFamilyParams{
				ID: famID, ClientID: auth.ClientIDMobile, UserID: aliceUser,
				CreatedAt: db.FormatTime(start), DeviceName: label, DevicePlatform: platform, AppVersion: "1.0.0",
			})
		}); err != nil {
			t.Fatal(err)
		}
		priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		pub, err := wire.EncodeES256PublicKey(&priv.PublicKey)
		if err != nil {
			t.Fatal(err)
		}
		appID := "com.tumbleweedlabs.outpost"
		apnsEnv := ""
		if platform == wire.PlatformIOS {
			apnsEnv = wire.APNsEnvProduction
		}
		sig, err := wire.SignES256(priv, wire.DeviceRegisterSigningPayload(platform, wire.SHA256Hex(token), appID, 1))
		if err != nil {
			t.Fatal(err)
		}
		p := &authctx.Principal{
			UserID: aliceUser, WorkspaceID: aliceWS,
			AuthKind: authctx.AuthKindOAuthBearer, OAuthFamilyID: famID,
			Scopes: []string{auth.ScopeRead, auth.ScopeWrite},
		}
		res, err := mpSvc.RegisterDevice(ctx, p, mobilepush.RegisterDeviceInput{
			Platform: platform, DeviceToken: token, AppID: appID, APNsEnvironment: apnsEnv,
			DeviceLabel: label, DevicePublicKeyAlg: wire.DeviceKeyAlgES256, DevicePublicKey: pub,
			KeyCounter: 1, DeviceSignature: sig, Timezone: tz,
		})
		if err != nil {
			t.Fatalf("RegisterDevice(%s): %v", platform, err)
		}
		chal, ok := upstream.lastChallenge()
		if !ok {
			t.Fatal("missing challenge")
		}
		vsig, err := wire.SignES256(priv, wire.DeviceChallengeSigningPayload(chal.ChallengeNonce, wire.SHA256Hex(token), chal.InstanceIDHash))
		if err != nil {
			t.Fatal(err)
		}
		dev, err := mpSvc.VerifyDevice(ctx, p, res.Device.ID, mobilepush.VerifyDeviceInput{
			ChallengeNonce: chal.ChallengeNonce, DevicePublicKeyAlg: wire.DeviceKeyAlgES256,
			DevicePublicKey: pub, DeviceSignature: vsig,
		})
		if err != nil {
			t.Fatalf("VerifyDevice(%s): %v", platform, err)
		}
		return dev
	}

	iosDev := registerActive(wire.PlatformIOS, "apns-hook-1", "Alice iPhone", "America/Los_Angeles")
	andDev := registerActive(wire.PlatformAndroid, "fcm-hook-1", "Alice Pixel", "America/Los_Angeles")

	// Fallback timezone resolves from mobile devices when zero browser subs exist.
	if gotTZ := coord.WorkspaceFallbackTimezone(ctx, aliceWS); gotTZ != "America/Los_Angeles" {
		t.Fatalf("WorkspaceFallbackTimezone = %q, want America/Los_Angeles", gotTZ)
	}

	// 1. New mail batch of 5 -> capped to MaxMailPushesPerBatch = 3 (3 * 2 devices = 6 mobilepush.deliver jobs).
	msgIDs := []string{
		id.MustNew(id.PrefixMessage),
		id.MustNew(id.PrefixMessage),
		id.MustNew(id.PrefixMessage),
		id.MustNew(id.PrefixMessage),
		id.MustNew(id.PrefixMessage),
	}
	enqMail, err := coord.NotifyNewMail(ctx, aliceWS, msgIDs)
	if err != nil {
		t.Fatalf("NotifyNewMail: %v", err)
	}
	if enqMail != MaxMailPushesPerBatch*2 {
		t.Fatalf("NotifyNewMail enqueued = %d, want %d (3 messages x 2 mobile devices)", enqMail, MaxMailPushesPerBatch*2)
	}

	// 2. Follow-up due -> enqueues 2 mobilepush.deliver jobs.
	mfuID := id.MustNew(id.PrefixMailFollowUp)
	enqFU, err := coord.NotifyMailFollowUp(ctx, aliceWS, mfuID, db.FormatTime(start))
	if err != nil {
		t.Fatalf("NotifyMailFollowUp: %v", err)
	}
	if enqFU != 2 {
		t.Fatalf("NotifyMailFollowUp enqueued = %d, want 2", enqFU)
	}

	// 3. Calendar reminder using mobile device timezone (America/Los_Angeles):
	//    Floating 10:00 local with -PT15M alarm -> due at 09:45 PDT == 16:45Z.
	calID := id.MustNew(id.PrefixCalendar)
	evID := id.MustNew(id.PrefixEvent)
	floatingICS := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:mob-cal@example.test\r\nSUMMARY:LA Standup\r\nDTSTART:20270410T100000\r\nDTEND:20270410T103000\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	taskColID := id.MustNew(id.PrefixTaskColumn)
	taskID := id.MustNew(id.PrefixTask)
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.CreateCalendar(ctx, sqlcgen.CreateCalendarParams{
			ID: calID, WorkspaceID: aliceWS, Slug: "personal", Name: "Personal", Color: "#3b82f6",
		}); err != nil {
			return err
		}
		if _, err := q.CreateCalendarEvent(ctx, sqlcgen.CreateCalendarEventParams{
			ID: evID, WorkspaceID: aliceWS, CalendarID: calID, Uid: "mob-cal@example.test",
			Ical: floatingICS, Summary: "LA Standup", StartsAt: "2027-04-10T10:00:00", EndsAt: "2027-04-10T10:30:00",
		}); err != nil {
			return err
		}
		if _, err := q.InsertTaskColumn(ctx, sqlcgen.InsertTaskColumnParams{
			ID: taskColID, WorkspaceID: aliceWS, Name: "Inbox", Role: "inbox", Position: "a0",
			CreatedAt: db.FormatTime(start), UpdatedAt: db.FormatTime(start),
		}); err != nil {
			return err
		}
		_, err := q.InsertTask(ctx, sqlcgen.InsertTaskParams{
			ID: taskID, WorkspaceID: aliceWS, ColumnID: taskColID, TaskNumber: 1,
			Title: "LA Task", Priority: "none",
			DueDate: sql.NullString{String: "2027-04-10", Valid: true},
			DueTime: sql.NullString{String: "10:00", Valid: true},
			RecurrenceInterval: 1, RecurrenceWeekdays: "[]",
			ReminderKind: "at_time", FollowKind: "", Position: "a0",
			CreatedAt: db.FormatTime(start), UpdatedAt: db.FormatTime(start),
		})
		return err
	}); err != nil {
		t.Fatal(err)
	}

	fc.Advance(time.Minute) // 16:45Z == 09:45 PDT
	enqCal, err := coord.PollCalendarReminders(ctx)
	if err != nil {
		t.Fatalf("PollCalendarReminders: %v", err)
	}
	if enqCal != 2 {
		t.Fatalf("PollCalendarReminders enqueued = %d, want 2", enqCal)
	}

	// 4. Task reminder at 17:00Z == 10:00 PDT.
	fc.Advance(15 * time.Minute)
	enqTask, err := coord.PollTaskReminders(ctx)
	if err != nil {
		t.Fatalf("PollTaskReminders: %v", err)
	}
	if enqTask != 2 {
		t.Fatalf("PollTaskReminders enqueued = %d, want 2", enqTask)
	}

	// 5. Complete the Task and run EvaluateWorkspace -> invokes mobile dismissal listener
	//    atomically inside WriteTx, queueing Android op="dismiss" and iOS op="sweep"!
	if _, err := store.Writer().ExecContext(ctx,
		`UPDATE tasks SET completed_at = ? WHERE id = ?`,
		db.FormatTime(fc.Now().UTC()), taskID,
	); err != nil {
		t.Fatal(err)
	}
	resolved, err := coord.EvaluateWorkspace(ctx, aliceWS)
	if err != nil {
		t.Fatalf("EvaluateWorkspace: %v", err)
	}
	// Notice msgIDs (3) and mfuID (1) have no DB rows so they also evaluate as resolved,
	// plus the completed task (1) => 5 resolved refs total (<= 10 -> individual Android dismiss + 1 iOS sweep)!
	if len(resolved) < 1 {
		t.Fatalf("resolved = %d, want >= 1", len(resolved))
	}

	rows, err := store.Reader().QueryContext(ctx,
		`SELECT payload_json FROM jobs WHERE workspace_id = ? AND kind = ? AND status = 'queued'`,
		aliceWS, mobilepush.JobKindDeliver,
	)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var androidDismissCount, iosSweepCount int
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err != nil {
			t.Fatal(err)
		}
		var jp struct {
			DeviceID string `json:"device_id"`
			Op       string `json:"op"`
		}
		if err := json.Unmarshal([]byte(raw), &jp); err != nil {
			t.Fatal(err)
		}
		if jp.DeviceID == andDev.ID && jp.Op == wire.OpDismiss {
			androidDismissCount++
		}
		if jp.DeviceID == iosDev.ID && jp.Op == wire.OpSweep {
			iosSweepCount++
		}
	}
	if androidDismissCount != len(resolved) {
		t.Fatalf("queued Android op=dismiss jobs = %d, want %d", androidDismissCount, len(resolved))
	}
	if iosSweepCount != 1 {
		t.Fatalf("queued iOS op=sweep jobs = %d, want 1", iosSweepCount)
	}
}

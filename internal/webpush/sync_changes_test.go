package webpush

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"errors"
	"io"
	"strings"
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
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func TestSubscriptionSyncChanges(t *testing.T) {
	t.Parallel()

	clk := clock.NewFake(time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC))
	store := dbtest.Open(t, db.OpenOptions{Clock: clk})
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

	userID := id.MustNew(id.PrefixUser)
	wsID := "ws_" + strings.TrimPrefix(userID, "usr_")
	nowStr := db.FormatTime(clk.Now().UTC())
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "webpush-sync@example.test", Username: "webpush-sync",
			DisplayName: "Web Push Sync", PasswordHash: sql.NullString{String: "hash", Valid: true},
			IsAdmin: 0, Status: "active", StorageSlug: "webpush-sync",
			CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID: wsID, UserID: userID, CreatedAt: nowStr,
		}); err != nil {
			return err
		}
		return cryptoSvc.EnsureUserDEKTx(ctx, q, userID)
	}); err != nil {
		t.Fatalf("seed user: %v", err)
	}

	var (
		mu              sync.Mutex
		changes         []wsync.Change
		postCommitError string
	)
	takeChanges := func() []wsync.Change {
		mu.Lock()
		defer mu.Unlock()
		out := append([]wsync.Change(nil), changes...)
		changes = nil
		return out
	}

	svc, err := NewService(Options{
		Store:  store,
		Crypto: cryptoSvc,
		Config: func() *config.Config { return &config.Config{WebPushEnabled: true} },
		Clock:  clk,
		OnWorkspaceChange: func(ch wsync.Change) {
			rows, qerr := store.Queries().ListWorkspaceChangesSince(t.Context(), sqlcgen.ListWorkspaceChangesSinceParams{
				WorkspaceID: ch.WorkspaceID,
				Seq:         ch.Seq - 1,
				Limit:       10,
			})
			mu.Lock()
			if qerr != nil || len(rows) == 0 || rows[0].Seq != ch.Seq {
				postCommitError = "change not committed when OnWorkspaceChange fired"
			}
			changes = append(changes, ch)
			mu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(svc.Close)

	uaPriv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	authSecret := make([]byte, 16)
	if _, err := io.ReadFull(rand.Reader, authSecret); err != nil {
		t.Fatalf("ReadFull: %v", err)
	}
	p256dh := base64.RawURLEncoding.EncodeToString(uaPriv.PublicKey().Bytes())
	authB64 := base64.RawURLEncoding.EncodeToString(authSecret)

	// 1. Subscribe (insert) -> OpUpsert.
	sub, err := svc.Subscribe(t.Context(), SubscribeInput{
		UserID:      userID,
		WorkspaceID: wsID,
		SessionID:   "ses_1",
		Endpoint:    "https://fcm.googleapis.com/fcm/send/sync-sub-1",
		P256DH:      p256dh,
		Auth:        authB64,
		DeviceLabel: "Chrome Desktop",
		Timezone:    "UTC",
	})
	if err != nil {
		t.Fatalf("Subscribe(insert): %v", err)
	}
	got := takeChanges()
	if len(got) != 1 || got[0].WorkspaceID != wsID || got[0].Pillar != "settings" || got[0].ResourceType != "push_device" || got[0].ResourceID != sub.ID || got[0].Op != wsync.OpUpsert {
		t.Fatalf("Subscribe(insert) changes = %+v", got)
	}

	// 2. Subscribe (update existing endpoint) -> OpUpsert.
	subUpdated, err := svc.Subscribe(t.Context(), SubscribeInput{
		UserID:      userID,
		WorkspaceID: wsID,
		SessionID:   "ses_2",
		Endpoint:    "https://fcm.googleapis.com/fcm/send/sync-sub-1",
		P256DH:      p256dh,
		Auth:        authB64,
		DeviceLabel: "Chrome Desktop Updated",
		Timezone:    "America/Los_Angeles",
	})
	if err != nil || subUpdated.ID != sub.ID {
		t.Fatalf("Subscribe(update) = (%+v, %v)", subUpdated, err)
	}
	got = takeChanges()
	if len(got) != 1 || got[0].WorkspaceID != wsID || got[0].Pillar != "settings" || got[0].ResourceType != "push_device" || got[0].ResourceID != sub.ID || got[0].Op != wsync.OpUpsert {
		t.Fatalf("Subscribe(update) changes = %+v", got)
	}

	// 3. DeleteSubscription -> OpDelete; deleting nonexistent emits nothing.
	if err := svc.DeleteSubscription(t.Context(), wsID, userID, sub.ID); err != nil {
		t.Fatalf("DeleteSubscription: %v", err)
	}
	got = takeChanges()
	if len(got) != 1 || got[0].WorkspaceID != wsID || got[0].Pillar != "settings" || got[0].ResourceType != "push_device" || got[0].ResourceID != sub.ID || got[0].Op != wsync.OpDelete {
		t.Fatalf("DeleteSubscription changes = %+v", got)
	}
	if err := svc.DeleteSubscription(t.Context(), wsID, userID, sub.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("second DeleteSubscription = %v, want ErrNotFound", err)
	}
	if got := takeChanges(); len(got) != 0 {
		t.Fatalf("nonexistent DeleteSubscription emitted %+v, want none", got)
	}

	// 4. Delivery-driven deleteSubscriptionByID (e.g., push service 410 Gone) -> OpDelete.
	sub2, err := svc.Subscribe(t.Context(), SubscribeInput{
		UserID:      userID,
		WorkspaceID: wsID,
		SessionID:   "ses_2",
		Endpoint:    "https://fcm.googleapis.com/fcm/send/sync-sub-gone",
		P256DH:      p256dh,
		Auth:        authB64,
		DeviceLabel: "Expired Browser",
		Timezone:    "UTC",
	})
	if err != nil {
		t.Fatalf("Subscribe(sub2): %v", err)
	}
	takeChanges()

	// Exercise deleteSubscriptionByID directly (same path used on 404/410 Gone and invalid keys).
	if err := svc.deleteSubscriptionByID(t.Context(), wsID, sub2.ID); err != nil {
		t.Fatalf("deleteSubscriptionByID: %v", err)
	}
	got = takeChanges()
	if len(got) != 1 || got[0].WorkspaceID != wsID || got[0].Pillar != "settings" || got[0].ResourceType != "push_device" || got[0].ResourceID != sub2.ID || got[0].Op != wsync.OpDelete {
		t.Fatalf("deleteSubscriptionByID changes = %+v", got)
	}

	// Deleting already-deleted sub via deleteSubscriptionByID emits nothing.
	if err := svc.deleteSubscriptionByID(t.Context(), wsID, sub2.ID); err != nil {
		t.Fatalf("repeat deleteSubscriptionByID: %v", err)
	}
	if got := takeChanges(); len(got) != 0 {
		t.Fatalf("repeat deleteSubscriptionByID emitted %+v, want none", got)
	}

	mu.Lock()
	defer mu.Unlock()
	if postCommitError != "" {
		t.Fatal(postCommitError)
	}
}

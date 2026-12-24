package auth_test

import (
	"context"
	"database/sql"
	"errors"
	"net/http/httptest"
	"net/url"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func TestPushCleanupSyncChanges(t *testing.T) {
	t.Parallel()

	var (
		mu      sync.Mutex
		changes []wsync.Change
	)
	takeChanges := func() []wsync.Change {
		mu.Lock()
		defer mu.Unlock()
		out := append([]wsync.Change(nil), changes...)
		changes = nil
		return out
	}

	f := newTeardownFixtureWithChanges(t, func(ch wsync.Change) {
		mu.Lock()
		changes = append(changes, ch)
		mu.Unlock()
	})

	seedSub := func(t *testing.T, userID, wsID, sessionID, endpoint string) string {
		t.Helper()
		subID := id.MustNew(id.PrefixPushSub)
		nowStr := db.FormatTime(f.clk.Now().UTC())
		if err := f.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
			_, err := q.InsertPushSubscription(ctx, sqlcgen.InsertPushSubscriptionParams{
				ID: subID, UserID: userID, WorkspaceID: wsID, SessionID: sessionID,
				Endpoint: endpoint, KeysCipher: "cipher", DeviceLabel: "Browser",
				CreatedAt: nowStr, Timezone: "UTC",
			})
			return err
		}); err != nil {
			t.Fatalf("seedSub: %v", err)
		}
		return subID
	}

	seedMobileDevice := func(t *testing.T, userID, wsID, familyID, tokenHash string) string {
		t.Helper()
		devID := id.MustNew(id.PrefixMobilePushDevice)
		nowStr := db.FormatTime(f.clk.Now().UTC())
		if err := f.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
			_, err := q.InsertMobilePushDevice(ctx, sqlcgen.InsertMobilePushDeviceParams{
				ID: devID, UserID: userID, WorkspaceID: wsID, OauthFamilyID: familyID,
				Platform: "ios", AppID: "com.tumbleweedlabs.outpost", ApnsEnvironment: "production",
				DeviceLabel: "iPhone", TokenCipher: "cipher", TokenHash: tokenHash,
				DevicePublicKeyAlg: "ES256", DevicePublicKey: "pub", KeyCounter: 1,
				RegistrationState: "active", Enabled: 1, OsNotificationsEnabled: 1,
				Timezone: "UTC", CreatedAt: nowStr, LastSeenAt: sql.NullString{String: nowStr, Valid: true},
			})
			return err
		}); err != nil {
			t.Fatalf("seedMobileDevice: %v", err)
		}
		return devID
	}

	assertDeletedIDs := func(t *testing.T, got []wsync.Change, wsID string, wantIDs ...string) {
		t.Helper()
		if len(got) != len(wantIDs) {
			t.Fatalf("changes = %+v (len %d), want %d (%v)", got, len(got), len(wantIDs), wantIDs)
		}
		seen := make(map[string]bool, len(got))
		for _, ch := range got {
			if ch.WorkspaceID != wsID || ch.Pillar != "settings" || ch.ResourceType != "push_device" || ch.Op != wsync.OpDelete || ch.Seq <= 0 {
				t.Fatalf("unexpected change %+v, want ws=%q settings/push_device delete", ch, wsID)
			}
			seen[ch.ResourceID] = true
		}
		for _, id := range wantIDs {
			if !seen[id] {
				t.Fatalf("missing push_device delete change for %s in %+v", id, got)
			}
		}
	}

	// 1. Browser Logout deletes session push_subscriptions and publishes OpDelete.
	sessLogout, err := f.svc.Login(t.Context(), auth.LoginInput{
		Identifier: "admin@example.test", Password: "correct horse battery staple",
		ClientIP: "198.51.100.1", UserAgent: "Browser/Logout",
	})
	if err != nil {
		t.Fatalf("Login(logout): %v", err)
	}
	subLogout := seedSub(t, f.admin.ID, f.admin.WorkspaceID, sessLogout.Session.ID, "https://fcm.googleapis.com/fcm/send/logout-1")
	if err := f.svc.Logout(t.Context(), f.admin.ID, f.admin.WorkspaceID, sessLogout.Session.ID, "198.51.100.1"); err != nil {
		t.Fatalf("Logout: %v", err)
	}
	assertDeletedIDs(t, takeChanges(), f.admin.WorkspaceID, subLogout)

	// 1b. Browser RevokeSession deletes revoked session push_subscriptions and publishes OpDelete.
	sessRevoke, err := f.svc.Login(t.Context(), auth.LoginInput{
		Identifier: "admin@example.test", Password: "correct horse battery staple",
		ClientIP: "198.51.100.1", UserAgent: "Browser/Revoke",
	})
	if err != nil {
		t.Fatalf("Login(revoke): %v", err)
	}
	subRevoke := seedSub(t, f.admin.ID, f.admin.WorkspaceID, sessRevoke.Session.ID, "https://fcm.googleapis.com/fcm/send/revoke-sess-1")
	if err := f.svc.RevokeSession(t.Context(), f.admin.ID, f.admin.WorkspaceID, sessRevoke.Session.ID, "198.51.100.1"); err != nil {
		t.Fatalf("RevokeSession: %v", err)
	}
	assertDeletedIDs(t, takeChanges(), f.admin.WorkspaceID, subRevoke)

	// 2. Mobile LogoutOAuth deletes mobile_push_devices (and queues outbox) + publishes OpDelete.
	mob1, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDMobile, "com.tumbleweedlabs.outpost:/oauth/callback", "workspace:read offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "iPhone Logout", DevicePlatform: "ios",
	})
	dev1 := seedMobileDevice(t, f.admin.ID, f.admin.WorkspaceID, mob1.FamilyID, "hash-mob-logout-1")
	mobReq := httptest.NewRequest("POST", "/api/v1/auth/logout", nil)
	mobReq.Header.Set("Authorization", "Bearer "+mob1.AccessToken)
	mob1Princip, err := f.svc.Authenticate(t.Context(), mobReq)
	if err != nil {
		t.Fatalf("Authenticate(mob1): %v", err)
	}
	if err := f.svc.LogoutOAuth(t.Context(), mob1Princip, "198.51.100.2"); err != nil {
		t.Fatalf("LogoutOAuth: %v", err)
	}
	assertDeletedIDs(t, takeChanges(), f.admin.WorkspaceID, dev1)
	if outboxCount, err := f.store.Queries().CountMobilePushUnregisterOutbox(t.Context()); err != nil || outboxCount != 1 {
		t.Fatalf("outbox count after LogoutOAuth = (%d, %v), want 1", outboxCount, err)
	}

	// 3. Mobile RevokeOAuthToken deletes mobile_push_devices + publishes OpDelete.
	mob2, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDMobile, "com.tumbleweedlabs.outpost:/oauth/callback", "workspace:read offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "iPhone Revoke", DevicePlatform: "ios",
	})
	dev2 := seedMobileDevice(t, f.admin.ID, f.admin.WorkspaceID, mob2.FamilyID, "hash-mob-revoke-2")
	if err := f.svc.RevokeOAuthToken(t.Context(), auth.ClientIDMobile, mob2.RefreshToken, "198.51.100.3"); err != nil {
		t.Fatalf("RevokeOAuthToken: %v", err)
	}
	assertDeletedIDs(t, takeChanges(), f.admin.WorkspaceID, dev2)

	// 4. Remote device revocation (RevokeDevice for oaf_*) deletes mobile_push_devices + publishes OpDelete.
	mob3, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDMobile, "com.tumbleweedlabs.outpost:/oauth/callback", "workspace:read offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "iPhone Remote", DevicePlatform: "ios",
	})
	dev3 := seedMobileDevice(t, f.admin.ID, f.admin.WorkspaceID, mob3.FamilyID, "hash-mob-remote-3")
	if err := f.svc.RevokeDevice(t.Context(), f.adminPrincip, mob3.FamilyID, "198.51.100.4"); err != nil {
		t.Fatalf("RevokeDevice: %v", err)
	}
	assertDeletedIDs(t, takeChanges(), f.admin.WorkspaceID, dev3)

	// 5. ChangePassword with RevokeOtherSessions removes other session sub + mobile device while keeping current session's sub.
	sessOther, err := f.svc.Login(t.Context(), auth.LoginInput{
		Identifier: "admin@example.test", Password: "correct horse battery staple",
		ClientIP: "198.51.100.5", UserAgent: "Browser/Other",
	})
	if err != nil {
		t.Fatalf("Login(other): %v", err)
	}
	subKept := seedSub(t, f.admin.ID, f.admin.WorkspaceID, f.adminSess.ID, "https://fcm.googleapis.com/fcm/send/kept-cur")
	subOther := seedSub(t, f.admin.ID, f.admin.WorkspaceID, sessOther.Session.ID, "https://fcm.googleapis.com/fcm/send/other-revoked")
	mob4, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDMobile, "com.tumbleweedlabs.outpost:/oauth/callback", "workspace:read offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "iPhone PwChange", DevicePlatform: "ios",
	})
	dev4 := seedMobileDevice(t, f.admin.ID, f.admin.WorkspaceID, mob4.FamilyID, "hash-mob-pw-4")

	if err := f.svc.ChangePassword(t.Context(), auth.ChangePasswordInput{
		UserID:              f.admin.ID,
		WorkspaceID:         f.admin.WorkspaceID,
		SessionID:           f.adminSess.ID,
		CurrentPassword:     "correct horse battery staple",
		NewPassword:         "updated horse battery staple 2",
		RevokeOtherSessions: true,
		ClientIP:            "198.51.100.1",
	}); err != nil {
		t.Fatalf("ChangePassword: %v", err)
	}
	assertDeletedIDs(t, takeChanges(), f.admin.WorkspaceID, subOther, dev4)
	// Current session's subscription must still exist.
	if _, err := f.store.Queries().GetPushSubscription(t.Context(), sqlcgen.GetPushSubscriptionParams{
		WorkspaceID: f.admin.WorkspaceID, ID: subKept,
	}); err != nil {
		t.Fatalf("kept browser subscription missing: %v", err)
	}

	// 6. Offline break-glass recovery records workspace_changes rows for both browser sub and mobile device.
	mob5, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDMobile, "com.tumbleweedlabs.outpost:/oauth/callback", "workspace:read offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "iPhone BreakGlass", DevicePlatform: "ios",
	})
	dev5 := seedMobileDevice(t, f.admin.ID, f.admin.WorkspaceID, mob5.FamilyID, "hash-mob-bg-5")
	latestBeforeBG, err := f.store.Queries().GetWorkspaceLatestSeq(t.Context(), f.admin.WorkspaceID)
	if err != nil {
		t.Fatalf("GetWorkspaceLatestSeq: %v", err)
	}
	if err := auth.ResetAdminPasswordOffline(t.Context(), f.store, f.clk, "admin@example.test", "break glass replacement password 3"); err != nil {
		t.Fatalf("ResetAdminPasswordOffline: %v", err)
	}
	bgRows, err := f.store.Queries().ListWorkspaceChangesSince(t.Context(), sqlcgen.ListWorkspaceChangesSinceParams{
		WorkspaceID: f.admin.WorkspaceID,
		Seq:         latestBeforeBG,
		Limit:       20,
	})
	if err != nil {
		t.Fatalf("ListWorkspaceChangesSince(bg): %v", err)
	}
	bgSeen := map[string]bool{}
	for _, r := range bgRows {
		if r.Pillar == "settings" && r.ResourceType == "push_device" && r.Op == string(wsync.OpDelete) {
			bgSeen[r.ResourceID] = true
		}
	}
	if !bgSeen[subKept] || !bgSeen[dev5] {
		t.Fatalf("break-glass workspace_changes missing sub=%s or dev=%s: %+v", subKept, dev5, bgRows)
	}

	// 7. Refresh-token reuse in RefreshOAuth deletes the reused family's mobile_push_device and publishes OpDelete.
	adminLogin, err := f.svc.Login(t.Context(), auth.LoginInput{
		Identifier: "admin@example.test", Password: "break glass replacement password 3",
		ClientIP: "198.51.100.1", UserAgent: "Browser/PostBG",
	})
	if err != nil {
		t.Fatalf("Login(post-bg): %v", err)
	}
	now := f.clk.Now().UTC()
	adminP := &authctx.Principal{
		UserID: f.admin.ID, WorkspaceID: f.admin.WorkspaceID, IsAdmin: true,
		AuthKind: authctx.AuthKindSession, TokenID: adminLogin.Session.ID, StepUpAt: &now,
	}
	mobReuse, _ := f.mintOAuthFamily(adminP, auth.ClientIDMobile, "com.tumbleweedlabs.outpost:/oauth/callback", "workspace:read offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "iPhone Reuse", DevicePlatform: "ios",
	})
	devReuse := seedMobileDevice(t, f.admin.ID, f.admin.WorkspaceID, mobReuse.FamilyID, "hash-mob-reuse-6")
	if _, err := f.svc.RefreshOAuth(t.Context(), auth.ClientIDMobile, mobReuse.RefreshToken, "", "", "attempt-1", auth.OAuthDeviceMetadata{}, "198.51.100.6"); err != nil {
		t.Fatalf("RefreshOAuth(first): %v", err)
	}
	f.clk.Advance(2 * time.Minute)
	if _, err := f.svc.RefreshOAuth(t.Context(), auth.ClientIDMobile, mobReuse.RefreshToken, "", "", "attempt-2", auth.OAuthDeviceMetadata{}, "198.51.100.6"); !errors.Is(err, auth.ErrOAuthGrant) {
		t.Fatalf("RefreshOAuth(reused) = %v, want ErrOAuthGrant", err)
	}
	assertDeletedIDs(t, takeChanges(), f.admin.WorkspaceID, devReuse)

	// 8. Admin UpdateUser (suspend) deletes the suspended user's browser sub + mobile device and publishes OpDelete.
	bob, err := f.svc.CreateUser(t.Context(), adminP, auth.NewAccount{
		Email: "bob-push@example.test", Username: "bob-push", Password: "bob initial password 123",
	}, "198.51.100.1")
	if err != nil {
		t.Fatalf("CreateUser(bob): %v", err)
	}
	bobLogin, err := f.svc.Login(t.Context(), auth.LoginInput{
		Identifier: "bob-push@example.test", Password: "bob initial password 123",
		ClientIP: "198.51.100.7", UserAgent: "Browser/Bob",
	})
	if err != nil {
		t.Fatalf("Login(bob): %v", err)
	}
	bobP := &authctx.Principal{
		UserID: bob.ID, WorkspaceID: bob.WorkspaceID, AuthKind: authctx.AuthKindSession, TokenID: bobLogin.Session.ID,
	}
	bobSub1 := seedSub(t, bob.ID, bob.WorkspaceID, bobLogin.Session.ID, "https://fcm.googleapis.com/fcm/send/bob-susp-1")
	bobMob1, _ := f.mintOAuthFamily(bobP, auth.ClientIDMobile, "com.tumbleweedlabs.outpost:/oauth/callback", "workspace:read offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "Bob Suspend Phone", DevicePlatform: "android",
	})
	bobDev1 := seedMobileDevice(t, bob.ID, bob.WorkspaceID, bobMob1.FamilyID, "hash-bob-susp-1")
	suspended := "suspended"
	if _, err := f.svc.UpdateUser(t.Context(), adminP, bob.ID, auth.AdminUserPatch{Status: &suspended}, "198.51.100.1"); err != nil {
		t.Fatalf("UpdateUser(suspend bob): %v", err)
	}
	assertDeletedIDs(t, takeChanges(), bob.WorkspaceID, bobSub1, bobDev1)

	// 9. Reset-link redemption (RedeemResetLink) deletes the user's browser sub + mobile device and publishes OpDelete.
	active := "active"
	if _, err := f.svc.UpdateUser(t.Context(), adminP, bob.ID, auth.AdminUserPatch{Status: &active}, "198.51.100.1"); err != nil {
		t.Fatalf("UpdateUser(unsuspend bob): %v", err)
	}
	bobLogin2, err := f.svc.Login(t.Context(), auth.LoginInput{
		Identifier: "bob-push@example.test", Password: "bob initial password 123",
		ClientIP: "198.51.100.8", UserAgent: "Browser/Bob2",
	})
	if err != nil {
		t.Fatalf("Login(bob2): %v", err)
	}
	bobP2 := &authctx.Principal{
		UserID: bob.ID, WorkspaceID: bob.WorkspaceID, AuthKind: authctx.AuthKindSession, TokenID: bobLogin2.Session.ID,
	}
	bobSub2 := seedSub(t, bob.ID, bob.WorkspaceID, bobLogin2.Session.ID, "https://fcm.googleapis.com/fcm/send/bob-reset-2")
	bobMob2, _ := f.mintOAuthFamily(bobP2, auth.ClientIDMobile, "com.tumbleweedlabs.outpost:/oauth/callback", "workspace:read offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "Bob Reset Phone", DevicePlatform: "android",
	})
	bobDev2 := seedMobileDevice(t, bob.ID, bob.WorkspaceID, bobMob2.FamilyID, "hash-bob-reset-2")
	sendEmail := false
	resetLink, err := f.svc.CreateResetLink(t.Context(), adminP, bob.ID, auth.ResetPassword, &sendEmail, "198.51.100.1")
	if err != nil {
		t.Fatalf("CreateResetLink: %v", err)
	}
	parsedLink, err := url.Parse(resetLink.URL)
	if err != nil {
		t.Fatalf("parse resetLink URL: %v", err)
	}
	fragValues, err := url.ParseQuery(parsedLink.Fragment)
	if err != nil {
		t.Fatalf("parse resetLink fragment: %v", err)
	}
	if err := f.svc.RedeemResetLink(t.Context(), auth.ResetPassword, fragValues.Get("token"), "bob reset replacement password 456", "198.51.100.8"); err != nil {
		t.Fatalf("RedeemResetLink: %v", err)
	}
	assertDeletedIDs(t, takeChanges(), bob.WorkspaceID, bobSub2, bobDev2)
}

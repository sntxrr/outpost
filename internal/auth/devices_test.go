package auth_test

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

func TestListDevicesUnifiedOrderingCurrentAndPagination(t *testing.T) {
	t.Parallel()

	f := newTeardownFixture(t)

	// Initial admin browser session created at T0.
	sess1ID := f.adminSess.ID

	// Create a second browser session at T0 + 1m.
	f.clk.Advance(1 * time.Minute)
	login2, err := f.svc.Login(t.Context(), auth.LoginInput{
		Identifier: "admin",
		Password:   "correct horse battery staple",
		ClientIP:   "198.51.100.2",
		UserAgent:  "Firefox/134.0",
	})
	if err != nil || login2.Session == nil {
		t.Fatalf("second Login: res=%+v err=%v", login2, err)
	}
	sess2ID := login2.Session.ID

	// Create a mobile OAuth family at T0 + 2m, plus a browser session at the EXACT
	// SAME timestamp T0 + 2m to prove deterministic (created_at DESC, id DESC)
	// tie-breaking across mixed ses_* and oaf_* rows.
	f.clk.Advance(1 * time.Minute)
	mob1, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDMobile, "com.tumbleweedlabs.outpost:/oauth/callback", "workspace:read workspace:write offline_access", auth.OAuthDeviceMetadata{
		DeviceName:     "Andrew's iPhone",
		DevicePlatform: "ios",
		AppVersion:     "0.2.0",
	})
	login3, err := f.svc.Login(t.Context(), auth.LoginInput{
		Identifier: "admin",
		Password:   "correct horse battery staple",
		ClientIP:   "198.51.100.3",
		UserAgent:  "Safari/18.0",
	})
	if err != nil || login3.Session == nil {
		t.Fatalf("third Login: res=%+v err=%v", login3, err)
	}
	sess3ID := login3.Session.ID

	// Create a second mobile device at T0 + 3m (newest).
	f.clk.Advance(1 * time.Minute)
	mob2, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDMobile, "com.tumbleweedlabs.outpost.dev:/oauth/callback", "workspace:read workspace:write offline_access", auth.OAuthDeviceMetadata{
		DeviceName:     "Pixel 9",
		DevicePlatform: "android",
		AppVersion:     "0.2.1-dev",
	})

	// Seed rows that MUST NOT appear in Admin's /me/devices:
	// 1. Desktop OAuth family (outpost-desktop, session-bound)
	desk, _ := f.mintOAuthFamily(f.adminPrincip, "outpost-desktop", "http://127.0.0.1/oauth/callback", "workspace:read offline_access", auth.OAuthDeviceMetadata{})
	// 2. Revoked browser session
	revLogin, err := f.svc.Login(t.Context(), auth.LoginInput{
		Identifier: "admin",
		Password:   "correct horse battery staple",
		ClientIP:   "198.51.100.4",
		UserAgent:  "RevokedBrowser/1.0",
	})
	if err != nil || revLogin.Session == nil {
		t.Fatalf("revoked Login: err=%v", err)
	}
	if err := f.svc.RevokeSession(t.Context(), f.admin.ID, f.admin.WorkspaceID, revLogin.Session.ID, "198.51.100.1"); err != nil {
		t.Fatalf("RevokeSession: %v", err)
	}
	// 3. Another User's browser session and mobile device
	bob, err := f.svc.CreateUser(t.Context(), f.adminPrincip, auth.NewAccount{
		Email:       "bob@example.test",
		Username:    "bob",
		DisplayName: "Bob",
		Password:    "correct horse battery staple",
	}, "198.51.100.1")
	if err != nil {
		t.Fatalf("CreateUser(bob): %v", err)
	}
	bobLogin, err := f.svc.Login(t.Context(), auth.LoginInput{
		Identifier: "bob",
		Password:   "correct horse battery staple",
		ClientIP:   "198.51.100.99",
		UserAgent:  "BobBrowser/1.0",
	})
	if err != nil || bobLogin.Session == nil {
		t.Fatalf("bob Login: err=%v", err)
	}
	bobPrincip := &authctx.Principal{
		UserID:      bob.ID,
		WorkspaceID: bob.WorkspaceID,
		AuthKind:    authctx.AuthKindSession,
		TokenID:     bobLogin.Session.ID,
	}
	bobMob, _ := f.mintOAuthFamily(bobPrincip, auth.ClientIDMobile, "com.tumbleweedlabs.outpost:/oauth/callback", "workspace:read offline_access", auth.OAuthDeviceMetadata{
		DeviceName:     "Bob's Phone",
		DevicePlatform: "ios",
	})
	// 4. An MCP OAuth family (purpose='mcp') belonging to Admin
	mcpUUID, err := uuid.NewV7()
	if err != nil {
		t.Fatalf("uuid.NewV7: %v", err)
	}
	mcpFamilyID := "oaf_" + mcpUUID.String()
	nowStr := db.FormatTime(f.clk.Now().UTC())
	if err := f.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.UpsertMCPOAuthClient(ctx, sqlcgen.UpsertMCPOAuthClientParams{
			ID:               "https://claude.ai/oauth/client.json",
			RedirectUri:      "https://claude.ai/api/mcp/auth_callback",
			Loopback:         0,
			RedirectUrisJson: `["https://claude.ai/api/mcp/auth_callback"]`,
			RegistrationType: "cimd",
			ClientName:       "Claude",
			MetadataOrigin:   "https://claude.ai",
			GrantTypesJson:   `["authorization_code","refresh_token"]`,
			CreatedAt:        nowStr,
		}); err != nil {
			return err
		}
		return q.InsertMCPOAuthFamily(ctx, sqlcgen.InsertMCPOAuthFamilyParams{
			ID:                mcpFamilyID,
			ClientID:          "https://claude.ai/oauth/client.json",
			UserID:            f.admin.ID,
			Resource:          "https://outpost.example.test/mcp",
			IdleExpiresAt:     sql.NullString{String: db.FormatTime(f.clk.Now().UTC().Add(30 * 24 * time.Hour)), Valid: true},
			AbsoluteExpiresAt: sql.NullString{String: db.FormatTime(f.clk.Now().UTC().Add(90 * 24 * time.Hour)), Valid: true},
			CreatedAt:         nowStr,
		})
	}); err != nil {
		t.Fatalf("seed MCP family: %v", err)
	}

	// Expected strict ordering: (created_at DESC, id DESC)
	// T0+3m: mob2
	// T0+2m: sess3ID ('ses_' > 'oaf_') then mob1
	// T0+1m: sess2ID
	// T0:    sess1ID
	wantOrder := []string{mob2.FamilyID, sess3ID, mob1.FamilyID, sess2ID, sess1ID}

	// Browser caller sees all 5 active devices in exact order with its own session marked is_current=true.
	page, err := f.svc.ListDevices(t.Context(), f.adminPrincip, "", 50)
	if err != nil {
		t.Fatalf("ListDevices(browser): %v", err)
	}
	if page.HasMore || page.NextCursor != nil {
		t.Fatalf("full page HasMore=%v NextCursor=%v, want false/nil", page.HasMore, page.NextCursor)
	}
	gotIDs := make([]string, 0, len(page.Items))
	byID := make(map[string]auth.Device, len(page.Items))
	for _, d := range page.Items {
		gotIDs = append(gotIDs, d.ID)
		byID[d.ID] = d
	}
	if !slices.Equal(gotIDs, wantOrder) {
		t.Fatalf("browser device order = %v, want %v", gotIDs, wantOrder)
	}
	for _, excluded := range []string{desk.FamilyID, revLogin.Session.ID, bobLogin.Session.ID, bobMob.FamilyID, mcpFamilyID} {
		if _, ok := byID[excluded]; ok {
			t.Fatalf("excluded credential %q leaked into ListDevices", excluded)
		}
	}

	// Verify browser vs mobile fields, nullable expiry columns, and is_current for browser caller.
	dMob2 := byID[mob2.FamilyID]
	if dMob2.Kind != auth.DeviceKindMobile || dMob2.Name != "Pixel 9" || dMob2.Platform != "android" || dMob2.AppVersion != "0.2.1-dev" || dMob2.ClientIP != "198.51.100.10" {
		t.Fatalf("mob2 metadata = %+v", dMob2)
	}
	if dMob2.IdleExpiresAt != nil || dMob2.AbsoluteExpiresAt != nil || dMob2.IsCurrent {
		t.Fatalf("mob2 expiry/current = idle=%v abs=%v current=%v, want nil/nil/false", dMob2.IdleExpiresAt, dMob2.AbsoluteExpiresAt, dMob2.IsCurrent)
	}
	dSess1 := byID[sess1ID]
	if dSess1.Kind != auth.DeviceKindBrowser || dSess1.Name != "TestBrowser/1.0" || dSess1.Platform != "" || dSess1.ClientIP != "198.51.100.1" {
		t.Fatalf("sess1 metadata = %+v", dSess1)
	}
	if dSess1.IdleExpiresAt == nil || dSess1.AbsoluteExpiresAt == nil || !dSess1.IsCurrent {
		t.Fatalf("sess1 expiry/current = idle=%v abs=%v current=%v, want non-nil/non-nil/true", dSess1.IdleExpiresAt, dSess1.AbsoluteExpiresAt, dSess1.IsCurrent)
	}
	if byID[sess2ID].IsCurrent || byID[sess3ID].IsCurrent || byID[mob1.FamilyID].IsCurrent {
		t.Fatalf("other devices unexpectedly marked is_current=true for browser caller")
	}

	// Mobile Bearer caller sees its own oaf_* family marked is_current=true and all browser sessions false.
	mobPrincipal := &authctx.Principal{
		UserID:        f.admin.ID,
		WorkspaceID:   f.admin.WorkspaceID,
		AuthKind:      authctx.AuthKindOAuthBearer,
		TokenID:       "hash-placeholder",
		OAuthFamilyID: mob1.FamilyID,
		Scopes:        []string{auth.ScopeRead, auth.ScopeWrite},
	}
	mobPage, err := f.svc.ListDevices(t.Context(), mobPrincipal, "", 50)
	if err != nil {
		t.Fatalf("ListDevices(mobile): %v", err)
	}
	for _, d := range mobPage.Items {
		wantCurrent := d.ID == mob1.FamilyID
		if d.IsCurrent != wantCurrent {
			t.Fatalf("mobile caller device %s IsCurrent = %v, want %v", d.ID, d.IsCurrent, wantCurrent)
		}
	}

	// Keyset pagination with limit=2 walks all 5 mixed items (splitting the same-timestamp
	// sess3ID and mob1 pair across page 1 -> page 2!) with zero duplicates and zero skips.
	var walked []string
	cursor := ""
	pages := 0
	for {
		p, err := f.svc.ListDevices(t.Context(), f.adminPrincip, cursor, 2)
		if err != nil {
			t.Fatalf("ListDevices page %d: %v", pages, err)
		}
		pages++
		for _, item := range p.Items {
			walked = append(walked, item.ID)
		}
		if !p.HasMore {
			if p.NextCursor != nil {
				t.Fatalf("last page has NextCursor=%v, want nil", *p.NextCursor)
			}
			break
		}
		if p.NextCursor == nil || *p.NextCursor == "" {
			t.Fatalf("page %d HasMore=true but NextCursor is empty", pages)
		}
		cursor = *p.NextCursor
	}
	if pages != 3 || !slices.Equal(walked, wantOrder) {
		t.Fatalf("paginated walk (pages=%d) = %v, want (3, %v)", pages, walked, wantOrder)
	}

	// Invalid cursor and nil principal fail cleanly.
	if _, err := f.svc.ListDevices(t.Context(), f.adminPrincip, "not-base64!!!", 10); !errors.Is(err, pagination.ErrInvalidCursor) {
		t.Fatalf("invalid cursor err = %v, want ErrInvalidCursor", err)
	}
	if _, err := f.svc.ListDevices(t.Context(), nil, "", 10); !errors.Is(err, authctx.ErrUnauthenticated) {
		t.Fatalf("nil principal err = %v, want ErrUnauthenticated", err)
	}
}

func TestRevokeDeviceDispatchIsolationAndAuthorization(t *testing.T) {
	t.Parallel()

	f := newTeardownFixture(t)

	// Create a second browser session and two mobile devices for Admin.
	f.clk.Advance(1 * time.Minute)
	adminSess2, err := f.svc.Login(t.Context(), auth.LoginInput{
		Identifier: "admin",
		Password:   "correct horse battery staple",
		ClientIP:   "198.51.100.2",
		UserAgent:  "Chrome/132.0",
	})
	if err != nil || adminSess2.Session == nil {
		t.Fatalf("admin second login: %v", err)
	}
	mob1, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDMobile, "com.tumbleweedlabs.outpost:/oauth/callback", "workspace:read workspace:write offline_access", auth.OAuthDeviceMetadata{
		DeviceName:     "Admin iPhone",
		DevicePlatform: "ios",
	})
	mob2, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDMobile, "com.tumbleweedlabs.outpost:/oauth/callback", "workspace:read workspace:write offline_access", auth.OAuthDeviceMetadata{
		DeviceName:     "Admin iPad",
		DevicePlatform: "ios",
	})
	desk, _ := f.mintOAuthFamily(f.adminPrincip, "outpost-desktop", "http://127.0.0.1/oauth/callback", "workspace:read offline_access", auth.OAuthDeviceMetadata{})

	// Create Bob with his own browser session and mobile device.
	bob, err := f.svc.CreateUser(t.Context(), f.adminPrincip, auth.NewAccount{
		Email:    "bob@example.test",
		Username: "bob",
		Password: "another long password",
	}, "198.51.100.1")
	if err != nil {
		t.Fatalf("CreateUser(bob): %v", err)
	}
	bobLogin, err := f.svc.Login(t.Context(), auth.LoginInput{
		Identifier: "bob",
		Password:   "another long password",
		ClientIP:   "198.51.100.20",
		UserAgent:  "BobBrowser/1.0",
	})
	if err != nil || bobLogin.Session == nil {
		t.Fatalf("bob login: %v", err)
	}
	bobPrincip := &authctx.Principal{
		UserID:      bob.ID,
		WorkspaceID: bob.WorkspaceID,
		AuthKind:    authctx.AuthKindSession,
		TokenID:     bobLogin.Session.ID,
	}

	// Seed an MCP family for Admin (must NOT be revocable via RevokeDevice).
	mcpUUID, err := uuid.NewV7()
	if err != nil {
		t.Fatalf("uuid.NewV7: %v", err)
	}
	mcpFamilyID := "oaf_" + mcpUUID.String()
	nowStr := db.FormatTime(f.clk.Now().UTC())
	if err := f.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.UpsertMCPOAuthClient(ctx, sqlcgen.UpsertMCPOAuthClientParams{
			ID:               "https://claude.ai/oauth/client.json",
			RedirectUri:      "https://claude.ai/api/mcp/auth_callback",
			Loopback:         0,
			RedirectUrisJson: `["https://claude.ai/api/mcp/auth_callback"]`,
			RegistrationType: "cimd",
			ClientName:       "Claude",
			MetadataOrigin:   "https://claude.ai",
			GrantTypesJson:   `["authorization_code","refresh_token"]`,
			CreatedAt:        nowStr,
		}); err != nil {
			return err
		}
		return q.InsertMCPOAuthFamily(ctx, sqlcgen.InsertMCPOAuthFamilyParams{
			ID:                mcpFamilyID,
			ClientID:          "https://claude.ai/oauth/client.json",
			UserID:            f.admin.ID,
			Resource:          "https://outpost.example.test/mcp",
			IdleExpiresAt:     sql.NullString{String: db.FormatTime(f.clk.Now().UTC().Add(30 * 24 * time.Hour)), Valid: true},
			AbsoluteExpiresAt: sql.NullString{String: db.FormatTime(f.clk.Now().UTC().Add(90 * 24 * time.Hour)), Valid: true},
			CreatedAt:         nowStr,
		})
	}); err != nil {
		t.Fatalf("seed MCP family: %v", err)
	}

	// Cross-user attempts (both ses_* and oaf_*), desktop OAuth family, MCP family, and malformed IDs return ErrNotFound.
	if err := f.svc.RevokeDevice(t.Context(), bobPrincip, adminSess2.Session.ID, "198.51.100.20"); !errors.Is(err, auth.ErrNotFound) {
		t.Fatalf("Bob revoking Admin session = %v, want ErrNotFound", err)
	}
	if err := f.svc.RevokeDevice(t.Context(), bobPrincip, mob1.FamilyID, "198.51.100.20"); !errors.Is(err, auth.ErrNotFound) {
		t.Fatalf("Bob revoking Admin mobile = %v, want ErrNotFound", err)
	}
	if err := f.svc.RevokeDevice(t.Context(), f.adminPrincip, desk.FamilyID, "198.51.100.1"); !errors.Is(err, auth.ErrNotFound) {
		t.Fatalf("Admin revoking outpost-desktop family via RevokeDevice = %v, want ErrNotFound", err)
	}
	if err := f.svc.RevokeDevice(t.Context(), f.adminPrincip, mcpFamilyID, "198.51.100.1"); !errors.Is(err, auth.ErrNotFound) {
		t.Fatalf("Admin revoking MCP family via RevokeDevice = %v, want ErrNotFound", err)
	}
	for _, badID := range []string{"", "not-a-device", f.admin.ID} {
		if err := f.svc.RevokeDevice(t.Context(), f.adminPrincip, badID, "198.51.100.1"); !errors.Is(err, auth.ErrNotFound) {
			t.Fatalf("RevokeDevice(%q) = %v, want ErrNotFound", badID, err)
		}
	}
	if err := f.svc.RevokeDevice(t.Context(), nil, mob1.FamilyID, "198.51.100.1"); !errors.Is(err, authctx.ErrUnauthenticated) {
		t.Fatalf("RevokeDevice(nil) = %v, want ErrUnauthenticated", err)
	}
	if f.countFamilyRows(mob1.FamilyID) != 1 || f.countFamilyRows(desk.FamilyID) != 1 || f.countFamilyRows(mcpFamilyID) != 1 {
		t.Fatalf("rejected RevokeDevice calls unexpectedly deleted an OAuth family")
	}

	// Browser caller revoking a mobile oaf_* dispatches through unified teardown.
	f.takeDisconnected()
	if err := f.svc.RevokeDevice(t.Context(), f.adminPrincip, mob1.FamilyID, "203.0.113.7"); err != nil {
		t.Fatalf("RevokeDevice(oaf_*): %v", err)
	}
	if f.countFamilyRows(mob1.FamilyID) != 0 {
		t.Fatalf("mob1 family still exists after RevokeDevice")
	}
	disconnected, _ := f.takeDisconnected()
	if !slices.Contains(disconnected, mob1.FamilyID) {
		t.Fatalf("disconnected = %v, missing %s", disconnected, mob1.FamilyID)
	}
	txBatches, post := f.pushHook.snapshot()
	if len(txBatches) == 0 || len(post) == 0 || post[len(post)-1].FamilyID != mob1.FamilyID || post[len(post)-1].Reason != auth.OAuthTeardownReasonDeviceRevoked {
		t.Fatalf("Push Relay hook did not record mob1 device_revoked: tx=%+v post=%+v", txBatches, post)
	}
	if err := f.svc.RevokeDevice(t.Context(), f.adminPrincip, mob1.FamilyID, "203.0.113.7"); !errors.Is(err, auth.ErrNotFound) {
		t.Fatalf("repeat RevokeDevice(oaf_*) = %v, want ErrNotFound", err)
	}

	// Mobile Bearer caller revoking a browser session ses_* dispatches through RevokeSession.
	mob2Princip, err := f.svc.Authenticate(t.Context(), newBearerRequest(mob2.AccessToken))
	if err != nil {
		t.Fatalf("Authenticate(mob2): %v", err)
	}
	f.takeDisconnected()
	if err := f.svc.RevokeDevice(t.Context(), mob2Princip, adminSess2.Session.ID, "203.0.113.8"); err != nil {
		t.Fatalf("mobile RevokeDevice(ses_*): %v", err)
	}
	disconnected, _ = f.takeDisconnected()
	if !slices.Contains(disconnected, adminSess2.Session.ID) {
		t.Fatalf("disconnected = %v, missing %s", disconnected, adminSess2.Session.ID)
	}
	if err := f.svc.RevokeDevice(t.Context(), mob2Princip, adminSess2.Session.ID, "203.0.113.8"); !errors.Is(err, auth.ErrNotFound) {
		t.Fatalf("repeat RevokeDevice(ses_*) = %v, want ErrNotFound", err)
	}

	// A concurrently revoked caller principal cannot revoke another device (AuthorizeMutation fails closed).
	staleSessPrincip := &authctx.Principal{
		UserID:      f.admin.ID,
		WorkspaceID: f.admin.WorkspaceID,
		AuthKind:    authctx.AuthKindSession,
		TokenID:     adminSess2.Session.ID, // already revoked above
	}
	if err := f.svc.RevokeDevice(t.Context(), staleSessPrincip, mob2.FamilyID, "203.0.113.9"); !errors.Is(err, authctx.ErrUnauthenticated) {
		t.Fatalf("stale caller RevokeDevice(mob2) = %v, want ErrUnauthenticated", err)
	}
	if f.countFamilyRows(mob2.FamilyID) != 1 {
		t.Fatalf("stale caller unexpectedly revoked mob2")
	}
}

func newBearerRequest(token string) *http.Request {
	req, _ := http.NewRequest(http.MethodGet, "https://outpost.example.test/api/v1/me/devices", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	return req
}

func TestDriveOAuthLongLivedLifecycleRetryGraceAndPruning(t *testing.T) {
	t.Parallel()

	f := newTeardownFixture(t)

	// Mint an outpost-drive family using a second browser session so we can prove
	// the Drive family is session-decoupled when that browser session is revoked.
	login2, err := f.svc.Login(t.Context(), auth.LoginInput{
		Identifier: "admin",
		Password:   "correct horse battery staple",
		ClientIP:   "198.51.100.2",
		UserAgent:  "Firefox/134.0",
	})
	if err != nil || login2.Session == nil {
		t.Fatalf("second Login: %v", err)
	}
	p2 := &authctx.Principal{
		UserID:      f.admin.ID,
		WorkspaceID: f.admin.WorkspaceID,
		IsAdmin:     true,
		AuthKind:    authctx.AuthKindSession,
		TokenID:     login2.Session.ID,
	}

	drv, _ := f.mintOAuthFamily(p2, auth.ClientIDDrive, "http://127.0.0.1:49152/oauth/callback", "drive:read drive:write offline_access", auth.OAuthDeviceMetadata{
		DeviceName:     "ThinkPad X1",
		DevicePlatform: "linux",
		AppVersion:     "0.1.0",
	})

	// Revoking the approving browser session MUST NOT tear down the Drive family.
	if err := f.svc.RevokeSession(t.Context(), f.admin.ID, f.admin.WorkspaceID, login2.Session.ID, "198.51.100.1"); err != nil {
		t.Fatalf("RevokeSession(login2): %v", err)
	}
	if f.countFamilyRows(drv.FamilyID) != 1 {
		t.Fatalf("outpost-drive family was unexpectedly deleted on approving session revocation")
	}

	// Verify Drive family appears in ListDevices with kind="drive", status="active",
	// preserved metadata, and NULL idle/absolute expiry.
	page, err := f.svc.ListDevices(t.Context(), f.adminPrincip, "", 50)
	if err != nil {
		t.Fatalf("ListDevices: %v", err)
	}
	var found *auth.Device
	for i := range page.Items {
		if page.Items[i].ID == drv.FamilyID {
			found = &page.Items[i]
			break
		}
	}
	if found == nil {
		t.Fatalf("outpost-drive family %s missing from ListDevices: %+v", drv.FamilyID, page.Items)
	}
	if found.Kind != auth.DeviceKindDrive || found.Status != auth.DeviceStatusActive ||
		found.Name != "ThinkPad X1" || found.Platform != "linux" || found.AppVersion != "0.1.0" ||
		found.IdleExpiresAt != nil || found.AbsoluteExpiresAt != nil {
		t.Fatalf("unexpected Drive device row: %+v", *found)
	}

	// Refresh requires attempt_id for outpost-drive just like outpost-mobile.
	if _, err := f.svc.RefreshOAuth(t.Context(), auth.ClientIDDrive, drv.RefreshToken, "", "", "", auth.OAuthDeviceMetadata{}, "198.51.100.10"); !errors.Is(err, auth.ErrOAuthRequest) {
		t.Fatalf("RefreshOAuth without attempt_id = %v, want ErrOAuthRequest", err)
	}

	// Rotate with attempt_id, advance 48h (within 72h grace) + PruneExpiredAuthState:
	// retry envelope survives pruning and returns same refresh token + fresh access token.
	rot1, err := f.svc.RefreshOAuth(t.Context(), auth.ClientIDDrive, drv.RefreshToken, "", "", "drv-att-1", auth.OAuthDeviceMetadata{AppVersion: "0.1.1"}, "198.51.100.11")
	if err != nil {
		t.Fatalf("first Drive RefreshOAuth: %v", err)
	}
	f.clk.Advance(48 * time.Hour)
	if _, err := f.svc.PruneExpiredAuthState(t.Context()); err != nil {
		t.Fatalf("PruneExpiredAuthState(48h): %v", err)
	}
	if f.countFamilyRows(drv.FamilyID) != 1 {
		t.Fatalf("outpost-drive family pruned after 48h")
	}
	retry1, err := f.svc.RefreshOAuth(t.Context(), auth.ClientIDDrive, drv.RefreshToken, "", "", "drv-att-1", auth.OAuthDeviceMetadata{}, "198.51.100.11")
	if err != nil {
		t.Fatalf("48h retry Drive RefreshOAuth: %v", err)
	}
	if retry1.RefreshToken != rot1.RefreshToken || retry1.AccessToken == rot1.AccessToken {
		t.Fatalf("48h retry tokens = %+v, want same refresh and fresh access", retry1)
	}

	// Using the successor access token atomically invalidates the parent retry envelope,
	// so retrying the old refresh token now trips refresh-token reuse revocation.
	if _, err := f.svc.Authenticate(t.Context(), newBearerRequest(retry1.AccessToken)); err != nil {
		t.Fatalf("Authenticate(successor drive access): %v", err)
	}
	if _, err := f.svc.RefreshOAuth(t.Context(), auth.ClientIDDrive, drv.RefreshToken, "", "", "drv-att-1", auth.OAuthDeviceMetadata{}, "198.51.100.11"); !errors.Is(err, auth.ErrOAuthGrant) {
		t.Fatalf("replay after first use = %v, want ErrOAuthGrant", err)
	}
	if f.countFamilyRows(drv.FamilyID) != 0 {
		t.Fatalf("outpost-drive family survived refresh reuse after first use")
	}
}

func TestSignOutOtherDevicesBulkLockAndCurrentPreservation(t *testing.T) {
	t.Parallel()

	f := newTeardownFixture(t)
	driveRedirect := "http://127.0.0.1:49152/oauth/callback"

	// Create a second browser session, a mobile family, a Drive family, and an MCP family.
	f.clk.Advance(1 * time.Minute)
	sess2, err := f.svc.Login(t.Context(), auth.LoginInput{
		Identifier: "admin", Password: "correct horse battery staple",
		ClientIP: "198.51.100.2", UserAgent: "OtherBrowser/1.0",
	})
	if err != nil || sess2.Session == nil {
		t.Fatalf("second Login: %v", err)
	}
	mob1, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDMobile, "com.tumbleweedlabs.outpost:/oauth/callback", "workspace:read workspace:write offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "Admin iPhone", DevicePlatform: "ios", AppVersion: "1.0.0",
	})
	drv1, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDDrive, driveRedirect, "drive:read drive:write offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "ThinkPad X1", DevicePlatform: "linux", AppVersion: "0.1.0",
	})
	deskCurrent, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDDesktop, "http://127.0.0.1/oauth/callback", "workspace:read offline_access", auth.OAuthDeviceMetadata{})

	// Seed an MCP family to verify SignOutOtherDevices never revokes MCP.
	mcpUUID, err := uuid.NewV7()
	if err != nil {
		t.Fatal(err)
	}
	mcpFamilyID := "oaf_" + mcpUUID.String()
	nowStr := db.FormatTime(f.clk.Now().UTC())
	if err := f.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.UpsertMCPOAuthClient(ctx, sqlcgen.UpsertMCPOAuthClientParams{
			ID: "https://claude.ai/oauth/client.json", RedirectUri: "https://claude.ai/api/mcp/auth_callback",
			Loopback: 0, RedirectUrisJson: `["https://claude.ai/api/mcp/auth_callback"]`,
			RegistrationType: "cimd", ClientName: "Claude", MetadataOrigin: "https://claude.ai",
			GrantTypesJson: `["authorization_code","refresh_token"]`, CreatedAt: nowStr,
		}); err != nil {
			return err
		}
		return q.InsertMCPOAuthFamily(ctx, sqlcgen.InsertMCPOAuthFamilyParams{
			ID: mcpFamilyID, ClientID: "https://claude.ai/oauth/client.json", UserID: f.admin.ID,
			Resource:          "https://outpost.example.test/mcp",
			IdleExpiresAt:     sql.NullString{String: db.FormatTime(f.clk.Now().UTC().Add(30 * 24 * time.Hour)), Valid: true},
			AbsoluteExpiresAt: sql.NullString{String: db.FormatTime(f.clk.Now().UTC().Add(90 * 24 * time.Hour)), Valid: true},
			CreatedAt:         nowStr,
		})
	}); err != nil {
		t.Fatalf("seed MCP: %v", err)
	}

	// 1. Browser caller calls SignOutOtherDevices: revokes sess2, mob1, drv1 with bulk_devices_revoked,
	// keeps current browser session, current session's desktop OAuth, and MCP.
	f.takeDisconnectedEvents()
	if err := f.svc.SignOutOtherDevices(t.Context(), f.adminPrincip, "203.0.113.10"); err != nil {
		t.Fatalf("SignOutOtherDevices(browser): %v", err)
	}
	if f.countFamilyRows(mob1.FamilyID) != 0 || f.countFamilyRows(drv1.FamilyID) != 0 {
		t.Fatalf("mob1 or drv1 survived SignOutOtherDevices")
	}
	if f.countFamilyRows(deskCurrent.FamilyID) != 1 || f.countFamilyRows(mcpFamilyID) != 1 {
		t.Fatalf("current desktop or MCP family was unexpectedly revoked")
	}

	evts := f.takeDisconnectedEvents()
	reasonsByID := make(map[string]auth.OAuthTeardownReason, len(evts))
	for _, e := range evts {
		reasonsByID[e.id] = e.reason
	}
	for _, revokedID := range []string{sess2.Session.ID, mob1.FamilyID, drv1.FamilyID} {
		if reasonsByID[revokedID] != auth.OAuthTeardownReasonBulkDevicesRevoked {
			t.Fatalf("disconnect reason for %s = %q, want %q", revokedID, reasonsByID[revokedID], auth.OAuthTeardownReasonBulkDevicesRevoked)
		}
	}
	if _, revokedCurrent := reasonsByID[f.adminSess.ID]; revokedCurrent {
		t.Fatalf("current browser session was unexpectedly disconnected")
	}

	// Locked Drive device appears in ListDevices with status="locked" and returns revocation_action="lock".
	page, err := f.svc.ListDevices(t.Context(), f.adminPrincip, "", 50)
	if err != nil {
		t.Fatalf("ListDevices after bulk sign-out: %v", err)
	}
	byID := make(map[string]auth.Device, len(page.Items))
	for _, d := range page.Items {
		byID[d.ID] = d
	}
	if _, ok := byID[f.adminSess.ID]; !ok {
		t.Fatalf("current browser session missing after SignOutOtherDevices")
	}
	if _, ok := byID[sess2.Session.ID]; ok {
		t.Fatalf("revoked browser session still in ListDevices")
	}
	if _, ok := byID[mob1.FamilyID]; ok {
		t.Fatalf("revoked mobile family still in ListDevices")
	}
	lockedDrv, ok := byID[drv1.FamilyID]
	if !ok || lockedDrv.Kind != auth.DeviceKindDrive || lockedDrv.Status != auth.DeviceStatusLocked ||
		lockedDrv.Name != "ThinkPad X1" || lockedDrv.Platform != "linux" || lockedDrv.AppVersion != "0.1.0" ||
		lockedDrv.IsCurrent || lockedDrv.ClientIP != "" {
		t.Fatalf("locked Drive row = (%v, %+v), want locked kind=drive ThinkPad X1", ok, lockedDrv)
	}
	_, refErr := f.svc.RefreshOAuth(t.Context(), auth.ClientIDDrive, drv1.RefreshToken, "", "", "att-1", auth.OAuthDeviceMetadata{}, "198.51.100.10")
	var revErr *auth.OAuthGrantRevokedError
	if !errors.As(refErr, &revErr) || revErr.Action != auth.DriveRevocationActionLock {
		t.Fatalf("RefreshOAuth(locked drive) = %v, want revocation_action=lock", refErr)
	}

	// 2. Mobile Bearer caller calls SignOutOtherDevices: keeps itself, revokes all browser sessions + other mobile/Drive families.
	mobCaller, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDMobile, "com.tumbleweedlabs.outpost:/oauth/callback", "workspace:read workspace:write offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "Caller Phone", DevicePlatform: "android",
	})
	mobOther, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDMobile, "com.tumbleweedlabs.outpost:/oauth/callback", "workspace:read offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "Other Phone", DevicePlatform: "ios",
	})
	drv2, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDDrive, driveRedirect, "drive:read offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "Desktop PC", DevicePlatform: "linux",
	})
	mobCallerPrincip, err := f.svc.Authenticate(t.Context(), newBearerRequest(mobCaller.AccessToken))
	if err != nil {
		t.Fatalf("Authenticate(mobCaller): %v", err)
	}
	if err := f.svc.SignOutOtherDevices(t.Context(), mobCallerPrincip, "203.0.113.11"); err != nil {
		t.Fatalf("SignOutOtherDevices(mobile): %v", err)
	}
	if f.countFamilyRows(mobCaller.FamilyID) != 1 || f.countFamilyRows(mobOther.FamilyID) != 0 || f.countFamilyRows(drv2.FamilyID) != 0 || f.countFamilyRows(mcpFamilyID) != 1 {
		t.Fatalf("unexpected family counts after mobile SignOutOtherDevices")
	}
	mobPage, err := f.svc.ListDevices(t.Context(), mobCallerPrincip, "", 50)
	if err != nil {
		t.Fatalf("ListDevices(mobile after bulk): %v", err)
	}
	mobByID := make(map[string]auth.Device, len(mobPage.Items))
	for _, d := range mobPage.Items {
		mobByID[d.ID] = d
	}
	if !mobByID[mobCaller.FamilyID].IsCurrent || mobByID[mobCaller.FamilyID].Status != auth.DeviceStatusActive {
		t.Fatalf("mobCaller not active/current: %+v", mobByID[mobCaller.FamilyID])
	}
	if _, ok := mobByID[f.adminSess.ID]; ok {
		t.Fatalf("browser session survived mobile SignOutOtherDevices")
	}
	if mobByID[drv2.FamilyID].Status != auth.DeviceStatusLocked {
		t.Fatalf("drv2 not locked after mobile SignOutOtherDevices: %+v", mobByID[drv2.FamilyID])
	}
}

func TestLockedDriveDevicesClearOnReSignInAndRemoteWipe(t *testing.T) {
	t.Parallel()

	f := newTeardownFixture(t)
	driveRedirect := "http://127.0.0.1:49152/oauth/callback"

	// Mint two Drive devices for Admin and lock both via SignOutOtherDevices.
	f.clk.Advance(1 * time.Minute)
	drvA, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDDrive, driveRedirect, "drive:read drive:write offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "ThinkPad X1", DevicePlatform: "linux", AppVersion: "0.1.0",
	})
	f.clk.Advance(1 * time.Minute)
	drvB, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDDrive, driveRedirect, "drive:read drive:write offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "Stolen Laptop", DevicePlatform: "linux", AppVersion: "0.1.0",
	})
	if err := f.svc.SignOutOtherDevices(t.Context(), f.adminPrincip, "203.0.113.1"); err != nil {
		t.Fatalf("SignOutOtherDevices: %v", err)
	}

	// Re-sign in on "ThinkPad X1" clears ONLY ThinkPad X1's locked row, keeping "Stolen Laptop" locked.
	f.clk.Advance(1 * time.Minute)
	drvAReSigned, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDDrive, driveRedirect, "drive:read drive:write offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "ThinkPad X1", DevicePlatform: "linux", AppVersion: "0.1.1",
	})
	page, err := f.svc.ListDevices(t.Context(), f.adminPrincip, "", 50)
	if err != nil {
		t.Fatalf("ListDevices after re-sign-in: %v", err)
	}
	byID := make(map[string]auth.Device, len(page.Items))
	for _, d := range page.Items {
		byID[d.ID] = d
	}
	if _, stillLocked := byID[drvA.FamilyID]; stillLocked {
		t.Fatalf("locked ThinkPad X1 row %s was not cleared on re-sign-in", drvA.FamilyID)
	}
	if byID[drvAReSigned.FamilyID].Status != auth.DeviceStatusActive || byID[drvAReSigned.FamilyID].Kind != auth.DeviceKindDrive {
		t.Fatalf("re-signed ThinkPad X1 missing or not active: %+v", byID[drvAReSigned.FamilyID])
	}
	if byID[drvB.FamilyID].Status != auth.DeviceStatusLocked || byID[drvB.FamilyID].Kind != auth.DeviceKindDrive {
		t.Fatalf("Stolen Laptop should remain locked: %+v", byID[drvB.FamilyID])
	}

	// Cross-user WipeLockedDriveDevice returns ErrNotFound and does NOT alter Stolen Laptop.
	bob, err := f.svc.CreateUser(t.Context(), f.adminPrincip, auth.NewAccount{
		Email: "bob@example.test", Username: "bob", Password: "bob password 1234",
	}, "198.51.100.1")
	if err != nil {
		t.Fatalf("CreateUser(bob): %v", err)
	}
	bobLogin, err := f.svc.Login(t.Context(), auth.LoginInput{
		Identifier: "bob", Password: "bob password 1234", ClientIP: "198.51.100.20", UserAgent: "BobBrowser/1.0",
	})
	if err != nil || bobLogin.Session == nil {
		t.Fatalf("bob login: %v", err)
	}
	bobPrincip := &authctx.Principal{UserID: bob.ID, WorkspaceID: bob.WorkspaceID, AuthKind: authctx.AuthKindSession, TokenID: bobLogin.Session.ID}
	if err := f.svc.WipeLockedDriveDevice(t.Context(), bobPrincip, drvB.FamilyID, "198.51.100.20"); !errors.Is(err, auth.ErrNotFound) {
		t.Fatalf("Bob WipeLockedDriveDevice(Admin's drvB) = %v, want ErrNotFound", err)
	}
	// Active Drive device, browser session, and malformed ID return ErrNotFound.
	for _, badID := range []string{drvAReSigned.FamilyID, f.adminSess.ID, "not-a-family"} {
		if err := f.svc.WipeLockedDriveDevice(t.Context(), f.adminPrincip, badID, "203.0.113.5"); !errors.Is(err, auth.ErrNotFound) {
			t.Fatalf("WipeLockedDriveDevice(%q) = %v, want ErrNotFound", badID, err)
		}
	}

	// Owner upgrades Stolen Laptop from lock -> wipe!
	if err := f.svc.WipeLockedDriveDevice(t.Context(), f.adminPrincip, drvB.FamilyID, "203.0.113.9"); err != nil {
		t.Fatalf("WipeLockedDriveDevice(owner): %v", err)
	}
	// Repeat wipe returns ErrNotFound.
	if err := f.svc.WipeLockedDriveDevice(t.Context(), f.adminPrincip, drvB.FamilyID, "203.0.113.9"); !errors.Is(err, auth.ErrNotFound) {
		t.Fatalf("repeat WipeLockedDriveDevice = %v, want ErrNotFound", err)
	}
	// Cleared from ListDevices immediately.
	pageAfter, err := f.svc.ListDevices(t.Context(), f.adminPrincip, "", 50)
	if err != nil {
		t.Fatalf("ListDevices after wipe: %v", err)
	}
	for _, d := range pageAfter.Items {
		if d.ID == drvB.FamilyID {
			t.Fatalf("wiped Drive device %s still visible in ListDevices", drvB.FamilyID)
		}
	}
	// Presenting Stolen Laptop's dead refresh token now returns revocation_action="wipe"!
	_, refErr := f.svc.RefreshOAuth(t.Context(), auth.ClientIDDrive, drvB.RefreshToken, "", "", "att-stolen", auth.OAuthDeviceMetadata{}, "198.51.100.50")
	var revErr *auth.OAuthGrantRevokedError
	if !errors.As(refErr, &revErr) || revErr.Action != auth.DriveRevocationActionWipe {
		t.Fatalf("RefreshOAuth(wiped stolen laptop) = %v, want revocation_action=wipe", refErr)
	}
	// Verify non-secret audit entry without device_name PII.
	audits := f.auditEntriesForTarget(drvB.FamilyID)
	var sawWipeAudit bool
	for _, a := range audits {
		if a.Action == auth.AuditActionDriveDeviceWipeQueued {
			sawWipeAudit = true
			assertNoSecretsInAudit(t, a, drvB.AccessToken, drvB.RefreshToken, "Stolen Laptop")
		}
	}
	if !sawWipeAudit {
		t.Fatalf("missing %s audit entry for %s: %+v", auth.AuditActionDriveDeviceWipeQueued, drvB.FamilyID, audits)
	}
}

func TestLockedDriveAmbiguousReSignInLateWipeAndSuspendDeleteUpgrade(t *testing.T) {
	t.Parallel()

	f := newTeardownFixture(t)
	driveRedirect := "http://127.0.0.1:49152/oauth/callback"

	assertAction := func(t *testing.T, refreshTok string, want auth.DriveRevocationAction) {
		t.Helper()
		_, err := f.svc.RefreshOAuth(t.Context(), auth.ClientIDDrive, refreshTok, "", "", "att-chk", auth.OAuthDeviceMetadata{}, "198.51.100.30")
		var revErr *auth.OAuthGrantRevokedError
		if !errors.As(err, &revErr) || revErr.Action != want {
			t.Fatalf("RefreshOAuth = %v, want revocation_action=%q", err, want)
		}
	}

	// H1: Two locked Drive computers sharing the same name ("MacBook Pro") and an unnamed
	// locked computer MUST remain listed when a matching name/unnamed device re-signs in,
	// so Remote wipe is never silently stripped from a stolen device.
	mac1, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDDrive, driveRedirect, "drive:read offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "MacBook Pro", DevicePlatform: "macos", AppVersion: "0.1.0",
	})
	mac2, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDDrive, driveRedirect, "drive:read offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "MacBook Pro", DevicePlatform: "macos", AppVersion: "0.1.0",
	})
	unnamed, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDDrive, driveRedirect, "drive:read offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "", DevicePlatform: "linux", AppVersion: "0.1.0",
	})
	if err := f.svc.SignOutOtherDevices(t.Context(), f.adminPrincip, "203.0.113.1"); err != nil {
		t.Fatalf("SignOutOtherDevices: %v", err)
	}

	// Re-sign in with "MacBook Pro" and with empty name — all 3 locked rows MUST stay listed.
	_, _ = f.mintOAuthFamily(f.adminPrincip, auth.ClientIDDrive, driveRedirect, "drive:read offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "MacBook Pro", DevicePlatform: "macos", AppVersion: "0.1.1",
	})
	_, _ = f.mintOAuthFamily(f.adminPrincip, auth.ClientIDDrive, driveRedirect, "drive:read offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "", DevicePlatform: "linux", AppVersion: "0.1.1",
	})
	page, err := f.svc.ListDevices(t.Context(), f.adminPrincip, "", 50)
	if err != nil {
		t.Fatalf("ListDevices: %v", err)
	}
	listedLocked := make(map[string]bool)
	for _, d := range page.Items {
		if d.Status == auth.DeviceStatusLocked {
			listedLocked[d.ID] = true
		}
	}
	for _, id := range []string{mac1.FamilyID, mac2.FamilyID, unnamed.FamilyID} {
		if !listedLocked[id] {
			t.Fatalf("ambiguous/unnamed locked device %s was unexpectedly unlisted on re-sign-in", id)
		}
	}

	// L2: Late Remote wipe on day 89 refreshes the 90-day window so the wipe survives past day 90.
	f.clk.Advance(89 * 24 * time.Hour)
	// Refresh Admin session step-up/sliding expiry by re-logging in before day 89 wipe.
	relogin, err := f.svc.Login(t.Context(), auth.LoginInput{
		Identifier: "admin", Password: "correct horse battery staple",
		ClientIP: "198.51.100.1", UserAgent: "TestBrowser/2.0",
	})
	if err != nil || relogin.Session == nil {
		t.Fatalf("relogin at day 89: %v", err)
	}
	now89 := f.clk.Now().UTC()
	p89 := &authctx.Principal{
		UserID: f.admin.ID, WorkspaceID: f.admin.WorkspaceID, IsAdmin: true,
		AuthKind: authctx.AuthKindSession, TokenID: relogin.Session.ID, StepUpAt: &now89,
	}
	if err := f.svc.WipeLockedDriveDevice(t.Context(), p89, mac2.FamilyID, "203.0.113.2"); err != nil {
		t.Fatalf("WipeLockedDriveDevice at day 89: %v", err)
	}
	// Advance 5 more days (day 94 from lock, day 5 from wipe): prune drops mac1/unnamed, keeps mac2 wipe!
	f.clk.Advance(5 * 24 * time.Hour)
	if _, err := f.svc.PruneExpiredAuthState(t.Context()); err != nil {
		t.Fatalf("PruneExpiredAuthState at day 94: %v", err)
	}
	assertAction(t, mac2.RefreshToken, auth.DriveRevocationActionWipe)
	// N2: device_name was blanked when upgraded to wipe.
	var wipedName string
	if err := f.store.Reader().QueryRowContext(t.Context(), `SELECT device_name FROM oauth_drive_revocations WHERE family_id = ?`, mac2.FamilyID).Scan(&wipedName); err != nil {
		t.Fatalf("select device_name for mac2: %v", err)
	}
	if wipedName != "" {
		t.Fatalf("wiped Drive revocation kept device_name=%q, want empty", wipedName)
	}

	// H2: Suspending or deleting a User upgrades already-locked Drive devices from lock -> wipe!
	relogin2, err := f.svc.Login(t.Context(), auth.LoginInput{
		Identifier: "admin", Password: "correct horse battery staple",
		ClientIP: "198.51.100.1", UserAgent: "TestBrowser/3.0",
	})
	if err != nil || relogin2.Session == nil {
		t.Fatalf("relogin2: %v", err)
	}
	now94 := f.clk.Now().UTC()
	p94 := &authctx.Principal{
		UserID: f.admin.ID, WorkspaceID: f.admin.WorkspaceID, IsAdmin: true,
		AuthKind: authctx.AuthKindSession, TokenID: relogin2.Session.ID, StepUpAt: &now94,
	}
	carol, err := f.svc.CreateUser(t.Context(), p94, auth.NewAccount{
		Email: "carol@example.test", Username: "carol", Password: "carol password 1234",
	}, "198.51.100.1")
	if err != nil {
		t.Fatalf("CreateUser(carol): %v", err)
	}
	carolLogin, err := f.svc.Login(t.Context(), auth.LoginInput{
		Identifier: "carol", Password: "carol password 1234",
		ClientIP: "198.51.100.50", UserAgent: "CarolBrowser/1.0",
	})
	if err != nil || carolLogin.Session == nil {
		t.Fatalf("carol login: %v", err)
	}
	carolPrincip := &authctx.Principal{UserID: carol.ID, WorkspaceID: carol.WorkspaceID, AuthKind: authctx.AuthKindSession, TokenID: carolLogin.Session.ID}
	carolLockedForSuspend, _ := f.mintOAuthFamily(carolPrincip, auth.ClientIDDrive, driveRedirect, "drive:read offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "Carol Locked Suspend Laptop", DevicePlatform: "linux",
	})
	if err := f.svc.SignOutOtherDevices(t.Context(), carolPrincip, "198.51.100.50"); err != nil {
		t.Fatalf("Carol SignOutOtherDevices: %v", err)
	}
	assertAction(t, carolLockedForSuspend.RefreshToken, auth.DriveRevocationActionLock)

	// Admin suspends Carol -> previously locked laptop upgrades to wipe!
	suspStatus := "suspended"
	if _, err := f.svc.UpdateUser(t.Context(), p94, carol.ID, auth.AdminUserPatch{Status: &suspStatus}, "198.51.100.1"); err != nil {
		t.Fatalf("UpdateUser(suspend carol): %v", err)
	}
	assertAction(t, carolLockedForSuspend.RefreshToken, auth.DriveRevocationActionWipe)

	// Unsuspend Carol, lock another Drive laptop, then DeleteUser -> previously locked laptop upgrades to wipe with blank device_name!
	actStatus := "active"
	if _, err := f.svc.UpdateUser(t.Context(), p94, carol.ID, auth.AdminUserPatch{Status: &actStatus}, "198.51.100.1"); err != nil {
		t.Fatalf("UpdateUser(unsuspend carol): %v", err)
	}
	carolLogin2, err := f.svc.Login(t.Context(), auth.LoginInput{
		Identifier: "carol", Password: "carol password 1234",
		ClientIP: "198.51.100.50", UserAgent: "CarolBrowser/2.0",
	})
	if err != nil || carolLogin2.Session == nil {
		t.Fatalf("carol login 2: %v", err)
	}
	carolPrincip2 := &authctx.Principal{UserID: carol.ID, WorkspaceID: carol.WorkspaceID, AuthKind: authctx.AuthKindSession, TokenID: carolLogin2.Session.ID}
	carolLockedForDelete, _ := f.mintOAuthFamily(carolPrincip2, auth.ClientIDDrive, driveRedirect, "drive:read offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "Carol Secret Laptop Name", DevicePlatform: "linux",
	})
	if err := f.svc.SignOutOtherDevices(t.Context(), carolPrincip2, "198.51.100.50"); err != nil {
		t.Fatalf("Carol SignOutOtherDevices 2: %v", err)
	}
	assertAction(t, carolLockedForDelete.RefreshToken, auth.DriveRevocationActionLock)

	if err := f.svc.DeleteUser(t.Context(), p94, carol.ID, "198.51.100.1"); err != nil {
		t.Fatalf("DeleteUser(carol): %v", err)
	}
	assertAction(t, carolLockedForDelete.RefreshToken, auth.DriveRevocationActionWipe)
	var delName string
	if err := f.store.Reader().QueryRowContext(t.Context(), `SELECT device_name FROM oauth_drive_revocations WHERE family_id = ?`, carolLockedForDelete.FamilyID).Scan(&delName); err != nil {
		t.Fatalf("select device_name after delete: %v", err)
	}
	if delName != "" {
		t.Fatalf("deleted user's Drive revocation kept device_name=%q, want empty", delName)
	}
}



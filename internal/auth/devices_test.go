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


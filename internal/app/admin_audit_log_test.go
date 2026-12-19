package app_test

import (
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auditaction"
	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const (
	adminAuditLogPath       = "/api/v1/admin/audit-log"
	adminAuditLogExportPath = "/api/v1/admin/audit-log/export"
)

func init() {
	registerAdminContentCheck("admin_audit_log", func(t *testing.T, f adminContentFixture) []byte {
		listBody := f.getAdmin(t, adminAuditLogPath+"?limit=200")
		var page httpapi.AdminAuditLogPage
		if err := json.Unmarshal(listBody, &page); err != nil {
			t.Fatalf("decode admin audit log page: %v", err)
		}
		if len(page.Items) == 0 {
			t.Fatalf("expected non-empty audit log in content privacy check")
		}
		jsonExport := f.getAdmin(t, adminAuditLogExportPath+"?format=json")
		csvExport := f.getAdmin(t, adminAuditLogExportPath+"?format=csv")

		out := make([]byte, 0, len(listBody)+len(jsonExport)+len(csvExport)+2)
		out = append(out, listBody...)
		out = append(out, '\n')
		out = append(out, jsonExport...)
		out = append(out, '\n')
		out = append(out, csvExport...)
		return out
	})
}

func TestAdminAuditLogLifecycleFiltersPaginationAndExport(t *testing.T) {
	t.Parallel()
	// Anchor the fake clock near the timezone boundary fixture (2026-06-15) so
	// the background 90-day audit-log retention pruner cannot delete it.
	ti := testutil.NewTestInstance(t, testutil.WithStartTime(time.Date(2026, 6, 14, 12, 0, 0, 0, time.UTC)))
	headers := sameOriginHeaders(ti)

	// Day 1: setup Admin + step-up.
	resp, body := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/setup", map[string]any{
		"email":        "owner@example.test",
		"username":     "owner",
		"display_name": "Instance Owner",
		"password":     isolationPassword,
	}, nil, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	adminCookie := requireAuditSessionCookie(t, ti, resp)
	stepUpAccount(t, ti, adminCookie, isolationPassword)

	// Create a User (day 1).
	ti.Clock.Advance(time.Minute)
	resp, body = doJSONReq(t, ti, http.MethodPost, adminUserPath, map[string]any{
		"email":        "alice@example.test",
		"username":     "alice",
		"display_name": "Alice Example",
		"password":     isolationPassword,
	}, adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	alice := decodeIsolation[auth.User](t, body)

	// Grant Admin, revoke Admin, suspend, unsuspend, issue password and TOTP reset links.
	ti.Clock.Advance(time.Minute)
	resp, body = doJSONReq(t, ti, http.MethodPatch, adminUserPath+"/"+alice.ID, map[string]any{"is_admin": true}, adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	ti.Clock.Advance(time.Minute)
	resp, body = doJSONReq(t, ti, http.MethodPatch, adminUserPath+"/"+alice.ID, map[string]any{"is_admin": false}, adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	ti.Clock.Advance(time.Minute)
	resp, body = doJSONReq(t, ti, http.MethodPatch, adminUserPath+"/"+alice.ID, map[string]any{"status": "suspended"}, adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	ti.Clock.Advance(time.Minute)
	resp, body = doJSONReq(t, ti, http.MethodPatch, adminUserPath+"/"+alice.ID, map[string]any{"status": "active"}, adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	ti.Clock.Advance(time.Minute)
	resp, body = doJSONReq(t, ti, http.MethodPost, adminUserPath+"/"+alice.ID+"/reset-links", map[string]any{"kind": "password"}, adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")

	ti.Clock.Advance(time.Minute)
	resp, body = doJSONReq(t, ti, http.MethodPost, adminUserPath+"/"+alice.ID+"/reset-links", map[string]any{"kind": "totp"}, adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")

	day1 := ti.Clock.Now().UTC().Format(time.DateOnly)

	// Day 2: Invites (create + revoke, create + accept) and User deletion.
	ti.Clock.Advance(24 * time.Hour)
	stepUpAccount(t, ti, adminCookie, isolationPassword)
	day2 := ti.Clock.Now().UTC().Format(time.DateOnly)

	ti.Clock.Advance(time.Minute)
	resp, body = doJSONReq(t, ti, http.MethodPost, adminInvitePath, map[string]any{"email": "revoked@example.test"}, adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	revokedInvite := decodeIsolation[auth.CreatedInvite](t, body)

	ti.Clock.Advance(time.Minute)
	resp, body = doJSONReq(t, ti, http.MethodDelete, adminInvitePath+"/"+revokedInvite.ID, nil, adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	ti.Clock.Advance(time.Minute)
	resp, body = doJSONReq(t, ti, http.MethodPost, adminInvitePath, map[string]any{"email": "bob@example.test"}, adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	bobInvite := decodeIsolation[auth.CreatedInvite](t, body)
	parsedInviteURL, err := url.Parse(bobInvite.URL)
	if err != nil {
		t.Fatalf("parse invite url: %v", err)
	}
	inviteToken := strings.TrimPrefix(parsedInviteURL.Fragment, "token=")

	ti.Clock.Advance(time.Minute)
	resp, body = doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/register", map[string]any{
		"email":        "bob@example.test",
		"username":     "bob",
		"display_name": "Bob Invited",
		"password":     isolationPassword,
		"invite_token": inviteToken,
	}, nil, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	bob := decodeIsolation[auth.User](t, body)

	// Delete Bob after he accepted the invite so we also verify deleted-actor entries remain readable.
	ti.Clock.Advance(time.Minute)
	resp, body = doJSONReq(t, ti, http.MethodDelete, adminUserPath+"/"+bob.ID, nil, adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	// Day 3: Break-glass CLI commands recorded with actor_type=cli, actor_id=cli.
	ti.Clock.Advance(24 * time.Hour)
	day3 := ti.Clock.Now().UTC().Format(time.DateOnly)

	ti.Clock.Advance(time.Minute)
	if err := auth.DisableAdminTOTPOffline(t.Context(), ti.DB, ti.Clock, "owner@example.test"); err != nil {
		t.Fatalf("DisableAdminTOTPOffline: %v", err)
	}
	ti.Clock.Advance(time.Minute)
	if err := auth.ResetAdminPasswordOffline(t.Context(), ti.DB, ti.Clock, "owner@example.test", "new long recovery password"); err != nil {
		t.Fatalf("ResetAdminPasswordOffline: %v", err)
	}
	ti.Clock.Advance(time.Minute)
	oidcOnlyCfg := &config.Config{AuthLoginMode: "oidc_only"}
	if err := auth.EnableHybridOffline(t.Context(), ti.DB, oidcOnlyCfg, ti.Clock); err != nil {
		t.Fatalf("EnableHybridOffline: %v", err)
	}

	// Re-login after ResetAdminPasswordOffline revoked sessions.
	ti.Clock.Advance(time.Minute)
	resp, body = doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/login", map[string]any{
		"identifier": "owner@example.test",
		"password":   "new long recovery password",
	}, nil, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	adminCookie = requireAuditSessionCookie(t, ti, resp)

	// 1. Full list: newest first, contains every required lifecycle/invite/reset/break-glass action.
	resp, body = doJSONReq(t, ti, http.MethodGet, adminAuditLogPath+"?limit=200", nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := resp.Header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", got)
	}
	fullPage := decodeIsolation[httpapi.AdminAuditLogPage](t, body)
	if fullPage.HasMore || fullPage.NextCursor != nil {
		t.Fatalf("expected single full page, got has_more=%v next_cursor=%v", fullPage.HasMore, fullPage.NextCursor)
	}
	if fullPage.RetentionDays != 90 {
		t.Fatalf("retention_days = %d, want 90", fullPage.RetentionDays)
	}

	wantActions := []string{
		"auth.setup",
		"admin.user_created",
		"admin.role_granted",
		"admin.role_revoked",
		"admin.user_suspended",
		"admin.user_unsuspended",
		"admin.password_reset_issued",
		"admin.totp_reset_issued",
		"admin.invite_created",
		"admin.invite_revoked",
		"auth.invite_accepted",
		"admin.user_deleted",
		"cli.break_glass_disable_totp",
		"cli.break_glass_reset_password",
		"cli.break_glass_enable_hybrid",
	}
	seenActions := make(map[string]httpapi.AdminAuditLogEntry, len(fullPage.Items))
	for i, item := range fullPage.Items {
		seenActions[item.Action] = item
		if i > 0 {
			prev := fullPage.Items[i-1]
			if item.CreatedAt.After(prev.CreatedAt) || (item.CreatedAt.Equal(prev.CreatedAt) && item.ID >= prev.ID) {
				t.Fatalf("entries out of newest-first order at index %d: %v (%s) after %v (%s)", i, item.CreatedAt, item.ID, prev.CreatedAt, prev.ID)
			}
		}
	}
	for _, action := range wantActions {
		if _, ok := seenActions[action]; !ok {
			t.Errorf("missing expected audit action %q in admin audit log", action)
		}
		if !slices.Contains(fullPage.Actions, action) {
			t.Errorf("missing expected action %q in page.Actions (%v)", action, fullPage.Actions)
		}
	}
	// Verify CLI actor details and User actor enrichment.
	if cliEntry := seenActions["cli.break_glass_enable_hybrid"]; cliEntry.ActorType != "cli" || cliEntry.ActorID != "cli" || cliEntry.ActorEmail != nil {
		t.Fatalf("unexpected CLI audit entry: %+v", cliEntry)
	}
	if createdEntry := seenActions["admin.user_created"]; createdEntry.ActorType != "user" || createdEntry.ActorEmail == nil || *createdEntry.ActorEmail != "owner@example.test" {
		t.Fatalf("expected actor_email=owner@example.test on admin.user_created, got %+v", createdEntry)
	}
	// Verify deleted user's invite_accepted entry is still visible (LEFT JOIN users).
	if deletedActor := seenActions["auth.invite_accepted"]; deletedActor.ActorID != bob.ID || deletedActor.ActorEmail != nil {
		t.Fatalf("expected deleted actor %s without email, got %+v", bob.ID, deletedActor)
	}
	// Every entry and every filter option carries its plain label.
	for _, item := range fullPage.Items {
		if !auditaction.Known(item.Action) || item.ActionLabel != auditaction.Label(item.Action) {
			t.Errorf("entry %s action %q has label %q, want a written label", item.ID, item.Action, item.ActionLabel)
		}
	}
	for _, action := range fullPage.Actions {
		if fullPage.ActionLabels[action] != auditaction.Label(action) {
			t.Errorf("action_labels[%q] = %q, want %q", action, fullPage.ActionLabels[action], auditaction.Label(action))
		}
	}
	if got := seenActions["admin.role_granted"].ActionLabel; got != "Made someone an admin" {
		t.Errorf("admin.role_granted label = %q", got)
	}
	// A User target reads as that User's name; a deleted one keeps its ID only.
	if granted := seenActions["admin.role_granted"]; granted.TargetID == nil || *granted.TargetID != alice.ID ||
		granted.TargetName == nil || *granted.TargetName != "Alice Example" {
		t.Fatalf("expected admin.role_granted target named Alice Example, got %+v", granted)
	}
	if deleted := seenActions["admin.user_deleted"]; deleted.TargetID == nil || *deleted.TargetID != bob.ID || deleted.TargetName != nil {
		t.Fatalf("expected deleted user target %s without a name, got %+v", bob.ID, deleted)
	}

	// 2. Keyset pagination: walk all pages with limit=4 and compare IDs against full list.
	var pagedIDs []string
	var cursor string
	for pageIdx := 0; ; pageIdx++ {
		path := adminAuditLogPath + "?limit=4"
		if cursor != "" {
			path += "&cursor=" + url.QueryEscape(cursor)
		}
		resp, body = doJSONReq(t, ti, http.MethodGet, path, nil, adminCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		p := decodeIsolation[httpapi.AdminAuditLogPage](t, body)
		if pageIdx == 0 && len(p.Actions) == 0 {
			t.Fatal("expected first page to populate Actions")
		}
		if pageIdx > 0 && len(p.Actions) != 0 {
			t.Fatalf("expected subsequent cursor page %d to omit recomputing Actions, got %v", pageIdx, p.Actions)
		}
		for _, item := range p.Items {
			pagedIDs = append(pagedIDs, item.ID)
		}
		if !p.HasMore {
			if p.NextCursor != nil {
				t.Fatalf("expected nil next_cursor when has_more=false, got %q", *p.NextCursor)
			}
			break
		}
		if p.NextCursor == nil || *p.NextCursor == "" {
			t.Fatal("expected non-empty next_cursor when has_more=true")
		}
		cursor = *p.NextCursor
	}
	fullIDs := make([]string, len(fullPage.Items))
	for i, it := range fullPage.Items {
		fullIDs[i] = it.ID
	}
	if !slices.Equal(pagedIDs, fullIDs) {
		t.Fatalf("keyset pagination IDs (%d) != full list IDs (%d)", len(pagedIDs), len(fullIDs))
	}

	// Reject malformed cursor and wrong-prefix cursor.
	resp, body = doJSONReq(t, ti, http.MethodGet, adminAuditLogPath+"?cursor=not-valid-base64!!!", nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_cursor")

	badPrefixCursor, err := pagination.EncodeCursor(pagination.Cursor{
		Timestamp: db.FormatTime(ti.Clock.Now()),
		ID:        alice.ID,
	})
	if err != nil {
		t.Fatalf("encode bad-prefix cursor: %v", err)
	}
	resp, body = doJSONReq(t, ti, http.MethodGet, adminAuditLogPath+"?cursor="+url.QueryEscape(badPrefixCursor), nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_cursor")

	// 3. Filters: action, actor (cli, email, deleted user ID), date range (date-only & RFC 3339), combined.
	resp, body = doJSONReq(t, ti, http.MethodGet, adminAuditLogPath+"?action=admin.invite_created", nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	invitePage := decodeIsolation[httpapi.AdminAuditLogPage](t, body)
	if len(invitePage.Items) != 2 {
		t.Fatalf("expected 2 admin.invite_created entries, got %d", len(invitePage.Items))
	}
	for _, it := range invitePage.Items {
		if it.Action != "admin.invite_created" {
			t.Fatalf("unexpected action %q in action-filtered page", it.Action)
		}
	}

	resp, body = doJSONReq(t, ti, http.MethodGet, adminAuditLogPath+"?actor=CLI", nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	cliPage := decodeIsolation[httpapi.AdminAuditLogPage](t, body)
	if len(cliPage.Items) != 3 {
		t.Fatalf("expected 3 CLI break-glass entries, got %d (%+v)", len(cliPage.Items), cliPage.Items)
	}
	for _, it := range cliPage.Items {
		if it.ActorType != "cli" {
			t.Fatalf("expected actor_type=cli, got %+v", it)
		}
	}

	// Filter by deleted user ID.
	resp, body = doJSONReq(t, ti, http.MethodGet, adminAuditLogPath+"?actor="+url.QueryEscape(bob.ID), nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	bobPage := decodeIsolation[httpapi.AdminAuditLogPage](t, body)
	if len(bobPage.Items) != 1 || bobPage.Items[0].Action != "auth.invite_accepted" {
		t.Fatalf("expected 1 auth.invite_accepted for deleted user %s, got %+v", bob.ID, bobPage.Items)
	}

	// Filter by date range (day 2 only, date-only YYYY-MM-DD).
	resp, body = doJSONReq(t, ti, http.MethodGet, adminAuditLogPath+"?from="+day2+"&to="+day2, nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	day2Page := decodeIsolation[httpapi.AdminAuditLogPage](t, body)
	if len(day2Page.Items) == 0 {
		t.Fatalf("expected entries on day2 (%s)", day2)
	}
	for _, it := range day2Page.Items {
		if gotDay := it.CreatedAt.UTC().Format(time.DateOnly); gotDay != day2 {
			t.Fatalf("date range [%s..%s] returned entry from %s (%s)", day2, day2, gotDay, it.Action)
		}
	}

	// Combined filter: action + actor + RFC3339 timestamp range.
	cliReset := seenActions["cli.break_glass_reset_password"]
	combinedQ := url.Values{
		"action": {"cli.break_glass_reset_password"},
		"actor":  {"cli"},
		"from":   {cliReset.CreatedAt.Add(-time.Second).Format(time.RFC3339)},
		"to":     {cliReset.CreatedAt.Add(time.Second).Format(time.RFC3339)},
	}
	resp, body = doJSONReq(t, ti, http.MethodGet, adminAuditLogPath+"?"+combinedQ.Encode(), nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	combinedPage := decodeIsolation[httpapi.AdminAuditLogPage](t, body)
	if len(combinedPage.Items) != 1 || combinedPage.Items[0].ID != cliReset.ID {
		t.Fatalf("combined filter returned %+v, want [%s]", combinedPage.Items, cliReset.ID)
	}

	// Invalid date/timezone filters -> 422 validation_failed.
	for _, bad := range []string{
		"?from=not-a-date",
		"?to=2026-99-99",
		"?from=" + day3 + "&to=" + day1,
		"?timezone=Mars/Olympus_Mons",
	} {
		resp, body = doJSONReq(t, ti, http.MethodGet, adminAuditLogPath+bad, nil, adminCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")
	}

	// Non-UTC timezone day boundary: 2026-06-15T01:30:00Z is 2026-06-14 18:30 in America/Los_Angeles (UTC-7)
	// and 2026-06-15 in UTC.
	tzEventID := id.MustNew(id.PrefixAuditLog)
	if err := ti.DB.WriteQueries().InsertAuditLog(t.Context(), sqlcgen.InsertAuditLogParams{
		ID:           tzEventID,
		ActorType:    "cli",
		ActorID:      "cli",
		Action:       "cli.tz_boundary_test",
		MetadataJson: "{}",
		CreatedAt:    db.FormatTime(time.Date(2026, 6, 15, 1, 30, 0, 0, time.UTC)),
	}); err != nil {
		t.Fatalf("seed tz boundary audit row: %v", err)
	}
	resp, body = doJSONReq(t, ti, http.MethodGet, adminAuditLogPath+"?action=cli.tz_boundary_test&from=2026-06-14&to=2026-06-14&timezone=America/Los_Angeles", nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if tzPage := decodeIsolation[httpapi.AdminAuditLogPage](t, body); len(tzPage.Items) != 1 || tzPage.Items[0].ID != tzEventID {
		t.Fatalf("expected tz boundary event on 2026-06-14 America/Los_Angeles, got %+v", tzPage.Items)
	}
	resp, body = doJSONReq(t, ti, http.MethodGet, adminAuditLogPath+"?action=cli.tz_boundary_test&from=2026-06-14&to=2026-06-14&timezone=UTC", nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if tzPage := decodeIsolation[httpapi.AdminAuditLogPage](t, body); len(tzPage.Items) != 0 {
		t.Fatalf("expected 0 events on 2026-06-14 UTC, got %+v", tzPage.Items)
	}

	// Non-ASCII display name matches case-insensitively (Unicode case folding), and CSV neutralizes formula cells.
	stepUpAccount(t, ti, adminCookie, "new long recovery password")
	resp, body = doJSONReq(t, ti, http.MethodPost, adminUserPath, map[string]any{
		"email":        "=1+2@example.test",
		"username":     "emile",
		"display_name": "Émile Zola",
		"password":     isolationPassword,
	}, adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	emile := decodeIsolation[auth.User](t, body)
	if err := ti.DB.WriteQueries().InsertAuditLog(t.Context(), sqlcgen.InsertAuditLogParams{
		ID:           id.MustNew(id.PrefixAuditLog),
		ActorType:    "user",
		ActorID:      emile.ID,
		Action:       "auth.unicode_formula_test",
		MetadataJson: "{}",
		CreatedAt:    db.FormatTime(ti.Clock.Now().UTC()),
	}); err != nil {
		t.Fatalf("seed unicode/formula audit row: %v", err)
	}
	resp, body = doJSONReq(t, ti, http.MethodGet, adminAuditLogPath+"?actor="+url.QueryEscape("émile"), nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if uPage := decodeIsolation[httpapi.AdminAuditLogPage](t, body); len(uPage.Items) != 1 || uPage.Items[0].Action != "auth.unicode_formula_test" {
		t.Fatalf("expected Unicode actor filter 'émile' to match Émile Zola, got %+v", uPage.Items)
	}
	resp, body = doJSONReq(t, ti, http.MethodGet, adminAuditLogExportPath+"?format=csv&action=auth.unicode_formula_test", nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	formulaCSV, err := csv.NewReader(bytes.NewReader(body)).ReadAll()
	if err != nil || len(formulaCSV) != 2 || formulaCSV[1][4] != "'=1+2@example.test" {
		t.Fatalf("expected CSV formula cell to be apostrophe-prefixed, got %v (err=%v)", formulaCSV, err)
	}

	// 4. Streaming export: JSON and CSV matching filters, plus check=true and empty export.
	resp, body = doJSONReq(t, ti, http.MethodGet, adminAuditLogExportPath+"?format=json&actor=cli&from="+day3+"&to="+day3, nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		t.Fatalf("JSON export Content-Type = %q", ct)
	}
	if cd := resp.Header.Get("Content-Disposition"); cd != `attachment; filename="outpost-audit-log.json"` {
		t.Fatalf("JSON export Content-Disposition = %q", cd)
	}
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("JSON export Cache-Control = %q", cc)
	}
	var exportedJSON []httpapi.AdminAuditLogEntry
	if err := json.Unmarshal(body, &exportedJSON); err != nil {
		t.Fatalf("unmarshal JSON export: %v\nbody=%s", err, body)
	}
	if len(exportedJSON) != len(cliPage.Items) {
		t.Fatalf("JSON export count = %d, want %d", len(exportedJSON), len(cliPage.Items))
	}
	for i := range exportedJSON {
		if exportedJSON[i].ID != cliPage.Items[i].ID {
			t.Fatalf("JSON export[%d].ID = %s, want %s", i, exportedJSON[i].ID, cliPage.Items[i].ID)
		}
	}

	resp, body = doJSONReq(t, ti, http.MethodGet, adminAuditLogExportPath+"?format=csv&actor=cli&from="+day3+"&to="+day3, nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/csv") {
		t.Fatalf("CSV export Content-Type = %q", ct)
	}
	if cd := resp.Header.Get("Content-Disposition"); cd != `attachment; filename="outpost-audit-log.csv"` {
		t.Fatalf("CSV export Content-Disposition = %q", cd)
	}
	records, err := csv.NewReader(bytes.NewReader(body)).ReadAll()
	if err != nil {
		t.Fatalf("parse CSV export: %v\nbody=%s", err, body)
	}
	wantHeader := []string{"id", "created_at", "actor_type", "actor_id", "actor_email", "actor_username", "action", "target_type", "target_id", "client_ip", "metadata"}
	if len(records) != len(cliPage.Items)+1 || !slices.Equal(records[0], wantHeader) {
		t.Fatalf("unexpected CSV header/rows: len=%d header=%v", len(records), records[0])
	}
	for i, item := range cliPage.Items {
		row := records[i+1]
		if row[0] != item.ID || row[2] != "cli" || row[3] != "cli" || row[6] != item.Action {
			t.Fatalf("CSV row %d = %v, want ID=%s action=%s", i, row, item.ID, item.Action)
		}
	}

	// Empty filter result exports valid empty JSON array and header-only CSV.
	resp, body = doJSONReq(t, ti, http.MethodGet, adminAuditLogExportPath+"?format=json&action=no.such.action", nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var emptyJSON []httpapi.AdminAuditLogEntry
	if err := json.Unmarshal(body, &emptyJSON); err != nil || len(emptyJSON) != 0 {
		t.Fatalf("empty JSON export = %q, err=%v", body, err)
	}
	resp, body = doJSONReq(t, ti, http.MethodGet, adminAuditLogExportPath+"?format=csv&action=no.such.action", nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	emptyCSV, err := csv.NewReader(bytes.NewReader(body)).ReadAll()
	if err != nil || len(emptyCSV) != 1 || !slices.Equal(emptyCSV[0], wantHeader) {
		t.Fatalf("empty CSV export = %v, err=%v", emptyCSV, err)
	}

	// check=true returns 204 when valid and 422 when invalid.
	resp, body = doJSONReq(t, ti, http.MethodGet, adminAuditLogExportPath+"?format=csv&check=true", nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	if len(body) != 0 {
		t.Fatalf("check=true returned non-empty body %q", body)
	}
	resp, body = doJSONReq(t, ti, http.MethodGet, adminAuditLogExportPath+"?format=csv&check=true&from="+day3+"&to="+day1, nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")
	resp, body = doJSONReq(t, ti, http.MethodGet, adminAuditLogExportPath+"?format=xml", nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "")

	// 5. Multi-batch streaming export (> 200 rows) streams every row without truncation or duplicates.
	const seededCount = 235
	baseTime := ti.Clock.Now().UTC().Add(-10 * time.Hour)
	if err := ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		for i := range seededCount {
			if err := q.InsertAuditLog(ctx, sqlcgen.InsertAuditLogParams{
				ID:           id.MustNew(id.PrefixAuditLog),
				ActorType:    "cli",
				ActorID:      "cli",
				Action:       "cli.batch_export_test",
				MetadataJson: `{"seq":` + jsonNumber(i) + `}`,
				CreatedAt:    db.FormatTime(baseTime.Add(time.Duration(i) * time.Second)),
			}); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatalf("seed batch audit rows: %v", err)
	}

	resp, body = doJSONReq(t, ti, http.MethodGet, adminAuditLogExportPath+"?format=json&action=cli.batch_export_test", nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var batchJSON []httpapi.AdminAuditLogEntry
	if err := json.Unmarshal(body, &batchJSON); err != nil {
		t.Fatalf("unmarshal multi-batch JSON export: %v", err)
	}
	if len(batchJSON) != seededCount {
		t.Fatalf("multi-batch JSON export count = %d, want %d", len(batchJSON), seededCount)
	}
	seenIDs := make(map[string]struct{}, len(batchJSON))
	for i, it := range batchJSON {
		if _, dup := seenIDs[it.ID]; dup {
			t.Fatalf("duplicate entry %s in multi-batch JSON export", it.ID)
		}
		seenIDs[it.ID] = struct{}{}
		if i > 0 && it.CreatedAt.After(batchJSON[i-1].CreatedAt) {
			t.Fatalf("multi-batch JSON export out of order at %d", i)
		}
	}

	resp, body = doJSONReq(t, ti, http.MethodGet, adminAuditLogExportPath+"?format=csv&action=cli.batch_export_test", nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	batchCSV, err := csv.NewReader(bytes.NewReader(body)).ReadAll()
	if err != nil {
		t.Fatalf("parse multi-batch CSV export: %v", err)
	}
	if len(batchCSV) != seededCount+1 {
		t.Fatalf("multi-batch CSV row count = %d, want %d", len(batchCSV), seededCount+1)
	}
}

func TestAdminAuditLogAppendOnlyAndIndexes(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	headers := sameOriginHeaders(ti)

	resp, body := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/setup", map[string]any{
		"email":    "admin@example.test",
		"password": isolationPassword,
	}, nil, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	adminCookie := requireAuditSessionCookie(t, ti, resp)

	resp, body = doJSONReq(t, ti, http.MethodGet, adminAuditLogPath, nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	page := decodeIsolation[httpapi.AdminAuditLogPage](t, body)
	if len(page.Items) == 0 {
		t.Fatal("expected at least one audit log entry after setup")
	}
	entryID := page.Items[0].ID

	beforeCount, err := ti.DB.Queries().CountAuditLogs(t.Context())
	if err != nil {
		t.Fatalf("CountAuditLogs: %v", err)
	}

	// Collection path rejects every mutating HTTP method (append-only).
	for _, method := range []string{http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete} {
		resp, body = doJSONReq(t, ti, method, adminAuditLogPath, map[string]any{"action": "tamper"}, adminCookie, headers)
		assertAccountStatus(t, resp, body, http.StatusMethodNotAllowed, "method_not_allowed")
	}
	// Item-level mutations have no route and return 404.
	for _, method := range []string{http.MethodPut, http.MethodPatch, http.MethodDelete} {
		resp, body = doJSONReq(t, ti, method, adminAuditLogPath+"/"+entryID, map[string]any{"action": "tamper"}, adminCookie, headers)
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	}

	afterCount, err := ti.DB.Queries().CountAuditLogs(t.Context())
	if err != nil {
		t.Fatalf("CountAuditLogs after mutation attempts: %v", err)
	}
	if afterCount != beforeCount {
		t.Fatalf("audit_logs row count changed from %d to %d after rejected mutations", beforeCount, afterCount)
	}

	// Verify SQLite uses the new Admin Audit Log indexes without temp B-tree sorting.
	assertPlan := func(name, query, wantIndex string, args ...any) {
		t.Helper()
		rows, err := ti.DB.Reader().QueryContext(t.Context(), "EXPLAIN QUERY PLAN "+query, args...)
		if err != nil {
			t.Fatalf("%s EXPLAIN QUERY PLAN: %v", name, err)
		}
		defer rows.Close()
		var details []string
		for rows.Next() {
			var id, parent, notused int
			var detail string
			if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
				t.Fatalf("%s scan plan: %v", name, err)
			}
			details = append(details, detail)
		}
		plan := strings.Join(details, "\n")
		if !strings.Contains(plan, wantIndex) {
			t.Errorf("%s plan did not use %s:\n%s", name, wantIndex, plan)
		}
		if strings.Contains(plan, "USE TEMP B-TREE FOR ORDER BY") {
			t.Errorf("%s plan used a temp B-tree for ORDER BY:\n%s", name, plan)
		}
	}

	assertPlan("ListAdminAuditLogs", `
		SELECT a.id FROM audit_logs a
		LEFT JOIN users u ON a.actor_type = 'user' AND u.id = a.actor_id
		WHERE (a.created_at, a.id) < (?, ?) AND a.created_at >= ? AND a.created_at <= ?
		ORDER BY a.created_at DESC, a.id DESC LIMIT 50`,
		"idx_audit_logs_created_id", "~", "~", "", "~")

	assertPlan("ListAdminAuditLogsByAction", `
		SELECT a.id FROM audit_logs a
		LEFT JOIN users u ON a.actor_type = 'user' AND u.id = a.actor_id
		WHERE a.action = ? AND (a.created_at, a.id) < (?, ?) AND a.created_at >= ? AND a.created_at <= ?
		ORDER BY a.created_at DESC, a.id DESC LIMIT 50`,
		"idx_audit_logs_action_created_id", "auth.setup", "~", "~", "", "~")

	// Verify User's own security activity endpoint still works unchanged.
	resp, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/me/security/activity", nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var selfActivity pagination.Page[httpapi.SecurityActivityResponse]
	if err := json.Unmarshal(body, &selfActivity); err != nil {
		t.Fatalf("decode /api/v1/me/security/activity: %v", err)
	}
	if len(selfActivity.Items) == 0 {
		t.Fatal("expected authenticated User to still see own security activity")
	}
}

func jsonNumber(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}

func requireAuditSessionCookie(t *testing.T, ti *testutil.TestInstance, resp *http.Response) *http.Cookie {
	t.Helper()
	name := sessionCookieName(ti)
	c := findCookie(resp, name)
	if c == nil {
		t.Fatalf("missing %s cookie", name)
	}
	return c
}

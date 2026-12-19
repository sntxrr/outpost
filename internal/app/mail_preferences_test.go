package app_test

import (
	"net/http"
	"strconv"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/settings"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func TestMailPreferencesHTTP(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	const path = "/api/v1/me/preferences"

	getPrefs := func(cookie *http.Cookie) settings.Preferences {
		t.Helper()
		resp, body := doJSONReq(t, f.ti, http.MethodGet, path, nil, cookie, nil)
		assertAccountStatus(t, resp, body, 200, "")
		return decodeIsolation[settings.Preferences](t, body)
	}

	assertDefaults := func(t *testing.T, prefs settings.Preferences) {
		t.Helper()
		if prefs.MailLayout != "right_split" {
			t.Errorf("MailLayout = %q, want right_split", prefs.MailLayout)
		}
		if prefs.MailDensity != "compact" {
			t.Errorf("MailDensity = %q, want compact", prefs.MailDensity)
		}
		if !prefs.MailConversationGrouping {
			t.Errorf("MailConversationGrouping = false, want true")
		}
		if prefs.MailMarkReadDelay != "short_pause" {
			t.Errorf("MailMarkReadDelay = %q, want short_pause", prefs.MailMarkReadDelay)
		}
		if prefs.MailUndoSendSeconds != 5 {
			t.Errorf("MailUndoSendSeconds = %d, want 5", prefs.MailUndoSendSeconds)
		}
		if prefs.MailInlineImageSize != "large" {
			t.Errorf("MailInlineImageSize = %q, want large", prefs.MailInlineImageSize)
		}
		if !prefs.MailSendChecksEnabled {
			t.Errorf("MailSendChecksEnabled = false, want true")
		}
		if !prefs.MailSuggestFollowUp {
			t.Errorf("MailSuggestFollowUp = false, want true")
		}
		if prefs.BadgeMode != "dot" {
			t.Errorf("BadgeMode = %q, want dot", prefs.BadgeMode)
		}
		if prefs.MailBadgeMode != "dot" {
			t.Errorf("MailBadgeMode = %q, want dot", prefs.MailBadgeMode)
		}
		if prefs.TasksBadgeMode != "dot" {
			t.Errorf("TasksBadgeMode = %q, want dot", prefs.TasksBadgeMode)
		}
		if prefs.MailTabTitleCount {
			t.Errorf("MailTabTitleCount = true, want false")
		}
		if prefs.MailDesktopNotifications {
			t.Errorf("MailDesktopNotifications = true, want false")
		}
		if prefs.MailFollowUpDesktopNotifications {
			t.Errorf("MailFollowUpDesktopNotifications = true, want false")
		}
		if prefs.CalendarDefaultID != "" {
			t.Errorf("CalendarDefaultID = %q, want empty", prefs.CalendarDefaultID)
		}
		if prefs.MailInviteCalendarID != "" {
			t.Errorf("MailInviteCalendarID = %q, want empty", prefs.MailInviteCalendarID)
		}
		if prefs.MailStartupAccountID != "" {
			t.Errorf("MailStartupAccountID = %q, want empty", prefs.MailStartupAccountID)
		}
		if prefs.MailHiddenViews == nil || len(prefs.MailHiddenViews) != 0 {
			t.Errorf("MailHiddenViews = %#v, want empty non-nil slice", prefs.MailHiddenViews)
		}
		if !prefs.MailPurchasesIncludeShipping {
			t.Errorf("MailPurchasesIncludeShipping = false, want true")
		}
		if prefs.MailSwipeLeft != "archive" {
			t.Errorf("MailSwipeLeft = %q, want archive", prefs.MailSwipeLeft)
		}
		if prefs.MailSwipeRight != "toggle_read" {
			t.Errorf("MailSwipeRight = %q, want toggle_read", prefs.MailSwipeRight)
		}
	}

	// Fresh User gets all Mail defaults.
	prefs := getPrefs(f.aliceCookie)
	assertDefaults(t, prefs)

	// Saving an unrelated preference preserves all Mail defaults (including non-zero ones).
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = prefs.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, path, map[string]any{"mode": "dark"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	prefs = getPrefs(f.aliceCookie)
	assertDefaults(t, prefs)

	// Create a Calendar and a Mail Account for Alice so we can save mail_invite_calendar_id and mail_startup_account_id.
	cal := createCalendarHTTP(t, f)
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Alice Personal",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "alice-secret-password",
	})

	// Update every Mail preference, including falsy/zero overrides (false, 0) that must not revert to defaults.
	headers["If-Match"] = prefs.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, path, map[string]any{
		"mail_layout":                "bottom_split",
		"mail_density":               "comfortable",
		"mail_conversation_grouping": false,
		"mail_mark_read_delay":       "immediate",
		"mail_undo_send_seconds":     0,
		"mail_inline_image_size":              "small",
		"mail_send_checks_enabled":            false,
		"mail_suggest_follow_up":              false,
		"mail_badge_mode":                     "count",
		"mail_tab_title_count":                true,
		"mail_desktop_notifications":          true,
		"mail_followup_desktop_notifications": true,
		"calendar_default_id":        cal.ID,
		"mail_invite_calendar_id":         cal.ID,
		"mail_startup_account_id":         acct.ID,
		"mail_hidden_views":               []string{"newsletters", "purchases"},
		"mail_purchases_include_shipping": false,
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")

	updated := getPrefs(f.aliceCookie)
	if updated.MailLayout != "bottom_split" ||
		updated.MailDensity != "comfortable" ||
		updated.MailConversationGrouping ||
		updated.MailMarkReadDelay != "immediate" ||
		updated.MailUndoSendSeconds != 0 ||
		updated.MailInlineImageSize != "small" ||
		updated.MailSendChecksEnabled ||
		updated.MailSuggestFollowUp ||
		updated.BadgeMode != "count" ||
		updated.MailBadgeMode != "count" ||
		updated.TasksBadgeMode != "count" ||
		!updated.MailTabTitleCount ||
		!updated.MailDesktopNotifications ||
		!updated.MailFollowUpDesktopNotifications ||
		updated.CalendarDefaultID != cal.ID ||
		updated.MailInviteCalendarID != cal.ID ||
		updated.MailStartupAccountID != acct.ID ||
		len(updated.MailHiddenViews) != 2 ||
		updated.MailHiddenViews[0] != "newsletters" ||
		updated.MailHiddenViews[1] != "purchases" ||
		updated.MailPurchasesIncludeShipping {
		t.Fatalf("Mail preferences did not persist: %+v", updated)
	}

	// Flipping mail_purchases_include_shipping must atomically enqueue mail.reconcile_purchases for Alice's Workspace.
	var reconcileCount int
	if err := f.ti.DB.Reader().QueryRowContext(
		t.Context(),
		`SELECT COUNT(*) FROM jobs WHERE workspace_id = ? AND kind = 'mail.reconcile_purchases'`,
		f.alice.WorkspaceID,
	).Scan(&reconcileCount); err != nil {
		t.Fatalf("count mail.reconcile_purchases jobs: %v", err)
	}
	if reconcileCount < 1 {
		t.Fatalf("expected mail.reconcile_purchases job after flipping mail_purchases_include_shipping, got %d", reconcileCount)
	}

	// Exercise remaining valid enum values and clearing calendar_default_id, mail_invite_calendar_id, and mail_startup_account_id.
	headers["If-Match"] = updated.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, path, map[string]any{
		"mail_layout":             "list",
		"mail_density":            "compact",
		"mail_mark_read_delay":    "manual",
		"mail_undo_send_seconds":  30,
		"badge_mode":              "off",
		"calendar_default_id":     "",
		"mail_invite_calendar_id": "",
		"mail_startup_account_id": "",
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")

	updated = getPrefs(f.aliceCookie)
	if updated.MailLayout != "list" ||
		updated.MailDensity != "compact" ||
		updated.MailMarkReadDelay != "manual" ||
		updated.MailUndoSendSeconds != 30 ||
		updated.BadgeMode != "off" ||
		updated.MailBadgeMode != "off" ||
		updated.TasksBadgeMode != "off" ||
		updated.CalendarDefaultID != "" ||
		updated.MailInviteCalendarID != "" ||
		updated.MailStartupAccountID != "" {
		t.Fatalf("second Mail preferences patch did not persist: %+v", updated)
	}

	// Verify 10s undo delay is also accepted.
	headers["If-Match"] = updated.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, path, map[string]any{
		"mail_undo_send_seconds": 10,
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	if got := getPrefs(f.aliceCookie).MailUndoSendSeconds; got != 10 {
		t.Fatalf("MailUndoSendSeconds = %d, want 10", got)
	}

	// Invalid enum / undo / conflicting badge mode values are rejected with 422.
	for name, payload := range map[string]map[string]any{
		"bad layout":                  {"mail_layout": "three_column"},
		"bad density":                 {"mail_density": "spacious"},
		"bad read delay":              {"mail_mark_read_delay": "5s"},
		"bad undo delay":              {"mail_undo_send_seconds": 15},
		"bad inline image size":       {"mail_inline_image_size": "extra_large"},
		"bad badge mode":              {"mail_badge_mode": "number"},
		"bad unified badge mode":      {"badge_mode": "number"},
		"conflicting badge and mail":  {"badge_mode": "dot", "mail_badge_mode": "count"},
		"conflicting badge and tasks": {"badge_mode": "off", "tasks_badge_mode": "dot"},
		"conflicting mail and tasks":  {"mail_badge_mode": "count", "tasks_badge_mode": "off"},
		"bad hidden view":             {"mail_hidden_views": []string{"invites", "bogus"}},
	} {
		t.Run(name, func(t *testing.T) {
			resp, body := doJSONReq(t, f.ti, http.MethodPatch, path, payload, f.aliceCookie, sameOriginHeaders(f.ti))
			if resp.StatusCode != http.StatusUnprocessableEntity {
				t.Fatalf("%s: status = %d, want 422; body=%s", name, resp.StatusCode, body)
			}
		})
	}

	// Read-only Calendar (such as a subscribed Calendar) is rejected with 422.
	roCal := createCalendarHTTP(t, f)
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `UPDATE calendars SET read_only = 1 WHERE id = ?`, roCal.ID); err != nil {
		t.Fatalf("mark calendar read_only: %v", err)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, path, map[string]any{
		"mail_invite_calendar_id": roCal.ID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	if resp.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("read-only calendar status = %d, want 422; body=%s", resp.StatusCode, body)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, path, map[string]any{
		"calendar_default_id": roCal.ID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	if resp.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("read-only default calendar status = %d, want 422; body=%s", resp.StatusCode, body)
	}
	if got := getPrefs(f.aliceCookie).CalendarDefaultID; got != "" {
		t.Fatalf("Alice saved read-only default Calendar ID: %q", got)
	}

	// Unknown Calendar ID is rejected with 404 for calendar_default_id.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, path, map[string]any{
		"calendar_default_id": "cal_nonexistent",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	if got := getPrefs(f.aliceCookie).CalendarDefaultID; got != "" {
		t.Fatalf("Alice saved unknown default Calendar ID: %q", got)
	}

	// Unknown startup Mail Account ID is rejected with 404.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, path, map[string]any{
		"mail_startup_account_id": "mac_nonexistent",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	if got := getPrefs(f.aliceCookie).MailStartupAccountID; got != "" {
		t.Fatalf("Alice saved unknown startup account ID: %q", got)
	}

	// Isolation: Bob and Admin still have defaults, and Bob cannot reference Alice's Calendar or Mail Account.
	assertDefaults(t, getPrefs(f.bobCookie))
	assertDefaults(t, getPrefs(f.adminCookie))

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, path, map[string]any{
		"calendar_default_id": cal.ID,
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	if got := getPrefs(f.bobCookie).CalendarDefaultID; got != "" {
		t.Fatalf("Bob saved Alice's default Calendar ID: %q", got)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, path, map[string]any{
		"mail_invite_calendar_id": cal.ID,
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	if got := getPrefs(f.bobCookie).MailInviteCalendarID; got != "" {
		t.Fatalf("Bob saved Alice's Calendar ID: %q", got)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, path, map[string]any{
		"mail_startup_account_id": acct.ID,
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	if got := getPrefs(f.bobCookie).MailStartupAccountID; got != "" {
		t.Fatalf("Bob saved Alice's Mail Account ID: %q", got)
	}
}

func TestPreferencesLatestSeqHeader(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	const path = "/api/v1/me/preferences"

	parseSeq := func(resp *http.Response) int64 {
		t.Helper()
		raw := resp.Header.Get(wsync.HeaderLatestSeq)
		seq, err := strconv.ParseInt(raw, 10, 64)
		if err != nil {
			t.Fatalf("%s = %q (%v)", wsync.HeaderLatestSeq, raw, err)
		}
		return seq
	}

	resp, body := doJSONReq(t, f.ti, http.MethodGet, path, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	seqBefore := parseSeq(resp)

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, path, map[string]any{
		"mode": "dark",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	seqAfterPatch := parseSeq(resp)
	if seqAfterPatch <= seqBefore {
		t.Fatalf("PATCH %s = %d, want > %d", wsync.HeaderLatestSeq, seqAfterPatch, seqBefore)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodGet, path, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	seqAfterGet := parseSeq(resp)
	if seqAfterGet != seqAfterPatch {
		t.Fatalf("GET %s = %d, want %d", wsync.HeaderLatestSeq, seqAfterGet, seqAfterPatch)
	}
}

func TestMailSwipePreferencesHTTP(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	const path = "/api/v1/me/preferences"

	getPrefs := func(cookie *http.Cookie) settings.Preferences {
		t.Helper()
		resp, body := doJSONReq(t, f.ti, http.MethodGet, path, nil, cookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		return decodeIsolation[settings.Preferences](t, body)
	}

	initial := getPrefs(f.aliceCookie)
	if initial.MailSwipeLeft != "archive" || initial.MailSwipeRight != "toggle_read" {
		t.Fatalf("defaults = (%q, %q), want (archive, toggle_read)", initial.MailSwipeLeft, initial.MailSwipeRight)
	}

	validActions := []string{"archive", "trash", "toggle_read", "snooze", "pin", "star", "move", "none"}
	etag := initial.ETag
	for i, left := range validActions {
		right := validActions[(i+1)%len(validActions)]
		headers := sameOriginHeaders(f.ti)
		headers["If-Match"] = etag
		resp, body := doJSONReq(t, f.ti, http.MethodPatch, path, map[string]any{
			"mail_swipe_left":  left,
			"mail_swipe_right": right,
		}, f.aliceCookie, headers)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		patched := decodeIsolation[settings.Preferences](t, body)
		if patched.MailSwipeLeft != left || patched.MailSwipeRight != right {
			t.Fatalf("PATCH returned (%q, %q), want (%q, %q)", patched.MailSwipeLeft, patched.MailSwipeRight, left, right)
		}
		fetched := getPrefs(f.aliceCookie)
		if fetched.MailSwipeLeft != left || fetched.MailSwipeRight != right {
			t.Fatalf("GET returned (%q, %q), want (%q, %q)", fetched.MailSwipeLeft, fetched.MailSwipeRight, left, right)
		}
		etag = fetched.ETag
	}

	// Reject invalid swipe values with 422.
	for name, payload := range map[string]map[string]any{
		"invalid left":  {"mail_swipe_left": "delete"},
		"invalid right": {"mail_swipe_right": "flag"},
		"empty left":    {"mail_swipe_left": ""},
		"empty right":   {"mail_swipe_right": ""},
	} {
		t.Run(name, func(t *testing.T) {
			headers := sameOriginHeaders(f.ti)
			headers["If-Match"] = etag
			resp, body := doJSONReq(t, f.ti, http.MethodPatch, path, payload, f.aliceCookie, headers)
			if resp.StatusCode != http.StatusUnprocessableEntity {
				t.Fatalf("%s: status = %d, want 422; body=%s", name, resp.StatusCode, body)
			}
		})
	}

	// Enforce If-Match 412 with a stale ETag.
	staleHeaders := sameOriginHeaders(f.ti)
	staleHeaders["If-Match"] = initial.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, path, map[string]any{
		"mail_swipe_left": "trash",
	}, f.aliceCookie, staleHeaders)
	assertAccountStatus(t, resp, body, http.StatusPreconditionFailed, "version_conflict")

	// Bob remains isolated with defaults.
	bob := getPrefs(f.bobCookie)
	if bob.MailSwipeLeft != "archive" || bob.MailSwipeRight != "toggle_read" {
		t.Fatalf("bob defaults = (%q, %q), want (archive, toggle_read)", bob.MailSwipeLeft, bob.MailSwipeRight)
	}
}

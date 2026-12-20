package app_test

import (
	"encoding/json"
	"net/http"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func init() {
	registerAdminContentCheck("admin_external_lookups_settings", func(t *testing.T, f adminContentFixture) []byte {
		// Flip Alice's Workspace preference first so this check also verifies that
		// Alice's preference does not affect Instance-level Admin settings, while
		// TestAdminContentPrivacy scans the returned Admin responses for any planted
		// Workspace markers.
		aliceResp, aliceBody := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
			"external_lookups_enabled": false,
		}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, aliceResp, aliceBody, http.StatusOK, "")

		getBody := f.getAdmin(t, "/api/v1/admin/settings")
		var getPayload struct {
			Settings []settings.GeneralSetting `json:"settings"`
		}
		if err := json.Unmarshal(getBody, &getPayload); err != nil {
			t.Fatalf("decode GET /api/v1/admin/settings: %v", err)
		}
		extSetting, ok := findGeneralSetting(getPayload.Settings, config.ExternalLookupsEnabledKey)
		if !ok || extSetting.Value != true {
			t.Fatalf("expected %s=true in GET /api/v1/admin/settings, got %+v", config.ExternalLookupsEnabledKey, extSetting)
		}

		// Always restore the shared TestInstance settings even if an assertion fails
		// so subsequent TestAdminContentPrivacy subtests see default settings.
		t.Cleanup(func() {
			restoreResp, restoreBody := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
				"external_lookups_enabled":   true,
				"mail_dkim_dns_verification": true,
				"web_push_enabled":           true,
			}, f.adminCookie, sameOriginHeaders(f.ti))
			assertAccountStatus(t, restoreResp, restoreBody, http.StatusOK, "")
		})

		// Exercise the one-click disable surface as well so its HTTP response is
		// scanned for private Workspace markers.
		patchResp, patchBody := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
			"disable_optional_external_calls": true,
		}, f.adminCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, patchResp, patchBody, http.StatusOK, "")

		out := make([]byte, 0, len(getBody)+1+len(patchBody))
		out = append(out, getBody...)
		out = append(out, '\n')
		out = append(out, patchBody...)
		return out
	})
}

func findGeneralSetting(rows []settings.GeneralSetting, key string) (settings.GeneralSetting, bool) {
	idx := slices.IndexFunc(rows, func(s settings.GeneralSetting) bool { return s.Key == key })
	if idx < 0 {
		return settings.GeneralSetting{}, false
	}
	return rows[idx], true
}

func TestPreferencesExternalLookupsHTTP(t *testing.T) {
	t.Parallel()

	f := newSingleUserFixture(t)

	// Initial GET defaults external_lookups_enabled to true and returns ETag + X-Outpost-Latest-Seq.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/preferences", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	initialETag := resp.Header.Get("ETag")
	initialSeqStr := resp.Header.Get("X-Outpost-Latest-Seq")
	initialSeq, err := strconv.ParseInt(initialSeqStr, 10, 64)
	if err != nil {
		t.Fatalf("parse initial X-Outpost-Latest-Seq %q: %v", initialSeqStr, err)
	}
	var initialPrefs settings.Preferences
	if err := json.Unmarshal(body, &initialPrefs); err != nil {
		t.Fatalf("decode initial preferences: %v", err)
	}
	if !initialPrefs.ExternalLookupsEnabled || initialPrefs.ETag != initialETag {
		t.Fatalf("initial prefs = (ext=%v etag=%q), want (true, %q)", initialPrefs.ExternalLookupsEnabled, initialPrefs.ETag, initialETag)
	}

	// PATCH with matching If-Match persists external_lookups_enabled=false, rotates ETag,
	// increments X-Outpost-Latest-Seq, and publishes a settings/preferences delta-sync change.
	patchHeaders := sameOriginHeaders(f.ti)
	patchHeaders["If-Match"] = initialETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
		"external_lookups_enabled": false,
	}, f.aliceCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	nextETag := resp.Header.Get("ETag")
	nextSeq, err := strconv.ParseInt(resp.Header.Get("X-Outpost-Latest-Seq"), 10, 64)
	if err != nil {
		t.Fatalf("parse updated X-Outpost-Latest-Seq: %v", err)
	}
	if nextETag == "" || nextETag == initialETag {
		t.Fatalf("ETag did not rotate: before=%q after=%q", initialETag, nextETag)
	}
	if nextSeq <= initialSeq {
		t.Fatalf("X-Outpost-Latest-Seq = %d, want > %d", nextSeq, initialSeq)
	}
	var updatedPrefs settings.Preferences
	if err := json.Unmarshal(body, &updatedPrefs); err != nil {
		t.Fatalf("decode updated preferences: %v", err)
	}
	if updatedPrefs.ExternalLookupsEnabled || updatedPrefs.ETag != nextETag {
		t.Fatalf("updated prefs = (ext=%v etag=%q), want (false, %q)", updatedPrefs.ExternalLookupsEnabled, updatedPrefs.ETag, nextETag)
	}

	// Delta sync HTTP endpoint exposes the settings/preferences change with the new ETag.
	syncResp, syncBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/sync/changes?since="+strconv.FormatInt(initialSeq, 10)+"&pillars=settings", nil, f.aliceCookie, nil)
	assertAccountStatus(t, syncResp, syncBody, http.StatusOK, "")
	var changes httpapi.SyncChangesResponseBody
	if err := json.Unmarshal(syncBody, &changes); err != nil {
		t.Fatalf("decode sync changes: %v", err)
	}
	foundChange := false
	for _, item := range changes.Items {
		if item.Pillar == "settings" && item.ResourceType == "preferences" && item.Seq == nextSeq && item.ETag != nil && *item.ETag == nextETag {
			foundChange = true
			break
		}
	}
	if !foundChange {
		t.Fatalf("sync changes %+v missing settings/preferences change at seq %d etag %q", changes.Items, nextSeq, nextETag)
	}

	// Stale If-Match returns HTTP 412 version_conflict.
	staleHeaders := sameOriginHeaders(f.ti)
	staleHeaders["If-Match"] = initialETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
		"external_lookups_enabled": true,
	}, f.aliceCookie, staleHeaders)
	assertAccountStatus(t, resp, body, http.StatusPreconditionFailed, "version_conflict")
}

func TestGeneralSettingsExternalLookupsAndOneClickOptOutHTTP(t *testing.T) {
	t.Parallel()

	f := newIsolationFixture(t)
	headers := sameOriginHeaders(f.ti)

	// Non-admin is refused with 403 admin_required.
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"disable_optional_external_calls": true,
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "admin_required")

	// Admin with expired step-up is refused with 403 step_up_required.
	f.ti.Clock.Advance(auth.StepUpWindow + time.Minute)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"external_lookups_enabled": false,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "step_up_required")

	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)

	// Default capabilities expose features.external_lookups=true and external_lookups_preference.
	readCaps := func(cookie *http.Cookie) (features struct {
		ExternalLookups bool `json:"external_lookups"`
		WebPush         bool `json:"web_push"`
		ShareLinks      bool `json:"share_links"`
	}, caps []string) {
		t.Helper()
		r, b := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/capabilities", nil, cookie, nil)
		assertAccountStatus(t, r, b, http.StatusOK, "")
		var payload struct {
			Features struct {
				ExternalLookups bool `json:"external_lookups"`
				WebPush         bool `json:"web_push"`
				ShareLinks      bool `json:"share_links"`
			} `json:"features"`
			Capabilities []string `json:"capabilities"`
		}
		if err := json.Unmarshal(b, &payload); err != nil {
			t.Fatalf("decode /api/v1/me/capabilities: %v (%s)", err, b)
		}
		return payload.Features, payload.Capabilities
	}

	feats, caps := readCaps(f.aliceCookie)
	if !feats.ExternalLookups || !feats.WebPush || !feats.ShareLinks {
		t.Fatalf("initial features = %+v, want all true", feats)
	}
	if !slices.Contains(caps, "external_lookups_preference") {
		t.Fatalf("capabilities = %v, missing external_lookups_preference", caps)
	}

	// Admin disables external_lookups_enabled alone -> features.external_lookups flips false
	// while capabilities stays unchanged (so clients never show "Needs Outpost server X").
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"external_lookups_enabled": false,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	feats, capsAfterDisable := readCaps(f.aliceCookie)
	if feats.ExternalLookups || !feats.WebPush || !feats.ShareLinks {
		t.Fatalf("after external_lookups_enabled=false features = %+v, want (false, true, true)", feats)
	}
	if !slices.Equal(capsAfterDisable, caps) {
		t.Fatalf("capabilities changed after Admin toggle: got %v, want %v", capsAfterDisable, caps)
	}

	// Re-enable external_lookups_enabled -> features.external_lookups flips back to true.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"external_lookups_enabled": true,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	feats, _ = readCaps(f.aliceCookie)
	if !feats.ExternalLookups {
		t.Fatalf("after re-enable features.external_lookups = false, want true")
	}

	// One-click opt-out disables external_lookups, mail_dkim_dns_verification, and web_push
	// while preserving mail_remote_image_proxy and shares_enabled.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"disable_optional_external_calls": true,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var patchPayload struct {
		Settings []settings.GeneralSetting `json:"settings"`
	}
	if err := json.Unmarshal(body, &patchPayload); err != nil {
		t.Fatalf("decode PATCH /api/v1/admin/settings: %v", err)
	}
	for _, key := range []string{
		config.ExternalLookupsEnabledKey,
		config.MailDKIMDNSVerificationKey,
		config.WebPushEnabledKey,
	} {
		row, ok := findGeneralSetting(patchPayload.Settings, key)
		if !ok || row.Value != false {
			t.Fatalf("setting %s after one-click disable = %+v, want false", key, row)
		}
	}
	for _, key := range []string{config.MailRemoteImageProxyKey, "shares.enabled"} {
		row, ok := findGeneralSetting(patchPayload.Settings, key)
		if !ok || row.Value != true {
			t.Fatalf("setting %s after one-click disable = %+v, want true", key, row)
		}
	}
	feats, capsAfterOneClick := readCaps(f.aliceCookie)
	if feats.ExternalLookups || feats.WebPush || !feats.ShareLinks {
		t.Fatalf("after one-click disable features = %+v, want (false, false, true)", feats)
	}
	if !slices.Equal(capsAfterOneClick, caps) {
		t.Fatalf("capabilities changed after one-click disable: got %v, want %v", capsAfterOneClick, caps)
	}

	// Config-locked true maps ErrSettingLocked to HTTP 409 managed_by_config and preserves all settings.
	lockedTrueTI := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
		"OUTPOST_EXTERNAL_LOOKUPS_ENABLED": "true",
	}))
	_, lockedTrueAdmin := setupAdminHTTP(t, lockedTrueTI, "admin@example.test", "admin", isolationPassword)
	stepUpAccount(t, lockedTrueTI, lockedTrueAdmin, isolationPassword)
	resp, body = doJSONReq(t, lockedTrueTI, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"disable_optional_external_calls": true,
	}, lockedTrueAdmin, sameOriginHeaders(lockedTrueTI))
	assertAccountStatus(t, resp, body, http.StatusConflict, "managed_by_config")

	getResp, getBody := doJSONReq(t, lockedTrueTI, http.MethodGet, "/api/v1/admin/settings", nil, lockedTrueAdmin, nil)
	assertAccountStatus(t, getResp, getBody, http.StatusOK, "")
	if err := json.Unmarshal(getBody, &patchPayload); err != nil {
		t.Fatalf("decode locked-true GET /api/v1/admin/settings: %v", err)
	}
	for _, key := range []string{
		config.ExternalLookupsEnabledKey,
		config.MailDKIMDNSVerificationKey,
		config.WebPushEnabledKey,
	} {
		row, ok := findGeneralSetting(patchPayload.Settings, key)
		if !ok || row.Value != true {
			t.Fatalf("setting %s after 409 managed_by_config = %+v, want preserved true", key, row)
		}
	}
}

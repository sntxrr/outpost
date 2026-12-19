package app_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestPreferencesPreconditionsAndDeltaSync(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	_, cookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", "a long test password")
	const path = "/api/v1/me/preferences"
	res, body := doJSONReq(t, ti, http.MethodGet, path, nil, cookie, nil)
	etag := res.Header.Get("ETag")
	if res.StatusCode != http.StatusOK || etag == "" {
		t.Fatalf("GET preferences = %d, ETag %q, body %s", res.StatusCode, etag, body)
	}
	headers := sameOriginHeaders(ti)
	shortcuts := map[string]any{"shortcuts": map[string]string{"go.drive": "G D"}}
	res, body = doJSONReq(t, ti, http.MethodPut, path+"/shortcuts", shortcuts, cookie, headers)
	if res.StatusCode != http.StatusPreconditionRequired {
		t.Fatalf("missing If-Match = %d, body %s", res.StatusCode, body)
	}
	headers["If-Match"] = etag
	res, body = doJSONReq(t, ti, http.MethodPut, path+"/shortcuts", shortcuts, cookie, headers)
	updated := res.Header.Get("ETag")
	if res.StatusCode != http.StatusOK || updated == "" || updated == etag {
		t.Fatalf("PUT shortcuts = %d, ETag %q, body %s", res.StatusCode, updated, body)
	}
	res, body = doJSONReq(t, ti, http.MethodPut, path+"/shortcuts", shortcuts, cookie, headers)
	var problem struct {
		Code string `json:"code"`
		ETag string `json:"current_etag"`
	}
	if res.StatusCode != http.StatusPreconditionFailed || json.Unmarshal(body, &problem) != nil || problem.Code != "version_conflict" || problem.ETag != updated {
		t.Fatalf("stale If-Match = %d, body %s", res.StatusCode, body)
	}
	res, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/sync/changes?pillars=settings", nil, cookie, nil)
	var delta struct {
		Items []struct {
			ETag string `json:"etag"`
		} `json:"items"`
	}
	if res.StatusCode != http.StatusOK || json.Unmarshal(body, &delta) != nil || len(delta.Items) != 1 || delta.Items[0].ETag != updated {
		t.Fatalf("preferences delta = %d, body %s", res.StatusCode, body)
	}
	delete(headers, "If-Match")
	res, body = doJSONReq(t, ti, http.MethodPatch, path, map[string]string{"mode": "dark", "theme": "nordic", "surface": "flat"}, cookie, headers)
	assertAccountStatus(t, res, body, http.StatusOK, "")
	var preferences settings.Preferences
	if err := json.Unmarshal(body, &preferences); err != nil || preferences.Mode != "dark" || preferences.Theme != "nordic" || preferences.Surface != "flat" || preferences.Shortcuts["go.drive"] != "G D" {
		t.Fatalf("PATCH did not preserve shortcuts, body %s", body)
	}
	res, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/me/capabilities", nil, cookie, nil)
	assertAccountStatus(t, res, body, http.StatusOK, "")
	if !bytes.Contains(body, []byte(`"app_passwords":true`)) || !bytes.Contains(body, []byte(`"max_simple_upload_bytes":26214400`)) {
		t.Fatalf("missing limits and capabilities, body %s", body)
	}

}

func TestAppPasswordRetryAndDAVBoundary(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	const password = "a long test password"
	_, cookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", password)
	const path = "/api/v1/me/app-passwords"
	headers := sameOriginHeaders(ti)
	headers["Idempotency-Key"] = "607efcac-043b-4d27-afae-f3d14ed53fd2"
	payload := map[string]string{"label": "Calendar", "access": "read_only"}
	ti.Clock.Advance(16 * time.Minute)
	res, body := doJSONReq(t, ti, http.MethodPost, path, payload, cookie, headers)
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("create without recent step-up = %d, body %s", res.StatusCode, body)
	}
	res, body = doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/step-up", map[string]string{"password": password}, cookie, headers)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("step-up = %d, body %s", res.StatusCode, body)
	}
	res, first := doJSONReq(t, ti, http.MethodPost, path, payload, cookie, headers)
	if res.StatusCode != http.StatusCreated {
		t.Fatalf("create App Password = %d, body %s", res.StatusCode, first)
	}
	res, replay := doJSONReq(t, ti, http.MethodPost, path, payload, cookie, headers)
	if res.StatusCode != http.StatusCreated || !bytes.Equal(first, replay) {
		t.Fatalf("retry status %d, equal response %t", res.StatusCode, bytes.Equal(first, replay))
	}
	res, body = doJSONReq(t, ti, http.MethodPost, path, map[string]string{"label": "Other"}, cookie, headers)
	if res.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("changed request = %d, body %s", res.StatusCode, body)
	}

	var created struct {
		ID       string `json:"id"`
		Password string `json:"password"`
	}
	if err := json.Unmarshal(first, &created); err != nil || !strings.HasPrefix(created.ID, "apw_") || !strings.HasPrefix(created.Password, "op_dav_") {
		t.Fatal("creation did not return a DAV credential")
	}
	cred, err := ti.Instance.Auth().VerifyDAVPassword(t.Context(), "admin", created.Password)
	if err != nil || cred.AppPasswordID != created.ID || cred.CanWrite {
		t.Fatalf("read-only DAV credential = %+v, %v", cred, err)
	}
	for _, pair := range [][2]string{{"admin", password}, {"unknown", created.Password}, {"admin", created.Password[:len(created.Password)-2] + "!!"}} {
		if _, err := ti.Instance.Auth().VerifyDAVPassword(t.Context(), pair[0], pair[1]); err == nil {
			t.Fatal("DAV accepted invalid credentials")
		}
	}
	req, _ := http.NewRequest(http.MethodGet, ti.URL+"/api/v1/me", nil)
	req.SetBasicAuth("admin", created.Password)
	res, err = ti.Client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("web API accepted DAV credential, status %d", res.StatusCode)
	}
	res, body = doJSONReq(t, ti, http.MethodGet, path, nil, cookie, nil)
	var listed struct {
		Items []struct {
			LastUsedAt *time.Time `json:"last_used_at"`
		} `json:"items"`
	}
	if res.StatusCode != http.StatusOK || json.Unmarshal(body, &listed) != nil || len(listed.Items) != 1 || listed.Items[0].LastUsedAt == nil || bytes.Contains(body, []byte(created.Password)) {
		t.Fatalf("unexpected App Password listing (status %d)", res.StatusCode)
	}
	res, body = doJSONReq(t, ti, http.MethodDelete, path+"/"+created.ID, nil, cookie, headers)
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("revoke = %d, body %s", res.StatusCode, body)
	}
	if _, err := ti.Instance.Auth().VerifyDAVPassword(t.Context(), "admin", created.Password); err == nil {
		t.Fatal("revoked DAV credential still works")
	}

	// Returning a committed response does not repeat the step-up-gated creation.
	ti.Clock.Advance(24*time.Hour - time.Second)
	res, replay = doJSONReq(t, ti, http.MethodPost, path, payload, cookie, headers)
	if res.StatusCode != http.StatusCreated || !bytes.Equal(first, replay) {
		t.Fatalf("retry just before expiry, status %d", res.StatusCode)
	}
	ti.Clock.Advance(time.Second)
	res, body = doJSONReq(t, ti, http.MethodPost, path, payload, cookie, headers)
	assertAccountStatus(t, res, body, http.StatusForbidden, "step_up_required")
	stepUpAccount(t, ti, cookie, password)
	res, body = doJSONReq(t, ti, http.MethodPost, path, payload, cookie, headers)
	if res.StatusCode != http.StatusCreated || bytes.Equal(first, body) {
		t.Fatalf("key was not reusable after 24 hours, status %d", res.StatusCode)
	}

}

func TestConcurrentAppPasswordRetriesCommitOneCredential(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	_, cookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", "a long test password")
	const endpoint = "/api/v1/me/app-passwords"
	headers := sameOriginHeaders(ti)
	headers["Idempotency-Key"] = "26538eb5-f9d9-4719-b37e-58eafdc99090"
	type result struct {
		status int
		body   []byte
	}
	const concurrent = 6
	results := make(chan result, concurrent)
	var requests sync.WaitGroup
	for range concurrent {
		requests.Go(func() {
			resp, body := doJSONReq(t, ti, http.MethodPost, endpoint, map[string]string{"label": "Shared retry"}, cookie, headers)
			results <- result{status: resp.StatusCode, body: body}
		})
	}
	requests.Wait()
	close(results)
	var original []byte
	for response := range results {
		if response.status != http.StatusCreated {
			t.Fatalf("concurrent POST returned %d", response.status)
		}
		if original == nil {
			original = response.body
		}
		if !bytes.Equal(original, response.body) {
			t.Fatal("concurrent retry returned another credential")
		}
	}
	resp, body := doJSONReq(t, ti, http.MethodGet, endpoint, nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var list struct {
		Items []auth.AppPassword `json:"items"`
	}
	if json.Unmarshal(body, &list) != nil || len(list.Items) != 1 {
		t.Fatal("concurrent retries did not produce exactly one App Password")
	}
}

func TestAdminInvitesRegistrationAndResetLinks(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{"OUTPOST_PUBLIC_URL": "http://outpost.example.test:8123"}))
	const adminPassword = "long first admin password"
	_, admin := setupAdminHTTP(t, ti, "admin@example.test", "admin", adminPassword)
	const registration = "/api/v1/auth/register"
	const invites = "/api/v1/admin/invites"
	headers := sameOriginHeaders(ti)

	payload := map[string]string{"email": "self@example.test", "username": "self", "password": "another long password"}
	res, body := doJSONReq(t, ti, http.MethodPost, registration, payload, nil, nil)
	assertAccountStatus(t, res, body, http.StatusForbidden, "registration_closed")

	headers["Idempotency-Key"] = "3679f08f-0f82-4d52-9e5b-573cc10781c1"
	res, first := doJSONReq(t, ti, http.MethodPost, invites, map[string]string{"email": "invitee@example.test"}, admin, headers)
	assertAccountStatus(t, res, first, http.StatusCreated, "")
	if !bytes.Contains(first, []byte(`"email_delivery":{"status":"not_configured"}`)) {
		t.Fatalf("expected email_delivery not_configured when SMTP is off, body %s", first)
	}
	res, retry := doJSONReq(t, ti, http.MethodPost, invites, map[string]string{"email": "invitee@example.test"}, admin, headers)
	if res.StatusCode != http.StatusCreated || !bytes.Equal(first, retry) {
		t.Fatalf("invite retry failed, status %d", res.StatusCode)
	}
	res, body = doJSONReq(t, ti, http.MethodPost, invites, map[string]string{"email": "other@example.test"}, admin, headers)
	assertAccountStatus(t, res, body, http.StatusUnprocessableEntity, "idempotency_key_reused")
	token := linkToken(t, first, "http://outpost.example.test:8123/invite")
	invited := map[string]string{"invite_token": token, "username": "invitee", "password": "temporary invite password"}
	res, body = doJSONReq(t, ti, http.MethodPost, registration, invited, nil, nil)
	assertAccountStatus(t, res, body, http.StatusCreated, "")
	var target auth.User
	if err := json.Unmarshal(body, &target); err != nil || target.Email != "invitee@example.test" {
		t.Fatalf("registered user = %+v, err %v", target, err)
	}
	res, body = doJSONReq(t, ti, http.MethodPost, registration, invited, nil, nil)
	assertAccountStatus(t, res, body, http.StatusUnprocessableEntity, "invalid_account_link")

	headers["Idempotency-Key"] = "a80fdf11-eed7-454f-9c1d-f32cd0ad638b"
	res, body = doJSONReq(t, ti, http.MethodPost, invites, map[string]string{"email": "expired@example.test"}, admin, headers)
	assertAccountStatus(t, res, body, http.StatusCreated, "")
	expired := linkToken(t, body, "http://outpost.example.test:8123/invite")
	checkAccountPages(t, ti, admin, invites, 2)

	ti.Clock.Advance(72 * time.Hour)
	res, body = doJSONReq(t, ti, http.MethodPost, registration, map[string]string{"invite_token": expired, "password": "a long expired password"}, nil, nil)
	assertAccountStatus(t, res, body, http.StatusUnprocessableEntity, "invalid_account_link")
	const settings = "/api/v1/admin/settings"
	res, body = doJSONReq(t, ti, http.MethodPatch, settings, map[string]string{"registration_mode": "open"}, admin, headers)
	assertAccountStatus(t, res, body, http.StatusForbidden, "step_up_required")
	stepUpAccount(t, ti, admin, adminPassword)
	res, body = doJSONReq(t, ti, http.MethodPatch, settings, map[string]string{"registration_mode": "open"}, admin, headers)
	assertAccountStatus(t, res, body, http.StatusOK, "")
	res, body = doJSONReq(t, ti, http.MethodPost, registration, payload, nil, nil)
	assertAccountStatus(t, res, body, http.StatusCreated, "")

	reset := "/api/v1/admin/users/" + target.ID + "/reset-links"
	res, body = doJSONReq(t, ti, http.MethodPost, reset, map[string]string{"kind": "password"}, admin, headers)
	assertAccountStatus(t, res, body, http.StatusCreated, "")
	if !bytes.Contains(body, []byte(`"email_delivery":{"status":"not_configured"}`)) {
		t.Fatalf("expected reset email_delivery not_configured when SMTP is off, body %s", body)
	}
	expired = linkToken(t, body, "http://outpost.example.test:8123/reset/password")
	ti.Clock.Advance(time.Hour)
	const redeem = "/api/v1/auth/reset/password"
	res, body = doJSONReq(t, ti, http.MethodPost, redeem, map[string]string{"token": expired, "password": "replacement password"}, nil, nil)
	assertAccountStatus(t, res, body, http.StatusUnprocessableEntity, "invalid_account_link")
	res, body = doJSONReq(t, ti, http.MethodPost, reset, map[string]string{"kind": "password"}, admin, headers)
	assertAccountStatus(t, res, body, http.StatusForbidden, "step_up_required")
	stepUpAccount(t, ti, admin, adminPassword)
	res, body = doJSONReq(t, ti, http.MethodPost, reset, map[string]string{"kind": "password"}, admin, headers)
	assertAccountStatus(t, res, body, http.StatusCreated, "")
	token = linkToken(t, body, "http://outpost.example.test:8123/reset/password")
	resetPayload := map[string]string{"token": token, "password": "replacement password"}
	res, body = doJSONReq(t, ti, http.MethodPost, redeem, resetPayload, nil, nil)
	assertAccountStatus(t, res, body, http.StatusNoContent, "")
	res, body = doJSONReq(t, ti, http.MethodPost, redeem, resetPayload, nil, nil)
	assertAccountStatus(t, res, body, http.StatusUnprocessableEntity, "invalid_account_link")
	cookie := loginAccount(t, ti, "invitee", "replacement password")
	res, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/admin/users", nil, cookie, nil)
	assertAccountStatus(t, res, body, http.StatusForbidden, "admin_required")

	res, body = doJSONReq(t, ti, http.MethodPost, "/api/v1/me/security/totp/enroll", nil, cookie, headers)
	assertAccountStatus(t, res, body, http.StatusOK, "")
	var enrollment struct {
		Secret string `json:"secret"`
	}
	if err := json.Unmarshal(body, &enrollment); err != nil {
		t.Fatal(err)
	}
	totpCode, err := auth.ComputeTOTPCode(enrollment.Secret, ti.Clock.Now())
	if err != nil {
		t.Fatal(err)
	}
	res, body = doJSONReq(t, ti, http.MethodPost, "/api/v1/me/security/totp/confirm", map[string]string{"code": totpCode}, cookie, headers)
	assertAccountStatus(t, res, body, http.StatusOK, "")
	res, body = doJSONReq(t, ti, http.MethodPost, reset, map[string]string{"kind": "totp"}, admin, headers)
	assertAccountStatus(t, res, body, http.StatusCreated, "")
	token = linkToken(t, body, "http://outpost.example.test:8123/reset/totp")
	res, body = doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/reset/totp", map[string]string{"token": token}, nil, nil)
	assertAccountStatus(t, res, body, http.StatusNoContent, "")
	res, body = doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/reset/totp", map[string]string{"token": token}, nil, nil)
	assertAccountStatus(t, res, body, http.StatusUnprocessableEntity, "invalid_account_link")
	res, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, cookie, nil)
	assertAccountStatus(t, res, body, http.StatusUnauthorized, "")
	loginAccount(t, ti, "invitee", "replacement password")

}

func TestAdminSuspensionDeletionAndLastAdmin(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	original, admin := setupAdminHTTP(t, ti, "admin@example.test", "admin", "long admin password")
	const users = "/api/v1/admin/users"
	headers := sameOriginHeaders(ti)
	res, body := doJSONReq(t, ti, http.MethodPatch, users+"/"+original.ID, map[string]bool{"is_admin": false}, admin, headers)
	assertAccountStatus(t, res, body, http.StatusConflict, "cannot_remove_last_admin")
	res, body = doJSONReq(t, ti, http.MethodPatch, users+"/"+original.ID, map[string]string{"status": "suspended"}, admin, headers)
	assertAccountStatus(t, res, body, http.StatusConflict, "cannot_remove_last_admin")
	res, body = doJSONReq(t, ti, http.MethodDelete, users+"/"+original.ID, nil, admin, headers)
	assertAccountStatus(t, res, body, http.StatusConflict, "cannot_remove_last_admin")

	const memberPassword = "long member password"
	res, body = doJSONReq(t, ti, http.MethodPost, users, map[string]string{
		"email": "member@example.test", "username": "member", "password": memberPassword,
	}, admin, headers)
	assertAccountStatus(t, res, body, http.StatusCreated, "")
	var member auth.User
	if err := json.Unmarshal(body, &member); err != nil || member.IsAdmin || member.ID == "" {
		t.Fatalf("unexpected created member, status %d", res.StatusCode)
	}
	checkAccountPages(t, ti, admin, users, 2)
	memberCookie := loginAccount(t, ti, "member", memberPassword)
	stepUpAccount(t, ti, memberCookie, memberPassword)

	const appPasswords = "/api/v1/me/app-passwords"
	headers["Idempotency-Key"] = "9da63a5d-c943-470f-b28e-6244e40af72a"
	res, body = doJSONReq(t, ti, http.MethodPost, appPasswords, map[string]string{"label": "Member DAV"}, memberCookie, headers)
	assertAccountStatus(t, res, body, http.StatusCreated, "")
	var dav auth.CreatedAppPassword
	if err := json.Unmarshal(body, &dav); err != nil || dav.ID == "" {
		t.Fatal("missing member DAV credentials")
	}
	res, body = doJSONReq(t, ti, http.MethodPatch, appPasswords+"/"+dav.ID, map[string]string{"label": "Tampered"}, admin, headers)
	assertAccountStatus(t, res, body, http.StatusNotFound, "")
	res, body = doJSONReq(t, ti, http.MethodDelete, appPasswords+"/"+dav.ID, nil, admin, headers)
	assertAccountStatus(t, res, body, http.StatusNotFound, "")
	res, body = doJSONReq(t, ti, http.MethodPost, appPasswords, map[string]string{"label": "Admin DAV"}, admin, headers)
	assertAccountStatus(t, res, body, http.StatusCreated, "")

	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	streamReq, err := http.NewRequestWithContext(ctx, http.MethodGet, ti.URL+"/api/v1/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	streamReq.AddCookie(memberCookie)
	stream, err := ti.Client.Do(streamReq)
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Body.Close()
	if stream.StatusCode != http.StatusOK {
		t.Fatalf("could not open member SSE, status %d", stream.StatusCode)
	}

	res, body = doJSONReq(t, ti, http.MethodPatch, users+"/"+member.ID, map[string]string{"status": "suspended"}, admin, headers)
	assertAccountStatus(t, res, body, http.StatusOK, "")
	if _, err := io.ReadAll(stream.Body); err != nil {
		t.Fatalf("SSE was not closed on suspension: %v", err)
	}
	res, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, memberCookie, nil)
	assertAccountStatus(t, res, body, http.StatusUnauthorized, "")
	res, body = doJSONReq(t, ti, http.MethodPatch, users+"/"+member.ID, map[string]any{"status": "active", "is_admin": true}, admin, headers)
	assertAccountStatus(t, res, body, http.StatusOK, "")
	res, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, memberCookie, nil)
	assertAccountStatus(t, res, body, http.StatusUnauthorized, "")
	if _, err := ti.Instance.Auth().VerifyDAVPassword(t.Context(), "member", dav.Password); err == nil {
		t.Fatal("former App Password worked after unsuspension")
	}

	encrypted, err := ti.Instance.Crypto().EncryptForUser(t.Context(), original.ID, "fixture", "test", []byte("test value"))
	if err != nil {
		t.Fatal(err)
	}
	memberCookie = loginAccount(t, ti, "member", memberPassword)
	stepUpAccount(t, ti, memberCookie, memberPassword)
	res, body = doJSONReq(t, ti, http.MethodDelete, users+"/"+original.ID, nil, memberCookie, headers)
	assertAccountStatus(t, res, body, http.StatusNoContent, "")
	if _, err := ti.Instance.Crypto().DecryptForUser(t.Context(), original.ID, "fixture", "test", encrypted); !errors.Is(err, crypto.ErrDEKNotFound) {
		t.Fatalf("deleted User's DEK still accessible: %v", err)
	}
	res, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, admin, nil)
	assertAccountStatus(t, res, body, http.StatusUnauthorized, "")
	res, body = doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/setup", map[string]string{"email": "new@example.test", "username": "new", "password": "long new password"}, nil, nil)
	assertAccountStatus(t, res, body, http.StatusConflict, "already_initialized")
}

func TestAdminSettingsLocksAndBackupNotice(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{"OUTPOST_INSTANCE_NAME": "Configured Name"}))
	_, admin := setupAdminHTTP(t, ti, "admin@example.test", "admin", "long admin password")
	const settingsPath = "/api/v1/admin/settings"
	res, body := doJSONReq(t, ti, http.MethodGet, settingsPath, nil, admin, nil)
	assertAccountStatus(t, res, body, http.StatusOK, "")
	var list struct {
		Settings []settings.GeneralSetting `json:"settings"`
	}
	if err := json.Unmarshal(body, &list); err != nil {
		t.Fatal(err)
	}
	var seen bool
	for _, s := range list.Settings {
		if s.Key == "instance.name" {
			seen = s.Locked && s.ManagedByConfig && s.Source == "env" && s.Value == "Configured Name"
		}
	}
	if !seen {
		t.Fatalf("missing env lock metadata, body %s", body)
	}
	headers := sameOriginHeaders(ti)
	res, body = doJSONReq(t, ti, http.MethodPatch, settingsPath, map[string]string{"instance_name": "Ignored", "registration_mode": "open"}, admin, headers)
	assertAccountStatus(t, res, body, http.StatusConflict, "managed_by_config")
	res, body = doJSONReq(t, ti, http.MethodPatch, settingsPath, map[string]int{"session_idle_days": 60, "session_max_days": 30}, admin, headers)
	assertAccountStatus(t, res, body, http.StatusUnprocessableEntity, "")
	const notice = "/api/v1/admin/master-key/backup-notice"
	res, body = doJSONReq(t, ti, http.MethodGet, notice, nil, admin, nil)
	assertAccountStatus(t, res, body, http.StatusOK, "")
	if !bytes.Contains(body, []byte(`"show_warning":true`)) {
		t.Fatalf("missing backup warning, body %s", body)
	}
	res, body = doJSONReq(t, ti, http.MethodPost, notice+"/confirm", nil, admin, headers)
	assertAccountStatus(t, res, body, http.StatusOK, "")
	res, body = doJSONReq(t, ti, http.MethodGet, notice, nil, admin, nil)
	assertAccountStatus(t, res, body, http.StatusOK, "")
	if !bytes.Contains(body, []byte(`"confirmed":true`)) || !bytes.Contains(body, []byte(`"show_warning":false`)) {
		t.Fatalf("backup warning was not dismissed, body %s", body)
	}
}

func assertAccountStatus(t *testing.T, resp *http.Response, body []byte, status int, code string) {
	t.Helper()
	apiclient.AssertStatus(t, resp, body, status, code)
}

func linkToken(t *testing.T, body []byte, canonical string) string {
	t.Helper()
	var response struct {
		URL string `json:"url"`
	}
	if err := json.Unmarshal(body, &response); err != nil {
		t.Fatal(err)
	}
	token, ok := strings.CutPrefix(response.URL, canonical+"#token=")
	if !ok || token == "" {
		t.Fatalf("expected a link at %s with the token in its fragment", canonical)
	}
	return token
}

func loginAccount(t *testing.T, ti *testutil.TestInstance, username, password string) *http.Cookie {
	t.Helper()
	return apiclient.Login(t, ti, username, password)
}

func stepUpAccount(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, password string) {
	t.Helper()
	apiclient.StepUp(t, ti, cookie, password)
}

func checkAccountPages(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, endpoint string, want int) {
	t.Helper()
	seen := map[string]bool{}
	cursor := ""
	for range want {
		res, body := doJSONReq(t, ti, http.MethodGet, endpoint+"?limit=1&cursor="+url.QueryEscape(cursor), nil, cookie, nil)
		assertAccountStatus(t, res, body, http.StatusOK, "")
		var page struct {
			Items []struct {
				ID string `json:"id"`
			} `json:"items"`
			Cursor string `json:"next_cursor"`
		}
		if err := json.Unmarshal(body, &page); err != nil || len(page.Items) != 1 || seen[page.Items[0].ID] {
			t.Fatalf("invalid page, body %s", body)
		}
		seen[page.Items[0].ID] = true
		cursor = page.Cursor
	}
	if cursor != "" || len(seen) != want {
		t.Fatalf("expected %d distinct results, seen %d, final cursor %q", want, len(seen), cursor)
	}
}

func TestMasterKeyBackupDownload(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t, testutil.WithPlainHTTP(), testutil.WithEnv(map[string]string{"OUTPOST_TRUSTED_PROXIES": "127.0.0.1/32"}))
	const password = "long admin password"
	owner, admin := setupAdminHTTP(t, ti, "admin@example.test", "admin", password)
	other := loginAccount(t, ti, "admin", password)
	const backup = "/api/v1/admin/master-key/backup-notice"
	const download = backup + "/download"
	headers := sameOriginHeaders(ti)
	headers["X-Forwarded-Proto"] = "https"
	headers["Origin"] = strings.Replace(headers["Origin"], "http://", "https://", 1)
	res, body := doJSONReq(t, ti, http.MethodGet, download, nil, nil, headers)
	assertAccountStatus(t, res, body, http.StatusUnauthorized, "")
	res, body = doJSONReq(t, ti, http.MethodGet, download, nil, admin, headers)
	assertAccountStatus(t, res, body, http.StatusForbidden, "step_up_required")
	stepUpAccount(t, ti, admin, password)
	res, body = doJSONReq(t, ti, http.MethodGet, download, nil, admin, headers)
	assertAccountStatus(t, res, body, http.StatusForbidden, "step_up_required")
	res, body = doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/step-up", map[string]any{"password": password, "master_key_download": true}, admin, headers)
	assertAccountStatus(t, res, body, http.StatusOK, "")
	for range 2 {
		res, body = doJSONReq(t, ti, http.MethodGet, download, nil, admin, headers)
		if res.StatusCode != http.StatusOK || res.Header.Get("Cache-Control") != "no-store" || res.Header.Get("Content-Type") != "application/octet-stream" || res.Header.Get("Content-Disposition") != `attachment; filename="master.key"` {
			t.Fatalf("invalid download response: status %d", res.StatusCode)
		}
		if _, err := crypto.ParseKeyRing(string(body)); err != nil {
			t.Fatal("download cannot be restored as a key file")
		}
	}
	res, body = doJSONReq(t, ti, http.MethodGet, download, nil, other, headers)
	assertAccountStatus(t, res, body, http.StatusForbidden, "step_up_required")
	res, body = doJSONReq(t, ti, http.MethodGet, download, nil, admin, nil)
	assertAccountStatus(t, res, body, http.StatusForbidden, "https_required")
	res, body = doJSONReq(t, ti, http.MethodPost, backup+"/confirm", nil, admin, headers)
	assertAccountStatus(t, res, body, http.StatusOK, "")
	res, body = doJSONReq(t, ti, http.MethodGet, download, nil, admin, headers)
	assertAccountStatus(t, res, body, http.StatusNotFound, "")

	var total, matching int
	err := ti.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*),
   COUNT(CASE WHEN actor_id = ? AND target_type = 'instance' AND target_id IS NULL AND metadata_json = '{}' THEN 1 END)
   FROM audit_logs WHERE action = 'admin.master_key_exported'`, owner.ID).Scan(&total, &matching)
	if err != nil || total != 2 || matching != total {
		t.Fatalf("expected two Master Key export audit entries with empty metadata, got %d entries and %d matching: %v", total, matching, err)
	}
}

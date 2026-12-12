package apiclient_test

import (
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestSetupAdminCreateUserLoginStepUpAndRawBody(t *testing.T) {
	t.Parallel()

	const password = "correct horse battery staple"
	ti := testutil.NewTestInstance(t)

	admin, adminCookie := apiclient.SetupAdmin(t, ti, "admin@example.test", "admin", password)
	if admin.Username != "admin" || !admin.IsAdmin {
		t.Fatalf("SetupAdmin returned %+v, want admin user", admin)
	}
	if adminCookie == nil || adminCookie.Name != auth.SessionCookieName {
		t.Fatalf("SetupAdmin cookie = %v, want %s", adminCookie, auth.SessionCookieName)
	}

	headers := apiclient.SameOriginHeaders(ti)
	if headers["Origin"] != ti.URL || headers["Sec-Fetch-Site"] != "same-origin" {
		t.Fatalf("SameOriginHeaders(http) = %v, want Origin=%s", headers, ti.URL)
	}

	alice := apiclient.CreateUser(t, ti, adminCookie, "alice@example.test", "alice", password)
	if alice.Username != "alice" || alice.WorkspaceID == "" {
		t.Fatalf("CreateUser returned %+v", alice)
	}

	aliceCookie := apiclient.Login(t, ti, "alice", password)
	apiclient.StepUp(t, ti, aliceCookie, password)

	// Verify JSON GET + Decode on authenticated endpoint.
	resp, body := apiclient.DoJSON(t, ti, http.MethodGet, "/api/v1/me", nil, aliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	me := apiclient.Decode[httpapi.UserProfileResponse](t, body)
	if me.ID != alice.ID {
		t.Fatalf("me.ID = %q, want %q", me.ID, alice.ID)
	}

	// Verify RawBody upload over DoJSON (with Idempotency-Key + SameOriginHeaders).
	uploadHeaders := apiclient.SameOriginHeaders(ti)
	uploadHeaders["Idempotency-Key"] = "11111111-1111-4111-8111-111111111111"
	resp, body = apiclient.DoJSON(t, ti, http.MethodPost, "/api/v1/drive/items/upload?name=hello.txt",
		apiclient.RawBody{ContentType: "application/octet-stream", Bytes: []byte("hello apiclient")},
		aliceCookie, uploadHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")

	// Verify AssertStatus checks RFC 9457 error code on error responses.
	resp, body = apiclient.DoJSON(t, ti, http.MethodPost, "/api/v1/auth/login", map[string]string{
		"identifier": "alice",
		"password":   "wrong-password-1234",
	}, nil, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusUnauthorized, "invalid_credentials")
	if got := apiclient.FindCookie(resp, auth.SessionCookieName); got != nil {
		t.Fatalf("expected no session cookie on failed login, got %v", got)
	}
}

func TestSameOriginHeadersUsesHTTPSPublicURL(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
		"OUTPOST_PUBLIC_URL": "https://outpost.example.test/app",
	}))

	headers := apiclient.SameOriginHeaders(ti)
	if got, want := headers["Origin"], "https://outpost.example.test"; got != want {
		t.Fatalf("Origin = %q, want %q", got, want)
	}
	if got := headers["Sec-Fetch-Site"]; got != "same-origin" {
		t.Fatalf("Sec-Fetch-Site = %q, want same-origin", got)
	}
	if got := apiclient.SessionCookieName(ti); got != auth.HostSessionCookieName {
		t.Fatalf("SessionCookieName(https) = %q, want %q", got, auth.HostSessionCookieName)
	}

	const password = "correct horse battery staple"
	_, adminCookie := apiclient.SetupAdmin(t, ti, "httpsadmin@example.test", "httpsadmin", password)
	if adminCookie.Name != auth.HostSessionCookieName || !adminCookie.Secure || !adminCookie.HttpOnly ||
		adminCookie.SameSite != http.SameSiteLaxMode || adminCookie.Path != "/" || adminCookie.Domain != "" {
		t.Fatalf("HTTPS SetupAdmin cookie = %+v", adminCookie)
	}
	loginCookie := apiclient.Login(t, ti, "httpsadmin", password)
	if loginCookie.Name != auth.HostSessionCookieName || !loginCookie.Secure {
		t.Fatalf("HTTPS Login cookie = %+v", loginCookie)
	}
}

package apiclient_test

import (
	"net/http"
	"strings"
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

	if !strings.HasPrefix(ti.URL, "https://") {
		t.Fatalf("default TestInstance URL = %q, want https://", ti.URL)
	}
	if got := ti.Instance.Config().PublicURL; got != ti.URL {
		t.Fatalf("default OUTPOST_PUBLIC_URL = %q, want bound %q", got, ti.URL)
	}
	if ti.Server.Certificate() == nil {
		t.Fatal("default TestInstance missing TLS certificate")
	}

	admin, adminCookie := apiclient.SetupAdmin(t, ti, "admin@example.test", "admin", password)
	if admin.Username != "admin" || !admin.IsAdmin {
		t.Fatalf("SetupAdmin returned %+v, want admin user", admin)
	}
	if adminCookie == nil || adminCookie.Name != auth.HostSessionCookieName || !adminCookie.Secure {
		t.Fatalf("SetupAdmin cookie = %+v, want secure %s", adminCookie, auth.HostSessionCookieName)
	}

	headers := apiclient.SameOriginHeaders(ti)
	if headers["Origin"] != ti.URL || headers["Sec-Fetch-Site"] != "same-origin" {
		t.Fatalf("SameOriginHeaders(tls) = %v, want Origin=%s", headers, ti.URL)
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
	if got := apiclient.FindCookie(resp, apiclient.SessionCookieName(ti)); got != nil {
		t.Fatalf("expected no session cookie on failed login, got %v", got)
	}
	if got := apiclient.FindCookie(resp, auth.SessionCookieName); got != nil {
		t.Fatalf("expected no legacy session cookie on failed login, got %v", got)
	}
}

func TestPlainHTTPTransportOptionIndependentOfPublicURL(t *testing.T) {
	t.Parallel()

	t.Run("plain HTTP defaults public URL to bound http server URL", func(t *testing.T) {
		t.Parallel()
		ti := testutil.NewTestInstance(t, testutil.WithPlainHTTP())
		if !strings.HasPrefix(ti.URL, "http://") {
			t.Fatalf("WithPlainHTTP URL = %q, want http://", ti.URL)
		}
		if got := ti.Instance.Config().PublicURL; got != ti.URL {
			t.Fatalf("WithPlainHTTP OUTPOST_PUBLIC_URL = %q, want %q", got, ti.URL)
		}
		if ti.Server.Certificate() != nil {
			t.Fatal("WithPlainHTTP unexpectedly started TLS")
		}
		_, adminCookie := apiclient.SetupAdmin(t, ti, "plain@example.test", "plainadmin", "correct horse battery staple")
		if adminCookie.Name != auth.SessionCookieName || adminCookie.Secure {
			t.Fatalf("plain HTTP SetupAdmin cookie = %+v, want non-Secure %s", adminCookie, auth.SessionCookieName)
		}
	})

	t.Run("plain HTTP keeps explicit https public URL override", func(t *testing.T) {
		t.Parallel()
		ti := testutil.NewTestInstance(t,
			testutil.WithPlainHTTP(),
			testutil.WithEnv(map[string]string{"OUTPOST_PUBLIC_URL": "https://outpost.example.test"}),
		)
		if !strings.HasPrefix(ti.URL, "http://") {
			t.Fatalf("WithPlainHTTP+https public URL served over %q, want http://", ti.URL)
		}
		if got := ti.Instance.Config().PublicURL; got != "https://outpost.example.test" {
			t.Fatalf("OUTPOST_PUBLIC_URL = %q, want https://outpost.example.test", got)
		}
		if ti.Server.Certificate() != nil {
			t.Fatal("WithPlainHTTP unexpectedly started TLS")
		}
	})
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

// Package apiclient provides reusable HTTP test client, same-origin header,
// Admin setup, and session login helpers for tests running against a
// testutil.TestInstance.
package apiclient

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// RawBody sends raw request bytes with an explicit Content-Type header instead
// of JSON-marshaling the payload passed to DoJSON.
type RawBody struct {
	ContentType string
	Bytes       []byte
}

// DoJSON sends an HTTP request to ti.URL+path using ti.Client.
// When payload is non-nil, a RawBody (or *RawBody) is sent verbatim with its
// ContentType; any other value is JSON-marshaled with Content-Type
// application/json.
func DoJSON(
	t testing.TB,
	ti *testutil.TestInstance,
	method, path string,
	payload any,
	cookie *http.Cookie,
	headers map[string]string,
) (*http.Response, []byte) {
	t.Helper()

	var bodyReader io.Reader
	contentType := "application/json"
	hasBody := false
	if payload != nil {
		switch raw := payload.(type) {
		case RawBody:
			bodyReader, contentType, hasBody = bytes.NewReader(raw.Bytes), raw.ContentType, true
		case *RawBody:
			if raw != nil {
				bodyReader, contentType, hasBody = bytes.NewReader(raw.Bytes), raw.ContentType, true
			}
		default:
			b, err := json.Marshal(payload)
			if err != nil {
				t.Fatalf("marshal payload for %s %s: %v", method, path, err)
			}
			bodyReader, hasBody = bytes.NewReader(b), true
		}
	}

	req, err := http.NewRequest(method, ti.URL+path, bodyReader)
	if err != nil {
		t.Fatalf("NewRequest %s %s: %v", method, path, err)
	}
	if hasBody {
		req.Header.Set("Content-Type", contentType)
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}

	resp, err := ti.Client.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	body, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatalf("read response %s %s: %v", method, path, err)
	}
	return resp, body
}

// FindCookie returns the first Set-Cookie with the given name on resp, or nil.
func FindCookie(resp *http.Response, name string) *http.Cookie {
	for _, c := range resp.Cookies() {
		if c.Name == name {
			return c
		}
	}
	return nil
}

// SessionCookieName returns the canonical session cookie name for ti's
// transport and public URL configuration (__Host-outpost_session on HTTPS or
// enforced non-loopback HTTP, outpost_session on plain HTTP).
func SessionCookieName(ti *testutil.TestInstance) string {
	if ti != nil {
		if strings.HasPrefix(ti.URL, "https://") {
			return auth.HostSessionCookieName
		}
		if ti.Instance != nil {
			if cfg := ti.Instance.Config(); cfg != nil {
				if cfg.IsHTTPS() || cfg.InLimitedHTTPState() {
					return auth.HostSessionCookieName
				}
			}
		}
	}
	return auth.SessionCookieName
}

// SameOriginHeaders marks a request as sent by the Outpost web app. An
// Instance with an HTTPS public URL only trusts that origin.
func SameOriginHeaders(ti *testutil.TestInstance) map[string]string {
	origin := ti.URL
	if cfg := ti.Instance.Config(); cfg != nil && cfg.IsHTTPS() {
		u := cfg.ParsedPublicURL()
		origin = u.Scheme + "://" + u.Host
	}
	return map[string]string{
		"Origin":         origin,
		"Sec-Fetch-Site": "same-origin",
	}
}

// AssertStatus fails t if resp.StatusCode does not match status or, when code
// is non-empty, if the JSON problem body does not report that error code.
func AssertStatus(t testing.TB, resp *http.Response, body []byte, status int, code string) {
	t.Helper()
	var problem struct {
		Code string `json:"code"`
	}
	if resp.StatusCode != status || (code != "" && (json.Unmarshal(body, &problem) != nil || problem.Code != code)) {
		t.Fatalf("%s %s: got status %d, want %d (%s), body %s", resp.Request.Method, resp.Request.URL.Path, resp.StatusCode, status, code, body)
	}
}

// Decode unmarshals a JSON response body into T or fails t.
func Decode[T any](t testing.TB, body []byte) T {
	t.Helper()
	var value T
	if err := json.Unmarshal(body, &value); err != nil {
		t.Fatalf("decode %T: %v (%s)", value, err, string(body))
	}
	return value
}

// SetupAdmin completes first-run Admin setup over HTTP and returns the created
// Admin profile together with its session cookie.
func SetupAdmin(t testing.TB, ti *testutil.TestInstance, email, username, password string) (httpapi.UserProfileResponse, *http.Cookie) {
	t.Helper()
	resp, body := DoJSON(t, ti, http.MethodPost, "/api/v1/auth/setup", map[string]any{
		"email":        email,
		"username":     username,
		"display_name": "Admin User",
		"password":     password,
	}, nil, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/v1/auth/setup status = %d, want 201 (body=%s)", resp.StatusCode, string(body))
	}
	cookieName := SessionCookieName(ti)
	cookie := FindCookie(resp, cookieName)
	if cookie == nil || cookie.Value == "" {
		t.Fatalf("expected %s cookie on setup response", cookieName)
	}
	var out struct {
		User httpapi.UserProfileResponse `json:"user"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatalf("decode setup response: %v (%s)", err, string(body))
	}
	return out.User, cookie
}

// CreateUser creates a Workspace User through the Admin API and returns it.
func CreateUser(t testing.TB, ti *testutil.TestInstance, adminCookie *http.Cookie, email, username, password string) auth.User {
	t.Helper()
	resp, body := DoJSON(t, ti, http.MethodPost, "/api/v1/admin/users", map[string]string{
		"email":    email,
		"username": username,
		"password": password,
	}, adminCookie, SameOriginHeaders(ti))
	AssertStatus(t, resp, body, http.StatusCreated, "")
	return Decode[auth.User](t, body)
}

// Login authenticates an existing account by username or email and returns its
// session cookie.
func Login(t testing.TB, ti *testutil.TestInstance, identifier, password string) *http.Cookie {
	t.Helper()
	resp, body := DoJSON(t, ti, http.MethodPost, "/api/v1/auth/login", map[string]string{
		"identifier": identifier,
		"password":   password,
	}, nil, nil)
	AssertStatus(t, resp, body, http.StatusOK, "")
	cookieName := SessionCookieName(ti)
	cookie := FindCookie(resp, cookieName)
	if cookie == nil || cookie.Value == "" {
		t.Fatalf("login did not issue a %s session cookie", cookieName)
	}
	return cookie
}

// StepUp completes password Step-up Re-authentication for the given session.
func StepUp(t testing.TB, ti *testutil.TestInstance, cookie *http.Cookie, password string) {
	t.Helper()
	resp, body := DoJSON(t, ti, http.MethodPost, "/api/v1/auth/step-up", map[string]string{
		"password": password,
	}, cookie, SameOriginHeaders(ti))
	AssertStatus(t, resp, body, http.StatusOK, "")
}

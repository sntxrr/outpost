package apiclient

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/fakes3"
)

const (
	DefaultPassword = "correct horse battery staple"
	AdminUserPath   = "/api/v1/admin/users"

	oauthVerifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
	oauthRedirect = "http://127.0.0.1:49152/oauth/callback"
)

// WorkspaceFixture holds a running TestInstance provisioned with an Admin and
// two stepped-up Workspace Users ("alice" and "bob").
type WorkspaceFixture struct {
	TI          *testutil.TestInstance
	Admin       httpapi.UserProfileResponse
	Alice       auth.User
	Bob         auth.User
	AliceCookie *http.Cookie
	BobCookie   *http.Cookie
	AdminCookie *http.Cookie
}

// NewWorkspaceFixture boots a TestInstance and provisions Admin, Alice, and Bob
// with active, stepped-up sessions.
func NewWorkspaceFixture(t testing.TB, opts ...testutil.Option) WorkspaceFixture {
	t.Helper()
	f := WorkspaceFixture{TI: testutil.NewTestInstance(t, opts...)}
	f.Admin, f.AdminCookie = SetupAdmin(t, f.TI, "admin@example.test", "admin", DefaultPassword)
	f.Alice = f.CreateUser(t, "alice")
	f.Bob = f.CreateUser(t, "bob")
	f.AliceCookie = Login(t, f.TI, "alice", DefaultPassword)
	f.BobCookie = Login(t, f.TI, "bob", DefaultPassword)
	StepUp(t, f.TI, f.AliceCookie, DefaultPassword)
	StepUp(t, f.TI, f.BobCookie, DefaultPassword)
	return f
}

// NewSingleUserFixture boots a TestInstance with only one stepped-up user
// ("alice", who is also the initial Admin) for tests that do not need a
// separate Bob or Admin account.
func NewSingleUserFixture(t testing.TB, opts ...testutil.Option) WorkspaceFixture {
	t.Helper()
	f := WorkspaceFixture{TI: testutil.NewTestInstance(t, opts...)}
	f.Admin, f.AliceCookie = SetupAdmin(t, f.TI, "alice@example.test", "alice", DefaultPassword)
	f.AdminCookie = f.AliceCookie
	f.Alice = auth.User{
		ID:          f.Admin.ID,
		Email:       f.Admin.Email,
		Username:    f.Admin.Username,
		DisplayName: f.Admin.DisplayName,
		WorkspaceID: f.Admin.WorkspaceID,
		IsAdmin:     f.Admin.IsAdmin,
		Status:      "active",
	}
	StepUp(t, f.TI, f.AliceCookie, DefaultPassword)
	return f
}

// CreateUser creates a Workspace User with DefaultPassword through the Admin API.
func (f WorkspaceFixture) CreateUser(t testing.TB, username string) auth.User {
	t.Helper()
	return CreateUser(t, f.TI, f.AdminCookie, username+"@example.test", username, DefaultPassword)
}

// OAuthTokens decodes the JSON body returned by /api/v1/oauth/token.
type OAuthTokens struct {
	Access   string `json:"access_token"`
	Refresh  string `json:"refresh_token"`
	Type     string `json:"token_type"`
	Expires  int    `json:"expires_in"`
	FamilyID string `json:"family_id"`
	Error    string `json:"error"`
}

// OAuthCode runs the PKCE authorization code approval flow for session and
// returns the form parameters ready to exchange at /api/v1/oauth/token.
func OAuthCode(t testing.TB, ti *testutil.TestInstance, session *http.Cookie, scopes string) url.Values {
	t.Helper()
	digest := sha256.Sum256([]byte(oauthVerifier))
	authQuery := url.Values{
		"client_id":             {"outpost-desktop"},
		"response_type":         {"code"},
		"redirect_uri":          {oauthRedirect},
		"scope":                 {scopes},
		"state":                 {"client-state"},
		"code_challenge_method": {"S256"},
		"code_challenge":        {base64.RawURLEncoding.EncodeToString(digest[:])},
	}

	noRedirect := *ti.Client
	noRedirect.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

	getReq, err := http.NewRequest(http.MethodGet, ti.URL+auth.OAuthAuthorizePath+"?"+authQuery.Encode(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if session != nil {
		getReq.AddCookie(session)
	}
	resp, err := noRedirect.Do(getReq)
	if err != nil {
		t.Fatal(err)
	}
	_, err = io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	consentLoc, err := resp.Location()
	if resp.StatusCode != http.StatusFound || err != nil || consentLoc.Path != "/oauth/consent" ||
		consentLoc.Query().Get("approval") == "" || resp.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("authorization should redirect to /oauth/consent instead of issuing a code, got status %d Location %q", resp.StatusCode, resp.Header.Get("Location"))
	}
	approvalID := consentLoc.Query().Get("approval")

	postResp, postBody := DoJSON(t, ti, http.MethodPost, auth.OAuthConsentPath+"/"+approvalID, map[string]any{
		"decision": "allow",
	}, session, SameOriginHeaders(ti))
	if postResp.StatusCode != http.StatusOK {
		t.Fatalf("approve status %d: %s", postResp.StatusCode, postBody)
	}
	var decision auth.OAuthConsentDecisionResult
	if err := json.Unmarshal(postBody, &decision); err != nil {
		t.Fatalf("decode consent decision: %v (%s)", err, postBody)
	}
	dest, err := url.Parse(decision.RedirectTo)
	if err != nil {
		t.Fatal(err)
	}
	query := dest.Query()
	if query.Get("state") != "client-state" || query.Get("code") == "" {
		t.Fatalf("missing authorization result, OAuth error %q", query.Get("error"))
	}
	return url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {"outpost-desktop"},
		"redirect_uri":  {oauthRedirect},
		"code":          {query.Get("code")},
		"code_verifier": {oauthVerifier},
	}
}

// OAuthPost submits form values to /api/v1/oauth/<endpoint>.
func OAuthPost(t testing.TB, ti *testutil.TestInstance, endpoint string, form url.Values) (int, OAuthTokens) {
	t.Helper()
	resp, err := ti.Client.PostForm(ti.URL+"/api/v1/oauth/"+endpoint, form)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var result OAuthTokens
	if endpoint == "token" || resp.StatusCode != http.StatusOK {
		if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
			t.Fatalf("OAuth response status %d: %v", resp.StatusCode, err)
		}
	}
	return resp.StatusCode, result
}

// BearerHeader builds an Authorization Bearer header map for DoJSON.
func BearerHeader(token string) map[string]string {
	return map[string]string{"Authorization": "Bearer " + token}
}

// OpenWorkspaceStream opens /api/v1/events starting after the given change seq.
func OpenWorkspaceStream(
	t testing.TB,
	ctx context.Context,
	ti *testutil.TestInstance,
	cookie *http.Cookie,
	headers map[string]string,
	after int64,
) *bufio.Scanner {
	t.Helper()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, ti.URL+"/api/v1/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	req.Header.Set("Last-Event-ID", fmt.Sprint(after))
	resp, err := ti.Client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = resp.Body.Close() })
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Type") != "text/event-stream" {
		t.Fatalf("open Workspace stream returned %d", resp.StatusCode)
	}
	return bufio.NewScanner(resp.Body)
}

// ReadWorkspaceEvent blocks until the next item.changed SSE frame arrives.
func ReadWorkspaceEvent(t testing.TB, stream *bufio.Scanner) httpapi.SyncChangeItem {
	t.Helper()
	var event string
	for stream.Scan() {
		if name, ok := strings.CutPrefix(stream.Text(), "event: "); ok {
			event = name
			switch event {
			case "item.changed", "sync.status", "job.updated":
			default:
				t.Fatalf("unexpected event %q", event)
			}
		}
		if data, ok := strings.CutPrefix(stream.Text(), "data: "); ok && event == "item.changed" {
			return Decode[httpapi.SyncChangeItem](t, []byte(data))
		}
	}
	t.Fatalf("expected a Workspace change frame: %v", stream.Err())
	return httpapi.SyncChangeItem{}
}

// LatestWorkspaceChange returns the latest sync sequence number for workspaceID.
func LatestWorkspaceChange(t testing.TB, ti *testutil.TestInstance, workspaceID string) int64 {
	t.Helper()
	latest, err := ti.Sync.LatestSeq(t.Context(), workspaceID)
	if err != nil {
		t.Fatal(err)
	}
	return latest
}

// Eventually polls check until it returns true or timeout elapses, using a
// ticker and timer so callers observe state transitions without fixed sleeps.
func Eventually(t testing.TB, timeout time.Duration, desc string, check func() bool) {
	t.Helper()
	EventuallyDesc(t, timeout, func() string { return desc }, check)
}

// EventuallyDesc is like Eventually, calling desc only when the wait fails so
// callers can include the latest observed state in the timeout message.
func EventuallyDesc(t testing.TB, timeout time.Duration, desc func() string, check func() bool) {
	t.Helper()
	if check() {
		return
	}
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	for {
		select {
		case <-t.Context().Done():
			t.Fatalf("context cancelled while waiting for %s: %v", desc(), t.Context().Err())
		case <-timer.C:
			t.Fatalf("timed out waiting for %s", desc())
		case <-ticker.C:
			if check() {
				return
			}
		}
	}
}

// WriteFixtureFile writes bytes to path, creating parent directories as needed.
func WriteFixtureFile(t testing.TB, path string, data []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o640); err != nil {
		t.Fatal(err)
	}
}

// AssertFileBytes fails t if path cannot be read or its bytes differ from want.
func AssertFileBytes(t testing.TB, path string, want []byte) {
	t.Helper()
	got, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(got, want) {
		t.Fatalf("unexpected bytes in fixture %q: %q, error %v", path, got, err)
	}
}

// PutWorkspaceStorage updates a Workspace's local storage root through the Admin API.
func PutWorkspaceStorage(t testing.TB, ti *testutil.TestInstance, cookie *http.Cookie, endpoint, localRoot string) (*http.Response, []byte) {
	t.Helper()
	return DoJSON(t, ti, http.MethodPut, endpoint, map[string]string{"local_root": localRoot}, cookie, SameOriginHeaders(ti))
}

// AttachWorkspaceS3 attaches an S3-compatible bucket/prefix to a Workspace through the Admin API.
func AttachWorkspaceS3(
	t testing.TB,
	ti *testutil.TestInstance,
	adminCookie *http.Cookie,
	userID string,
	s3 *fakes3.Server,
	bucket, prefix string,
	readOnly ...bool,
) drive.WorkspaceStorage {
	t.Helper()
	writable := len(readOnly) == 0
	res, raw := DoJSON(t, ti, http.MethodPut, AdminUserPath+"/"+userID+"/storage", map[string]any{
		"backend": "s3",
		"s3": map[string]any{
			"endpoint":          s3.URL(),
			"region":            fakes3.TestRegion,
			"bucket":            bucket,
			"prefix":            prefix,
			"write":             writable,
			"delete":            writable,
			"path_style":        true,
			"access_key_id":     fakes3.TestAccessKey,
			"secret_access_key": fakes3.TestSecretKey,
		},
	}, adminCookie, SameOriginHeaders(ti))
	AssertStatus(t, res, raw, http.StatusOK, "")
	return Decode[drive.WorkspaceStorage](t, raw)
}

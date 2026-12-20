package app_test

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const (
	mailOAuthStartPath = "/api/v1/mail/oauth/authorizations"
	mailOAuthAppsPath  = "/api/v1/mail/oauth-applications"
	mailOAuthTokenHost = "oauth.example.test"
	mailOAuthTokenIP   = "93.184.216.35"
	// tokenLifetime is how long the fake provider's access tokens last.
	tokenLifetime = time.Hour
)

// mailTokenEndpoint is a fake Google or Microsoft token endpoint. Each access
// token it issues becomes the only one the fake mailbox accepts, so a sign-in
// passes only with the newest token, as at the provider.
type mailTokenEndpoint struct {
	mu        sync.Mutex
	box       *fakemail.Account
	challenge string
	codes     int
	refreshes int
	// refresh is the refresh token the endpoint accepts now.
	refresh string
	// rotate issues a new refresh token on every refresh and retires the old
	// one, as Microsoft does. Google keeps the refresh token.
	rotate bool
	// revoked refuses the refresh token (invalid_grant), as after the User
	// removes Outpost's access.
	revoked bool
	// down answers 503, as during a provider outage.
	down bool
	// throttled answers 429 carrying invalid_grant, which is still a rate
	// limit and not a revoked grant.
	throttled bool
	// mailRefuses issues tokens the mail server does not accept, as when the
	// mailbox's IMAP access is switched off while the grant stands.
	mailRefuses bool
	requests    int
	// issued lists every access and refresh token handed out.
	issued []string
}

func (e *mailTokenEndpoint) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.requests++
	fail := func(status int, code string) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = fmt.Fprintf(w, `{"error":%q}`, code)
	}
	if err := req.ParseForm(); err != nil || req.Method != http.MethodPost || req.URL.Path != "/token" {
		fail(http.StatusBadRequest, "invalid_request")
		return
	}
	if e.down {
		fail(http.StatusServiceUnavailable, "temporarily_unavailable")
		return
	}
	if e.throttled {
		fail(http.StatusTooManyRequests, "invalid_grant")
		return
	}
	if req.PostForm.Get("client_id") != "outpost-client" || req.PostForm.Get("client_secret") != "client secret" {
		fail(http.StatusUnauthorized, "invalid_client")
		return
	}
	grantType := req.PostForm.Get("grant_type")
	switch grantType {
	case "authorization_code":
		sum := sha256.Sum256([]byte(req.PostForm.Get("code_verifier")))
		if req.PostForm.Get("code") != "fixture-code" || e.challenge == "" ||
			base64.RawURLEncoding.EncodeToString(sum[:]) != e.challenge ||
			!strings.HasSuffix(req.PostForm.Get("redirect_uri"), mail.OAuthCallbackPath) {
			fail(http.StatusBadRequest, "invalid_grant")
			return
		}
		e.challenge = "" // a code works once
		e.codes++
		e.revoked = false
		e.refresh = fmt.Sprintf("mail-refresh-%d-0", e.codes)
	case "refresh_token":
		if e.revoked || e.refresh == "" || req.PostForm.Get("refresh_token") != e.refresh {
			fail(http.StatusBadRequest, "invalid_grant")
			return
		}
		e.refreshes++
		if e.rotate {
			e.refresh = fmt.Sprintf("mail-refresh-%d-%d", e.codes, e.refreshes)
		}
	default:
		fail(http.StatusBadRequest, "unsupported_grant_type")
		return
	}
	access := fmt.Sprintf("mail-access-%d-%d", e.codes, e.refreshes)
	if !e.mailRefuses {
		e.box.SetAccessToken(access)
	}
	e.issued = append(e.issued, access, e.refresh)
	body := map[string]any{"access_token": access, "token_type": "Bearer", "expires_in": int(tokenLifetime.Seconds())}
	if grantType == "authorization_code" || e.rotate {
		body["refresh_token"] = e.refresh
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(body)
}

func (e *mailTokenEndpoint) set(fn func(*mailTokenEndpoint)) {
	e.mu.Lock()
	defer e.mu.Unlock()
	fn(e)
}

func (e *mailTokenEndpoint) counts() (requests, refreshes int) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.requests, e.refreshes
}

func (e *mailTokenEndpoint) tokens() []string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return slices.Clone(e.issued)
}

// mailOAuthNetwork routes the fake token host to the token endpoint and the
// mail hosts to the fake mail server. Nothing reaches Google or Microsoft.
func mailOAuthNetwork(fake *fakemail.Server, token *httptest.Server) outbound.Network {
	mailNet := fake.ProviderNetwork(true, "imap.example.test", "smtp.example.test")
	return outbound.Network{
		RootCAs: mailNet.RootCAs,
		LookupIP: func(ctx context.Context, network, host string) ([]netip.Addr, error) {
			if strings.EqualFold(strings.TrimSuffix(host, "."), mailOAuthTokenHost) {
				return []netip.Addr{netip.MustParseAddr(mailOAuthTokenIP)}, nil
			}
			return mailNet.LookupIP(ctx, network, host)
		},
		Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
			if host, _, err := net.SplitHostPort(address); err == nil && host == mailOAuthTokenIP {
				return (&net.Dialer{}).DialContext(ctx, network, token.Listener.Addr().String())
			}
			return mailNet.Dial(ctx, network, address)
		},
	}
}

type mailOAuthFixture struct {
	isolationFixture
	provider string
	fake     *fakemail.Server
	box      *fakemail.Account
	token    *mailTokenEndpoint
	stream   *mailSSEStream
	appID    string
}

// newMailOAuthFixture starts a fake mail server that offers mechs, a fake
// token endpoint, and an Instance where an Admin set up an OAuth application
// for provider (gmail or microsoft365).
func newMailOAuthFixture(t *testing.T, provider string, mechs []string, rotate bool) *mailOAuthFixture {
	t.Helper()
	fake, err := fakemail.Start(fakemail.Options{
		Hostnames:       []string{"imap.example.test", "smtp.example.test"},
		OAuthMechanisms: mechs,
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	// The mailbox has a password only because the fake needs one; OAuth
	// accounts never send it.
	box, err := fake.AddAccount("alice@example.test", "never-sent-password")
	if err != nil {
		t.Fatal(err)
	}
	if err := box.CreateMailbox("Sent", imap.MailboxAttrSent); err != nil {
		t.Fatal(err)
	}
	token := &mailTokenEndpoint{box: box, rotate: rotate}
	server := httptest.NewServer(token)
	t.Cleanup(server.Close)

	f := newIsolationFixture(t, testutil.WithProviderNetwork(mailOAuthNetwork(fake, server)))
	appProvider, scopes := mail.OAuthProviderGoogle, "https://www.googleapis.com/auth/calendar"
	if provider == "microsoft365" {
		appProvider, scopes = mail.OAuthProviderMicrosoft365, "https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send offline_access"
	}
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	_, port, _ := net.SplitHostPort(server.Listener.Addr().String())
	resp, body := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/admin/sync/oauth-applications", map[string]any{
		"provider": appProvider, "name": "Company sign-in", "authorization_url": "https://login.example.test/authorize",
		"token_url": "http://" + mailOAuthTokenHost + ":" + port + "/token", "client_id": "outpost-client",
		"client_secret": "client secret", "scopes": scopes,
	}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	app := decodeIsolation[httpapi.SyncOAuthApplication](t, body)
	if app.Provider != appProvider || !app.ClientSecretSet {
		t.Fatalf("created OAuth application = %s", body)
	}
	return &mailOAuthFixture{
		isolationFixture: f, provider: provider, fake: fake, box: box, token: token,
		stream: openMailSSE(t, f, f.aliceCookie), appID: app.ID,
	}
}

// followCallback opens a callback address with cookie and returns where it
// sends the browser.
func followCallback(t *testing.T, ti *testutil.TestInstance, path string, cookie *http.Cookie) *url.URL {
	t.Helper()
	client := *ti.Client
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	client.Jar = nil // only the given session
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, ti.URL+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.AddCookie(cookie)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	location, err := resp.Location()
	if resp.StatusCode != http.StatusFound || err != nil {
		t.Fatalf("callback returned %d %v", resp.StatusCode, err)
	}
	return location
}

// signIn starts a provider sign-in as Alice, checks the provider page it
// sends her to, and comes back through the shared callback as the provider
// would. Bob cannot finish Alice's sign-in, and the same return cannot be
// used twice. It returns where the callback sent Alice.
func (f *mailOAuthFixture) signIn(t *testing.T, request map[string]any) *url.URL {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailOAuthStartPath, request, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	authorization, err := url.Parse(decodeIsolation[struct {
		AuthorizationURL string `json:"authorization_url"`
	}](t, body).AuthorizationURL)
	if err != nil {
		t.Fatal(err)
	}
	q := authorization.Query()
	wantScope := "https://mail.google.com/"
	if f.provider == "microsoft365" {
		wantScope = "https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send offline_access"
	}
	if authorization.Host != "login.example.test" || authorization.Path != "/authorize" ||
		q.Get("client_id") != "outpost-client" || q.Get("response_type") != "code" ||
		q.Get("code_challenge_method") != "S256" || q.Get("code_challenge") == "" || q.Get("state") == "" ||
		!strings.HasSuffix(q.Get("redirect_uri"), mail.OAuthCallbackPath) || q.Get("scope") != wantScope ||
		q.Get("access_type") != "offline" || q.Get("login_hint") != "alice@example.test" ||
		(q.Get("prompt") == "consent") != (f.provider == "gmail") || q.Has("client_secret") {
		t.Fatalf("unexpected provider sign-in page: %s", authorization)
	}
	f.token.set(func(e *mailTokenEndpoint) { e.challenge = q.Get("code_challenge") })
	callback := mail.OAuthCallbackPath + "?" + url.Values{"state": {q.Get("state")}, "code": {"fixture-code"}}.Encode()

	if got := followCallback(t, f.ti, callback, f.bobCookie); got.Path != "/settings/mail" || got.Query().Get("oauth_error") != "expired" {
		t.Fatalf("Bob's session finished Alice's sign-in: %s", got)
	}
	location := followCallback(t, f.ti, callback, f.aliceCookie)
	if location.Path != "/settings/mail" || location.Query().Get("oauth_error") != "" {
		t.Fatalf("callback sent Alice to %s", location)
	}
	if again := followCallback(t, f.ti, callback, f.aliceCookie); again.Query().Get("oauth_error") == "" {
		t.Fatalf("the same return was accepted twice: %s", again)
	}
	return location
}

// accountRequest is a new OAuth account's details, as Settings → Mail keeps
// them while the User signs in.
func (f *mailOAuthFixture) accountRequest(grantID string) map[string]any {
	return map[string]any{
		"name": "Work", "email": "alice@example.test", "provider": f.provider, "imap_username": "alice@example.test",
		"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
		"smtp_host": "smtp.example.test", "smtp_port": 587, "smtp_security": "starttls",
		"oauth_grant_id": grantID,
	}
}

// addAccount signs in and creates the account with the grant it returns.
func (f *mailOAuthFixture) addAccount(t *testing.T) mail.MailAccountResource {
	t.Helper()
	location := f.signIn(t, map[string]any{"provider": f.provider, "login_hint": "alice@example.test"})
	grant := location.Query().Get("oauth_grant")
	if !id.IsValid(id.PrefixOAuthGrant, grant) || location.Query().Get("provider") != f.provider {
		t.Fatalf("callback sent Alice to %s", location)
	}
	acct := createMailAccountHTTP(t, f.isolationFixture, f.aliceCookie, f.accountRequest(grant))
	if acct.AuthKind != "oauth" || acct.Provider != f.provider || acct.IMAPUsername != "alice@example.test" {
		t.Fatalf("created account = %+v", acct)
	}
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, acct.ID, "succeeded")
	return acct
}

// assertNoTokenLeaked checks no access or refresh token the provider issued
// appears in the given API responses and event frames, the logs, or any
// database column in the clear.
// waitSyncSucceeded waits for a sync a poll or Reconnect started to succeed.
// Syncs that failed before the fix the caller made may still be reporting,
// so their failures are skipped.
func (f *mailOAuthFixture) waitSyncSucceeded(t *testing.T) {
	t.Helper()
	for {
		select {
		case <-t.Context().Done():
			t.Fatalf("test context ended waiting for a %s to succeed", mail.KindSyncAccount)
		case err := <-f.stream.errCh:
			t.Fatalf("SSE stream error: %v", err)
		case frame, ok := <-f.stream.events:
			if !ok {
				t.Fatalf("SSE stream closed before a %s succeeded", mail.KindSyncAccount)
			}
			var ev sse.JobUpdatedEvent
			if frame.Event == sse.EventJobUpdated && json.Unmarshal([]byte(frame.Data), &ev) == nil &&
				ev.Kind == mail.KindSyncAccount && ev.Status == "succeeded" {
				return
			}
		}
	}
}

func (f *mailOAuthFixture) assertNoTokenLeaked(t *testing.T, seen ...string) {
	t.Helper()
	tokens := f.token.tokens()
	if len(tokens) == 0 {
		t.Fatal("the provider issued no tokens")
	}
	logs := f.ti.Logs.String()
	for _, token := range tokens {
		for _, s := range seen {
			if strings.Contains(s, token) {
				t.Fatalf("a token reached the API or event stream: %s", s)
			}
		}
		if strings.Contains(logs, token) {
			t.Fatalf("a token was logged: %s", token)
		}
	}
	ctx := t.Context()
	rows, err := f.ti.DB.Reader().QueryContext(ctx, `SELECT name FROM sqlite_master WHERE type = 'table'`)
	if err != nil {
		t.Fatal(err)
	}
	var tables []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			t.Fatal(err)
		}
		tables = append(tables, name)
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		t.Fatal(err)
	}
	for _, table := range tables {
		rows, err := f.ti.DB.Reader().QueryContext(ctx, `SELECT * FROM "`+table+`"`)
		if err != nil {
			t.Fatal(err)
		}
		cols, _ := rows.Columns()
		values := make([]any, len(cols))
		ptrs := make([]any, len(cols))
		for i := range values {
			ptrs[i] = &values[i]
		}
		for rows.Next() {
			if err := rows.Scan(ptrs...); err != nil {
				t.Fatal(err)
			}
			for i, v := range values {
				var text string
				switch v := v.(type) {
				case []byte:
					text = string(v)
				case string:
					text = v
				default:
					continue
				}
				for _, token := range tokens {
					if strings.Contains(text, token) {
						t.Fatalf("%s.%s stores a token in the clear", table, cols[i])
					}
				}
			}
		}
		if err := errors.Join(rows.Err(), rows.Close()); err != nil {
			t.Fatal(err)
		}
	}
}

// assertRefused checks a 422 validation_failed answer gives reason.
func assertRefused(t *testing.T, resp *http.Response, body []byte, reason string) {
	t.Helper()
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")
	if !strings.Contains(string(body), reason) {
		t.Fatalf("refused for the wrong reason, want %q: %s", reason, body)
	}
}

func framesText(frames []sseFrame) string {
	var b strings.Builder
	for _, fr := range frames {
		b.WriteString(fr.Data)
		b.WriteByte('\n')
	}
	return b.String()
}

// TestMailOAuthGmailSignInHTTP adds a Gmail account with Sign in with Google:
// only an Admin's application is offered, the sign-in returns through the
// shared callback for Alice alone, the account is created from the grant
// once, and it syncs over IMAP and sends over SMTP with the access token. No
// token reaches the browser, the event stream, the logs or the database in
// the clear.
func TestMailOAuthGmailSignInHTTP(t *testing.T) {
	t.Parallel()
	f := newMailOAuthFixture(t, "gmail", []string{fakemail.MechXOAuth2, fakemail.MechOAuthBearer}, false)
	var seen []string

	// Users see which sign-ins exist, never the client ID or secret.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, mailOAuthAppsPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	apps := decodeIsolation[struct{ Items []mail.OAuthApplicationChoice }](t, body).Items
	if len(apps) != 1 || apps[0].ID != f.appID || apps[0].Provider != "gmail" || strings.Contains(string(body), "outpost-client") {
		t.Fatalf("Mail sign-in choices = %s", body)
	}
	// Microsoft 365 has no application yet.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailOAuthStartPath, map[string]any{"provider": "microsoft365"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	location := f.signIn(t, map[string]any{"provider": "gmail", "application_id": f.appID, "login_hint": "alice@example.test"})
	grant := location.Query().Get("oauth_grant")
	if !id.IsValid(id.PrefixOAuthGrant, grant) || location.Query().Get("provider") != "gmail" {
		t.Fatalf("callback sent Alice to %s", location)
	}
	if f.box.LoginAttempts() != 0 {
		t.Fatal("finishing the sign-in signed in to the mail server before the account was saved")
	}

	// Bob cannot create an account from Alice's sign-in, and a grant is for
	// the provider it was started for.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath, f.accountRequest(grant), f.bobCookie, sameOriginHeaders(f.ti))
	assertRefused(t, resp, body, "the sign-in expired")
	other := f.accountRequest(grant)
	other["provider"] = "microsoft365"
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath, other, f.aliceCookie, sameOriginHeaders(f.ti))
	assertRefused(t, resp, body, "the sign-in expired")
	// An OAuth account takes no password.
	withPassword := f.accountRequest(grant)
	withPassword["imap_password"] = "an-app-password"
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath, withPassword, f.aliceCookie, sameOriginHeaders(f.ti))
	assertRefused(t, resp, body, "takes no password")

	// The sign-in is checked against IMAP and SMTP before the account is saved.
	headers := sameOriginHeaders(f.ti)
	headers["Idempotency-Key"] = "6f1d2c1e-3b0a-4c7e-9a51-2f6b8d0e4a17"
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath, f.accountRequest(grant), f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	seen = append(seen, string(body))
	acct := decodeIsolation[mail.MailAccountResource](t, body)
	if acct.AuthKind != "oauth" || acct.IMAPUsername != "alice@example.test" || acct.SMTPUsername != "alice@example.test" {
		t.Fatalf("created account = %s", body)
	}
	if f.box.LoginAttempts() != 1 || f.box.SMTPAuthAttempts() != 1 {
		t.Fatalf("creating the account signed in IMAP=%d SMTP=%d times, want 1 each", f.box.LoginAttempts(), f.box.SMTPAuthAttempts())
	}
	// A retry with the same key gets the same account; the grant makes one.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath, f.accountRequest(grant), f.aliceCookie, headers)
	if resp.StatusCode/100 != 2 || decodeIsolation[mail.MailAccountResource](t, body).ID != acct.ID {
		t.Fatalf("retried create = %d %s", resp.StatusCode, body)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath, f.accountRequest(grant), f.aliceCookie, sameOriginHeaders(f.ti))
	assertRefused(t, resp, body, "the sign-in expired")

	postSyncNow(t, f.isolationFixture, acct.ID, http.StatusAccepted, "")
	frames := f.stream.collectUntilSyncReady(t, acct.ID)
	seen = append(seen, framesText(frames))

	// Sending signs in to SMTP with the token.
	cf := composeFixture{isolationFixture: f.isolationFixture, fake: f.fake, box: f.box, stream: f.stream, account: acct}
	cf.setUndoDelay(t, 0)
	d := cf.createDraft(t, map[string]any{"to": []map[string]string{{"address": "bob@example.test"}}, "subject": "Signed in with Google"})
	cf.send(t, d.ID, "", http.StatusAccepted, "")
	frames = f.stream.collectUntilJob(t, mail.KindSendMessage, "succeeded")
	seen = append(seen, framesText(frames))
	if msgs := f.fake.SMTPMessages(); len(msgs) != 1 {
		t.Fatalf("SMTP received %d messages, want 1", len(msgs))
	}
	if errs := f.fake.SASLFramingErrors(); len(errs) > 0 {
		t.Fatalf("the mail server saw badly framed sign-ins: %q", errs)
	}

	got, raw := getMailAccountHTTP(t, f.isolationFixture, acct.ID)
	if got.State != "ready" {
		t.Fatalf("account after sync = %+v", got)
	}
	resp, list := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, list, http.StatusOK, "")
	var grants int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT count(*) FROM sync_oauth_grants`).Scan(&grants); err != nil {
		t.Fatal(err)
	}
	if grants != 0 {
		t.Fatalf("%d sign-in grants left after the account was created", grants)
	}
	f.assertNoTokenLeaked(t, append(seen, string(raw), string(list))...)
}

// TestMailOAuthMicrosoftRefreshHTTP signs in to Microsoft 365, which offers
// XOAUTH2 only and replaces the refresh token on every use. The token is
// refreshed before it expires, again when the server refuses it early, and
// once more after it expires. A second refresh with a retired refresh token
// would be refused and pause the account.
func TestMailOAuthMicrosoftRefreshHTTP(t *testing.T) {
	t.Parallel()
	f := newMailOAuthFixture(t, "microsoft365", []string{fakemail.MechXOAuth2}, true)

	// A Microsoft 365 application is for Mail; Calendar sync does not offer it.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/sync/oauth-applications", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if strings.Contains(string(body), f.appID) {
		t.Fatalf("Calendar sync offers the Microsoft 365 application: %s", body)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/sync/oauth/authorizations", map[string]any{"application_id": f.appID}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_oauth_application")

	acct := f.addAccount(t)
	if _, refreshes := f.token.counts(); refreshes != 0 {
		t.Fatalf("a fresh token was refreshed %d times", refreshes)
	}

	// Close to expiry, the next sign-in refreshes first and never presents
	// the old token.
	before := len(f.box.OAuthTokensSeen())
	f.advanceWhenSyncsSettled(t, tokenLifetime-30*time.Second)
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, acct.ID, "succeeded")
	if _, refreshes := f.token.counts(); refreshes != 1 {
		t.Fatalf("refreshes before expiry = %d, want 1", refreshes)
	}
	// A sign-in that began before the clock moved, such as the IDLE
	// connection opening, may still present the first token here. None may
	// once the new one has been used.
	refreshed := false
	for _, token := range f.box.OAuthTokensSeen()[before:] {
		if token == "mail-access-1-1" {
			refreshed = true
		} else if refreshed {
			t.Fatalf("a sign-in after the refresh presented %q", token)
		}
	}
	if !refreshed {
		t.Fatalf("no sign-in presented the refreshed token: %q", f.box.OAuthTokensSeen()[before:])
	}

	// The provider stops accepting the access token early: the sign-in
	// refreshes once and succeeds on the same connection, so the sync
	// succeeds. Other connections (IDLE, a poll) may sign in meanwhile, so
	// the tokens presented are checked rather than the number of sign-ins.
	f.box.SetAccessToken("revoked-early")
	before = len(f.box.OAuthTokensSeen())
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, acct.ID, "succeeded")
	if _, refreshes := f.token.counts(); refreshes != 2 {
		t.Fatalf("refreshes after a refused token = %d, want 2", refreshes)
	}
	seen := f.box.OAuthTokensSeen()[before:]
	if !slices.Contains(seen, "mail-access-1-1") || !slices.Contains(seen, "mail-access-1-2") {
		t.Fatalf("after the early refusal the sign-ins presented %q, want the refused token then the refreshed one", seen)
	}
	for _, token := range seen {
		if token != "mail-access-1-1" && token != "mail-access-1-2" {
			t.Fatalf("after the early refusal a sign-in presented %q", token)
		}
	}

	// After the token expires, the next sync refreshes it once more. A poll's
	// sync may sign in at the same time; the refresh lock keeps it to one
	// refresh, which TestOAuthConcurrentSignInsRefreshOnce in internal/mail
	// proves with several connections at once.
	expiredAt := len(f.box.OAuthTokensSeen())
	f.advanceWhenSyncsSettled(t, tokenLifetime)
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, acct.ID, "succeeded")
	if requests, refreshes := f.token.counts(); refreshes != 3 {
		got, _ := getMailAccountHTTP(t, f.isolationFixture, acct.ID)
		t.Fatalf("refreshes after the expiry = %d, want 3 in all (token requests %d, tokens presented since the expiry %q, account %+v)",
			refreshes, requests, f.box.OAuthTokensSeen()[expiredAt:], got)
	}
	// A connection that fetched its token just before the clock moved may
	// still present the previous one.
	seen = f.box.OAuthTokensSeen()[expiredAt:]
	if !slices.Contains(seen, "mail-access-1-3") {
		t.Fatalf("after the expiry the sign-ins presented %q, want the refreshed token", seen)
	}
	for _, token := range seen {
		if token != "mail-access-1-2" && token != "mail-access-1-3" {
			t.Fatalf("after the expiry a sign-in presented %q", token)
		}
	}
	if got, _ := getMailAccountHTTP(t, f.isolationFixture, acct.ID); got.State == "reauthorization_required" {
		t.Fatalf("the refresh after the expiry paused the account: %+v", got)
	}
	if errs := f.fake.SASLFramingErrors(); len(errs) > 0 {
		t.Fatalf("the mail server saw badly framed sign-ins: %q", errs)
	}
	f.assertNoTokenLeaked(t)
}

// TestMailOAuthTokenEndpointDownKeepsRetryingHTTP shows a provider whose token
// endpoint is down does not pause the account: the sync fails with an error,
// nothing signs in with the expired token, and the next poll recovers by
// itself. A rate limit is not a revoked grant either, and neither is a mail
// server that refuses a token the provider just renewed: only the User can
// fix that, but a Reconnect would not.
func TestMailOAuthTokenEndpointDownKeepsRetryingHTTP(t *testing.T) {
	t.Parallel()
	f := newMailOAuthFixture(t, "gmail", []string{fakemail.MechOAuthBearer}, false)
	acct := f.addAccount(t)

	f.token.set(func(e *mailTokenEndpoint) { e.down = true })
	// The connection that watches for new mail, and any sync still going,
	// sign in with a token that is still good. Count sign-ins from after
	// they are done.
	if _, err := f.box.WaitConnections(t.Context(), func(c fakemail.ConnStats) bool { return c.Idling == 1 }); err != nil {
		t.Fatalf("wait for the watching connection: %v", err)
	}
	f.waitSyncsSettled(t)
	attempts := f.box.LoginAttempts()
	f.ti.Clock.Advance(tokenLifetime)
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, acct.ID, "failed")
	got, raw := getMailAccountHTTP(t, f.isolationFixture, acct.ID)
	if got.State != "error" || !strings.Contains(got.LastError, "try again") {
		t.Fatalf("account while the token endpoint is down = %+v, want state error", got)
	}
	if n := f.box.LoginAttempts(); n != attempts {
		t.Fatalf("Outpost signed in %d times with an expired token", n-attempts)
	}

	f.token.set(func(e *mailTokenEndpoint) { e.down = false })
	f.advanceWhenSyncsSettled(t, time.Hour)
	f.waitSyncSucceeded(t)
	if got, _ := getMailAccountHTTP(t, f.isolationFixture, acct.ID); got.State != "ready" {
		t.Fatalf("account after the token endpoint recovered = %+v", got)
	}

	f.token.set(func(e *mailTokenEndpoint) { e.throttled = true })
	f.advanceWhenSyncsSettled(t, tokenLifetime)
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, acct.ID, "failed")
	if got, _ := getMailAccountHTTP(t, f.isolationFixture, acct.ID); got.State != "error" {
		t.Fatalf("account while the token endpoint rate-limits = %+v, want state error", got)
	}

	f.token.set(func(e *mailTokenEndpoint) { e.throttled, e.mailRefuses = false, true })
	f.box.SetAccessToken("refused-by-server")
	refreshesBefore := 0
	f.token.set(func(e *mailTokenEndpoint) { refreshesBefore = e.refreshes })
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, acct.ID, "failed")
	if _, refreshes := f.token.counts(); refreshes <= refreshesBefore {
		t.Fatal("the sign-in did not renew the token the mail server refused")
	}
	got, raw2 := getMailAccountHTTP(t, f.isolationFixture, acct.ID)
	if got.State != "error" || !strings.Contains(got.LastError, "try again") {
		t.Fatalf("account whose mail server refuses a renewed token = %+v, want state error, not paused", got)
	}
	f.assertNoTokenLeaked(t, string(raw), string(raw2))
}

// TestMailOAuthRevokedPausesUntilReconnectHTTP revokes Outpost's access at
// the provider. The next sign-in pauses the account, nothing dials the mail
// server or the token endpoint again, password Reconnect does not apply, and
// Reconnect signs in with Google again and resumes sync and IDLE.
func TestMailOAuthRevokedPausesUntilReconnectHTTP(t *testing.T) {
	t.Parallel()
	f := newMailOAuthFixture(t, "gmail", []string{fakemail.MechXOAuth2, fakemail.MechOAuthBearer}, false)
	acct := f.addAccount(t)
	if _, err := f.box.WaitConnections(t.Context(), func(s fakemail.ConnStats) bool { return s.Idling == 1 }); err != nil {
		t.Fatalf("wait for IDLE: %v", err)
	}

	waitForNoPendingJobs(t, f.isolationFixture, mail.KindSyncAccount)
	f.token.set(func(e *mailTokenEndpoint) { e.revoked = true })
	f.box.SetAccessToken("")
	jobID := postSyncNow(t, f.isolationFixture, acct.ID, http.StatusAccepted, "")
	frames := f.stream.collectUntilJobID(t, jobID, mail.KindSyncAccount, "failed")
	findFrame(t, frames, sse.EventSyncStatus, syncStatus(acct.ID, "auth_error"))
	paused, raw := getMailAccountHTTP(t, f.isolationFixture, acct.ID)
	if paused.State != "reauthorization_required" || paused.LastError != mail.ErrMailAuthFailed.Error() {
		t.Fatalf("account after access was revoked = %+v", paused)
	}
	if _, err := f.box.WaitConnections(t.Context(), func(s fakemail.ConnStats) bool { return s.Idling == 0 && s.Open == 0 }); err != nil {
		t.Fatalf("wait for IDLE to close: %v (stats=%+v)", err, f.box.Connections())
	}

	// A paused account dials nothing: not the mail server, not the token
	// endpoint, not even hours later.
	attempts, smtpAttempts := f.box.LoginAttempts(), f.box.SMTPAuthAttempts()
	requests, _ := f.token.counts()
	postSyncNow(t, f.isolationFixture, acct.ID, http.StatusUnprocessableEntity, "mail_auth_failed")
	polls := countSucceededPollJobs(t, f.isolationFixture)
	f.advanceWhenSyncsSettled(t, 3*time.Hour)
	waitForPollJobCount(t, f.isolationFixture, polls+1)
	waitForNoPendingJobs(t, f.isolationFixture, mail.KindSyncAccount, mail.KindSyncDraft, mail.KindSendMessage)
	if f.box.LoginAttempts() != attempts || f.box.SMTPAuthAttempts() != smtpAttempts {
		t.Fatal("a paused account signed in again")
	}
	if got, _ := f.token.counts(); got != requests {
		t.Fatalf("a paused account asked the token endpoint %d more times", got-requests)
	}

	// A password does not reconnect an account that signs in with Google,
	// and Bob cannot start a sign-in for Alice's account.
	reconnectHTTP(t, f.isolationFixture, acct.ID, map[string]any{"imap_password": "a-password"}, http.StatusUnprocessableEntity, "validation_failed")
	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailOAuthStartPath, map[string]any{"account_id": acct.ID}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// Reconnect signs in again, checks the new token and resumes the account.
	location := f.signIn(t, map[string]any{"account_id": acct.ID, "login_hint": "alice@example.test"})
	if location.Query().Get("reconnected") != acct.ID {
		t.Fatalf("Reconnect sent Alice to %s", location)
	}
	f.waitSyncSucceeded(t)
	resumed, raw2 := getMailAccountHTTP(t, f.isolationFixture, acct.ID)
	if resumed.State == "reauthorization_required" || resumed.LastError != "" || resumed.AuthKind != "oauth" {
		t.Fatalf("account after Reconnect = %+v", resumed)
	}
	if _, err := f.box.WaitConnections(t.Context(), func(s fakemail.ConnStats) bool { return s.Idling == 1 }); err != nil {
		t.Fatalf("wait for IDLE after Reconnect: %v", err)
	}
	var grants int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT count(*) FROM sync_oauth_grants`).Scan(&grants); err != nil {
		t.Fatal(err)
	}
	if grants != 0 {
		t.Fatalf("%d sign-in grants left after Reconnect", grants)
	}
	f.assertNoTokenLeaked(t, string(raw), string(raw2), framesText(frames))
}

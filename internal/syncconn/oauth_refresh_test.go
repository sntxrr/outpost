package syncconn_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/provideroauth"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/syncconn"
)

// rotatingOAuthEndpoint simulates an OAuth token endpoint that rotates refresh
// tokens on every refresh and permanently rejects any retired refresh token
// with invalid_grant. Optional gate hooks allow tests to pause a specific
// refresh in flight using channels (never time.Sleep).
type rotatingOAuthEndpoint struct {
	mu            sync.Mutex
	refreshToken  string
	accessToken   string
	refreshes     int
	invalidGrants int
	onRefresh     func(seq int)
}

func (e *rotatingOAuthEndpoint) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if err := r.ParseForm(); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	if r.PostForm.Get("grant_type") != "refresh_token" {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = fmt.Fprint(w, `{"error":"unsupported_grant_type"}`)
		return
	}

	e.mu.Lock()
	expected := e.refreshToken
	hook := e.onRefresh
	if r.PostForm.Get("refresh_token") != expected {
		e.invalidGrants++
		e.mu.Unlock()
		w.WriteHeader(http.StatusBadRequest)
		_, _ = fmt.Fprint(w, `{"error":"invalid_grant"}`)
		return
	}
	e.refreshes++
	seq := e.refreshes
	nextAccess := fmt.Sprintf("access-%d", seq+1)
	nextRefresh := fmt.Sprintf("refresh-%d", seq+1)
	e.accessToken = nextAccess
	e.refreshToken = nextRefresh
	e.mu.Unlock()

	// Run any test barrier outside e.mu so concurrent requests or status
	// inspections never deadlock on e.mu.
	if hook != nil {
		hook(seq)
	}

	_ = json.NewEncoder(w).Encode(map[string]any{
		"access_token":  nextAccess,
		"refresh_token": nextRefresh,
		"token_type":    "Bearer",
		"expires_in":    3600,
		"scope":         "dav",
	})
}

func (e *rotatingOAuthEndpoint) counts() (refreshes, invalidGrants int) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.refreshes, e.invalidGrants
}

func (e *rotatingOAuthEndpoint) currentAccess() string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.accessToken
}

// newRefreshTestEnv builds an isolated syncconn.Service wired to in-memory TLS
// provider routes without starting background periodic polling jobs, so fake
// clock advances drive token expiry deterministically without background polls
// racing with the test.
func newRefreshTestEnv(t *testing.T, routes map[string]http.Handler) *testEnv {
	t.Helper()
	ctx := t.Context()
	clk := clock.NewFake(time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC))
	dir := t.TempDir()
	store := openMigratedStore(t, dir, clk)

	ring, err := crypto.LoadKeyRing("", "", dir)
	if err != nil {
		t.Fatalf("LoadKeyRing: %v", err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(cryptoSvc.Close)
	if err := cryptoSvc.EnsureInstanceDEK(ctx); err != nil {
		t.Fatalf("EnsureInstanceDEK: %v", err)
	}

	userID := id.MustNew(id.PrefixUser)
	workspaceID := "wks_" + strings.TrimPrefix(userID, "usr_")
	now := db.FormatTime(clk.Now())
	err = store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "alice@example.test", Username: "alice", DisplayName: "Alice",
			StorageSlug: "alice", Status: "active", IsAdmin: 1, CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID: workspaceID, UserID: userID, CreatedAt: now,
		}); err != nil {
			return err
		}
		return cryptoSvc.EnsureUserDEKTx(ctx, q, userID)
	})
	if err != nil {
		t.Fatalf("seed user/workspace: %v", err)
	}

	mux := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host := r.Host
		if h, _, err := net.SplitHostPort(host); err == nil {
			host = h
		}
		if handler, ok := routes[strings.ToLower(host)]; ok {
			handler.ServeHTTP(w, r)
			return
		}
		http.NotFound(w, r)
	})
	hosts := make([]string, 0, len(routes))
	for h := range routes {
		hosts = append(hosts, h)
	}
	srv, pool := makeTestTLSServer(t, mux, hosts...)
	providerNet := outbound.Network{
		LookupIP: func(_ context.Context, _, _ string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr(testProviderIP)}, nil
		},
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, srv.Listener.Addr().String())
		},
		RootCAs: pool,
	}

	cfg, err := config.Resolve(config.Input{Env: map[string]string{
		"OUTPOST_PUBLIC_URL": testPublicURL,
		"OUTPOST_DATA_DIR":   t.TempDir(),
	}})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}
	cfgFn := func() *config.Config { return cfg }
	allowAuth := func(context.Context, *sqlcgen.Queries, *authctx.Principal, bool, bool) error { return nil }

	oauthSvc, err := provideroauth.NewService(provideroauth.Options{
		Store:             store,
		Crypto:            cryptoSvc,
		Clock:             clk,
		Config:            cfgFn,
		ProviderNetwork:   providerNet,
		AuthorizeMutation: allowAuth,
	})
	if err != nil {
		t.Fatalf("provideroauth.NewService: %v", err)
	}

	jobsMgr, err := jobs.NewManager(jobs.Options{
		Store:         store,
		Clock:         clk,
		LeaseDuration: 30 * time.Second,
		BaseBackoff:   time.Second,
	})
	if err != nil {
		t.Fatalf("jobs.NewManager: %v", err)
	}

	holder := &outboxHolder{}
	calSvc, err := calendar.NewService(calendar.Options{
		Store:             store,
		Crypto:            cryptoSvc,
		Jobs:              jobsMgr,
		Clock:             clk,
		AuthorizeMutation: allowAuth,
		ProviderOutbox:    holder,
		InvitationMailer:  noopInvitationMailer{},
		FeedFetcher:       noopFeedFetcher{},
		ProviderNetwork:   providerNet,
		OnWorkspaceChange: func(wsync.Change) {},
		OnSyncStatus:      func(string, string, string, string) {},
		OnSyncActivity:    func(int64, int64) {},
	})
	if err != nil {
		t.Fatalf("calendar.NewService: %v", err)
	}
	contactsSvc, err := contacts.NewService(contacts.Options{
		Store:             store,
		Jobs:              noopContactsJobQueue{},
		Clock:             clk,
		AuthorizeMutation: allowAuth,
		ProviderOutbox:    holder,
		OnWorkspaceChange: func(wsync.Change) {},
	})
	if err != nil {
		t.Fatalf("contacts.NewService: %v", err)
	}
	svc, err := syncconn.NewService(syncconn.Options{
		Store:             store,
		Crypto:            cryptoSvc,
		Jobs:              jobsMgr,
		ProviderOAuth:     oauthSvc,
		Calendar:          calSvc,
		Contacts:          contactsSvc,
		Config:            cfgFn,
		Clock:             clk,
		AuthorizeMutation: allowAuth,
		ProviderNetwork:   providerNet,
		OnSyncStatus:      func(string, string, string, string) {},
		OnSyncActivity:    func(int64, int64, int64) {},
	})
	if err != nil {
		t.Fatalf("syncconn.NewService: %v", err)
	}
	holder.svc = svc

	return &testEnv{
		t:           t,
		ctx:         ctx,
		store:       store,
		crypto:      cryptoSvc,
		jobs:        jobsMgr,
		oauth:       oauthSvc,
		cal:         calSvc,
		contacts:    contactsSvc,
		svc:         svc,
		clk:         clk,
		userID:      userID,
		workspaceID: workspaceID,
		principal:   &authctx.Principal{UserID: userID, WorkspaceID: workspaceID},
		admin:       &authctx.Principal{UserID: userID, WorkspaceID: workspaceID, IsAdmin: true},
	}
}

func seedOAuthDAVConnection(
	t *testing.T,
	env *testEnv,
	appName string,
	tokenPath string,
	initial syncconn.Credential,
) (sqlcgen.GetDAVConnectionRow, sqlcgen.SyncProviderSetting) {
	t.Helper()

	secret := "secret-" + appName
	app, err := env.oauth.CreateApplication(env.ctx, env.admin, provideroauth.ApplicationInput{
		Provider:         providersync.ProviderGeneric,
		Name:             appName,
		ServerURL:        "https://" + testDAVHost + "/dav/",
		AuthorizationURL: "https://" + testOAuthHost + "/authorize",
		TokenURL:         "https://" + testOAuthHost + tokenPath,
		ClientID:         "client-" + appName,
		ClientSecret:     &secret,
		Scopes:           "dav",
	})
	if err != nil {
		t.Fatalf("CreateApplication(%s): %v", appName, err)
	}

	connID := id.MustNew(id.PrefixSyncConnection)
	cipher, err := env.svc.SealCredential(env.ctx, env.userID, connID, syncconn.CredentialPurpose, initial)
	if err != nil {
		t.Fatalf("SealCredential(%s): %v", appName, err)
	}
	err = env.store.WriteTx(env.ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := q.CreateSyncConnection(ctx, sqlcgen.CreateSyncConnectionParams{
			ID:          connID,
			WorkspaceID: env.workspaceID,
			Kind:        syncconn.KindDAV,
		}); err != nil {
			return err
		}
		return q.CreateDAVConnection(ctx, sqlcgen.CreateDAVConnectionParams{
			ConnectionID:       connID,
			Provider:           providersync.ProviderGeneric,
			AccountLabel:       appName + "@example.test",
			ServerUrl:          "https://" + testDAVHost + "/dav/",
			Origin:             "https://" + testDAVHost,
			AuthKind:           syncconn.AuthOAuth,
			OauthApplicationID: sql.NullString{String: app.ID, Valid: true},
			CredentialCipher:   cipher,
			CalendarHomeUrl:    "https://" + testDAVHost + "/dav/calendars/",
		})
	})
	if err != nil {
		t.Fatalf("seed DAV connection %s: %v", appName, err)
	}

	row, err := env.store.Queries().GetDAVConnection(env.ctx, sqlcgen.GetDAVConnectionParams{
		WorkspaceID: env.workspaceID,
		ID:          connID,
	})
	if err != nil {
		t.Fatalf("GetDAVConnection(%s): %v", appName, err)
	}
	settings, err := env.store.Queries().GetSyncProviderSettings(env.ctx)
	if err != nil {
		t.Fatalf("GetSyncProviderSettings: %v", err)
	}
	return row, settings
}

// doneObservedContext wraps a context and closes observed the first time
// Done() is called, allowing tests to observe deterministically that a
// goroutine has entered LockRefresh's select before canceling it.
type doneObservedContext struct {
	context.Context
	once     sync.Once
	observed chan struct{}
}

func (c *doneObservedContext) Done() <-chan struct{} {
	c.once.Do(func() { close(c.observed) })
	return c.Context.Done()
}

// TestSyncConnConcurrentProactiveOAuthRefreshSerializes verifies that:
//   - Simultaneous OpenSession calls on the same expiring Sync Connection issue
//     only one upstream token refresh against a rotating token endpoint, and
//     every caller receives the renewed access token and updated cipher.
//   - The rotated refresh token is persisted and usable on the next refresh.
//   - A distinct Sync Connection refreshes concurrently without blocking on
//     another connection's in-flight refresh.
//   - A caller whose context is canceled while waiting on the lock stops
//     waiting and returns context.Canceled instead of hanging.
func TestSyncConnConcurrentProactiveOAuthRefreshSerializes(t *testing.T) {
	t.Parallel()

	enteredA := make(chan struct{})
	releaseA := make(chan struct{})
	var enteredOnce sync.Once
	endpointA := &rotatingOAuthEndpoint{
		accessToken:  "access-1",
		refreshToken: "refresh-1",
		onRefresh: func(seq int) {
			if seq == 1 {
				enteredOnce.Do(func() { close(enteredA) })
				<-releaseA
			}
		},
	}
	endpointB := &rotatingOAuthEndpoint{
		accessToken:  "access-1",
		refreshToken: "refresh-1",
	}

	oauthMux := http.NewServeMux()
	oauthMux.Handle("/token/a", endpointA)
	oauthMux.Handle("/token/b", endpointB)

	env := newRefreshTestEnv(t, map[string]http.Handler{
		testOAuthHost: oauthMux,
	})

	initial := syncconn.Credential{
		AccessToken:  "access-1",
		RefreshToken: "refresh-1",
		TokenType:    "Bearer",
		Expiry:       env.clk.Now().Add(time.Hour),
		Scope:        "dav",
	}
	rowA, settings := seedOAuthDAVConnection(t, env, "ConnA", "/token/a", initial)
	rowB, _ := seedOAuthDAVConnection(t, env, "ConnB", "/token/b", initial)

	// Open an unexpired session on connection A before advancing the clock so we
	// can deterministically block a reactive waiter inside LockRefresh's select
	// while caller 1 holds connection A's refresh lock.
	sessWaiter, err := env.svc.OpenSession(env.ctx, settings, rowA)
	if err != nil {
		t.Fatalf("OpenSession(waiter): %v", err)
	}

	// Expire both tokens.
	env.clk.Advance(time.Hour)

	const callers = 4
	type result struct {
		sess *syncconn.Session
		err  error
	}
	results := make([]result, callers)
	var ready sync.WaitGroup
	ready.Add(callers)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := range callers {
		wg.Go(func() {
			ready.Done()
			<-start
			sess, err := env.svc.OpenSession(env.ctx, settings, rowA)
			results[i] = result{sess: sess, err: err}
		})
	}
	ready.Wait()
	close(start)

	// Wait until one caller is inside the upstream token endpoint (holding
	// connection A's refresh lock).
	<-enteredA

	// While connection A holds its refresh lock:
	// 1. Connection B (distinct key) must refresh immediately without blocking.
	sessB, err := env.svc.OpenSession(env.ctx, settings, rowB)
	if err != nil {
		close(releaseA)
		wg.Wait()
		t.Fatalf("distinct connection B OpenSession failed while A held lock: %v", err)
	}
	if sessB.Credential.AccessToken != "access-2" || sessB.Credential.RefreshToken != "refresh-2" {
		close(releaseA)
		wg.Wait()
		t.Fatalf("connection B credential = %+v, want access-2 / refresh-2", sessB.Credential)
	}

	// 2. A canceled context on connection A must stop waiting immediately.
	canceledCtx, cancelNow := context.WithCancel(env.ctx)
	cancelNow()
	if _, err := env.svc.OpenSession(canceledCtx, settings, rowA); !errors.Is(err, context.Canceled) {
		close(releaseA)
		wg.Wait()
		t.Fatalf("OpenSession with canceled ctx = %v, want context.Canceled", err)
	}

	// 3. A waiter already blocked inside LockRefresh's select must wake and
	// return context.Canceled when its context is canceled. sessWaiter.Do's
	// attempt returns ErrUnauthorized directly without touching waiterCtx, so
	// the first waiterCtx.Done() call comes from LockRefresh's select.
	rawWaiterCtx, cancelWaiter := context.WithCancel(env.ctx)
	waiterCtx := &doneObservedContext{
		Context:  rawWaiterCtx,
		observed: make(chan struct{}),
	}
	waiterErr := make(chan error, 1)
	go func() {
		waiterErr <- sessWaiter.Do(waiterCtx, func(*providersync.DAVClient) error {
			return providersync.ErrUnauthorized
		})
	}()
	<-waiterCtx.observed
	cancelWaiter()
	if err := <-waiterErr; !errors.Is(err, context.Canceled) {
		close(releaseA)
		wg.Wait()
		t.Fatalf("canceled waiter err = %v, want context.Canceled", err)
	}

	// Release the in-flight refresh and wait for all concurrent callers.
	close(releaseA)
	wg.Wait()

	freshRowA, err := env.store.Queries().GetDAVConnection(env.ctx, sqlcgen.GetDAVConnectionParams{
		WorkspaceID: env.workspaceID,
		ID:          rowA.ID,
	})
	if err != nil {
		t.Fatalf("GetDAVConnection(A): %v", err)
	}
	if freshRowA.State == syncconn.StateReauthorize {
		t.Fatalf("connection A entered reauthorization_required: %q", freshRowA.Detail)
	}
	for i, r := range results {
		if r.err != nil {
			t.Fatalf("caller %d OpenSession failed: %v", i+1, r.err)
		}
		if r.sess.Credential.AccessToken != "access-2" || r.sess.Credential.RefreshToken != "refresh-2" {
			t.Fatalf("caller %d credential = %+v, want access-2 / refresh-2", i+1, r.sess.Credential)
		}
		if r.sess.Cipher != freshRowA.CredentialCipher {
			t.Fatalf("caller %d cipher mismatch: got %q, want %q", i+1, r.sess.Cipher, freshRowA.CredentialCipher)
		}
	}

	refreshesA, invalidA := endpointA.counts()
	if refreshesA != 1 || invalidA != 0 {
		t.Fatalf("connection A upstream refreshes = %d, invalid_grants = %d; want 1 and 0", refreshesA, invalidA)
	}
	refreshesB, invalidB := endpointB.counts()
	if refreshesB != 1 || invalidB != 0 {
		t.Fatalf("connection B upstream refreshes = %d, invalid_grants = %d; want 1 and 0", refreshesB, invalidB)
	}

	// Verify the rotated refresh token was persisted to SQLite.
	storedA, err := env.svc.OpenCredential(env.ctx, freshRowA.UserID, freshRowA.ID, syncconn.CredentialPurpose, freshRowA.CredentialCipher)
	if err != nil {
		t.Fatalf("OpenCredential(A): %v", err)
	}
	if storedA.AccessToken != "access-2" || storedA.RefreshToken != "refresh-2" {
		t.Fatalf("stored credential A = %+v, want access-2 / refresh-2", storedA)
	}

	// Advance past the renewed token's expiry and verify the persisted rotated
	// refresh token ("refresh-2") rotates cleanly to "access-3" / "refresh-3".
	env.clk.Advance(time.Hour)
	sessA3, err := env.svc.OpenSession(env.ctx, settings, freshRowA)
	if err != nil {
		t.Fatalf("subsequent OpenSession after expiry failed: %v", err)
	}
	if sessA3.Credential.AccessToken != "access-3" || sessA3.Credential.RefreshToken != "refresh-3" {
		t.Fatalf("subsequent credential = %+v, want access-3 / refresh-3", sessA3.Credential)
	}
	refreshesA, invalidA = endpointA.counts()
	if refreshesA != 2 || invalidA != 0 {
		t.Fatalf("after second expiry: refreshes = %d, invalid_grants = %d; want 2 and 0", refreshesA, invalidA)
	}
}

// TestSyncConnConcurrentReactive401OAuthRefreshSerializes verifies that when
// two active Sessions for the same Sync Connection concurrently receive HTTP
// 401 on an early-revoked access token, Session.Do serializes the reactive
// refresh via provideroauth's refresh lock so only one upstream token refresh
// occurs and both callers retry and succeed with the renewed token.
func TestSyncConnConcurrentReactive401OAuthRefreshSerializes(t *testing.T) {
	t.Parallel()

	endpoint := &rotatingOAuthEndpoint{
		accessToken:  "access-1",
		refreshToken: "refresh-1",
	}

	// Simulate early revocation: the DAV server rejects access-1 with 401 and
	// only accepts the refreshed access-2. Synchronize both initial 401
	// responses with a barrier so both callers enter retry/renew concurrently.
	var davMu sync.Mutex
	unauthorizedCount := 0
	bothSaw401 := make(chan struct{})
	successTokens := make([]string, 0, 2)

	davHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		wantBearer := "Bearer " + endpoint.currentAccess()
		if r.Header.Get("Authorization") != wantBearer || endpoint.currentAccess() == "access-1" {
			davMu.Lock()
			unauthorizedCount++
			if unauthorizedCount == 2 {
				close(bothSaw401)
			}
			davMu.Unlock()
			select {
			case <-bothSaw401:
			case <-r.Context().Done():
				return
			}
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		davMu.Lock()
		successTokens = append(successTokens, r.Header.Get("Authorization"))
		davMu.Unlock()
		w.Header().Set("Content-Type", "application/xml; charset=utf-8")
		w.WriteHeader(http.StatusMultiStatus)
		_, _ = fmt.Fprint(w, `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:response>
    <d:href>/dav/calendars/work/</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
        <d:displayname>Work</d:displayname>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`)
	})

	env := newRefreshTestEnv(t, map[string]http.Handler{
		testOAuthHost: endpoint,
		testDAVHost:   davHandler,
	})

	initial := syncconn.Credential{
		AccessToken:  "access-1",
		RefreshToken: "refresh-1",
		TokenType:    "Bearer",
		Expiry:       env.clk.Now().Add(time.Hour),
		Scope:        "dav",
	}
	row, settings := seedOAuthDAVConnection(t, env, "ReactiveConn", "/token", initial)

	// Open two sessions while access-1 is still unexpired (no proactive refresh).
	sess1, err := env.svc.OpenSession(env.ctx, settings, row)
	if err != nil {
		t.Fatalf("OpenSession 1: %v", err)
	}
	sess2, err := env.svc.OpenSession(env.ctx, settings, row)
	if err != nil {
		t.Fatalf("OpenSession 2: %v", err)
	}
	if r, _ := endpoint.counts(); r != 0 {
		t.Fatalf("expected 0 refreshes before 401, got %d", r)
	}

	homeURL := sess1.Server.ResolveReference(sess1.Server)
	homeURL.Path = "/dav/calendars/"

	var wg sync.WaitGroup
	errs := make([]error, 2)
	for i, sess := range []*syncconn.Session{sess1, sess2} {
		wg.Go(func() {
			errs[i] = sess.Do(env.ctx, func(client *providersync.DAVClient) error {
				cals, err := client.Calendars(env.ctx, homeURL)
				if err != nil {
					return err
				}
				if len(cals) != 1 || cals[0].Name != "Work" {
					return fmt.Errorf("unexpected calendars: %+v", cals)
				}
				return nil
			})
		})
	}
	wg.Wait()

	for i, err := range errs {
		if err != nil {
			t.Fatalf("session %d Do failed after concurrent 401: %v", i+1, err)
		}
	}

	refreshes, invalidGrants := endpoint.counts()
	if refreshes != 1 || invalidGrants != 0 {
		t.Fatalf("upstream refreshes = %d, invalid_grants = %d; want 1 and 0", refreshes, invalidGrants)
	}

	davMu.Lock()
	gotTokens := append([]string(nil), successTokens...)
	davMu.Unlock()
	if len(gotTokens) != 2 || gotTokens[0] != "Bearer access-2" || gotTokens[1] != "Bearer access-2" {
		t.Fatalf("successful DAV requests used %q, want two Bearer access-2", gotTokens)
	}

	freshRow, err := env.store.Queries().GetDAVConnection(env.ctx, sqlcgen.GetDAVConnectionParams{
		WorkspaceID: env.workspaceID,
		ID:          row.ID,
	})
	if err != nil {
		t.Fatalf("GetDAVConnection: %v", err)
	}
	stored, err := env.svc.OpenCredential(env.ctx, freshRow.UserID, freshRow.ID, syncconn.CredentialPurpose, freshRow.CredentialCipher)
	if err != nil {
		t.Fatalf("OpenCredential: %v", err)
	}
	if stored.AccessToken != "access-2" || stored.RefreshToken != "refresh-2" {
		t.Fatalf("stored credential = %+v, want access-2 / refresh-2", stored)
	}
	for i, sess := range []*syncconn.Session{sess1, sess2} {
		if sess.Credential.AccessToken != "access-2" || sess.Credential.RefreshToken != "refresh-2" {
			t.Fatalf("session %d credential = %+v, want access-2 / refresh-2", i+1, sess.Credential)
		}
		if sess.Cipher != freshRow.CredentialCipher {
			t.Fatalf("session %d cipher = %q, want %q", i+1, sess.Cipher, freshRow.CredentialCipher)
		}
	}
}

// TestSyncConnRefreshPersistsRotatedTokenWhenCallerCancelsMidFlight verifies
// that once an upstream refresh request is in flight against a rotating
// provider, canceling the caller's context does not abort persisting the newly
// issued refresh token.
func TestSyncConnRefreshPersistsRotatedTokenWhenCallerCancelsMidFlight(t *testing.T) {
	t.Parallel()

	inFlight := make(chan struct{})
	release := make(chan struct{})
	endpoint := &rotatingOAuthEndpoint{
		accessToken:  "access-1",
		refreshToken: "refresh-1",
		onRefresh: func(seq int) {
			if seq == 1 {
				close(inFlight)
				<-release
			}
		},
	}

	env := newRefreshTestEnv(t, map[string]http.Handler{
		testOAuthHost: endpoint,
	})

	initial := syncconn.Credential{
		AccessToken:  "access-1",
		RefreshToken: "refresh-1",
		TokenType:    "Bearer",
		Expiry:       env.clk.Now().Add(time.Hour),
		Scope:        "dav",
	}
	row, settings := seedOAuthDAVConnection(t, env, "CancelMidFlight", "/token", initial)
	env.clk.Advance(time.Hour)

	callerCtx, cancelCaller := context.WithCancel(env.ctx)
	done := make(chan error, 1)
	go func() {
		_, err := env.svc.OpenSession(callerCtx, settings, row)
		done <- err
	}()

	// Wait until the upstream provider has received the refresh request, cancel
	// the caller, then let the provider answer with the rotated refresh token.
	<-inFlight
	cancelCaller()
	close(release)

	if err := <-done; err != nil {
		t.Fatalf("OpenSession after mid-flight cancel failed: %v", err)
	}

	freshRow, err := env.store.Queries().GetDAVConnection(env.ctx, sqlcgen.GetDAVConnectionParams{
		WorkspaceID: env.workspaceID,
		ID:          row.ID,
	})
	if err != nil {
		t.Fatalf("GetDAVConnection: %v", err)
	}
	stored, err := env.svc.OpenCredential(env.ctx, freshRow.UserID, freshRow.ID, syncconn.CredentialPurpose, freshRow.CredentialCipher)
	if err != nil {
		t.Fatalf("OpenCredential: %v", err)
	}
	if stored.AccessToken != "access-2" || stored.RefreshToken != "refresh-2" {
		t.Fatalf("stored credential = %+v, want access-2 / refresh-2", stored)
	}

	// A new caller using a fresh context adopts the persisted access-2 without
	// making another upstream request.
	sess, err := env.svc.OpenSession(env.ctx, settings, row)
	if err != nil {
		t.Fatalf("subsequent OpenSession with stale row failed: %v", err)
	}
	if sess.Credential.AccessToken != "access-2" || sess.Credential.RefreshToken != "refresh-2" {
		t.Fatalf("adopted credential = %+v, want access-2 / refresh-2", sess.Credential)
	}
	if refreshes, invalid := endpoint.counts(); refreshes != 1 || invalid != 0 {
		t.Fatalf("upstream refreshes = %d, invalid_grants = %d; want 1 and 0", refreshes, invalid)
	}
}

// TestSyncConnDisconnectSerializesWithInFlightRefresh verifies that
// DisconnectConnection waits for an in-flight OAuth token refresh on the same
// connection before snapshotting credentials and deleting the row, so
// post-delete Google webhook channel cleanup reuses the freshly persisted token
// instead of racing and issuing a second refresh (which would also fail with
// invalid_grant against a rotating provider).
func TestSyncConnDisconnectSerializesWithInFlightRefresh(t *testing.T) {
	t.Parallel()

	inFlight := make(chan struct{})
	release := make(chan struct{})
	endpoint := &rotatingOAuthEndpoint{
		accessToken:  "access-1",
		refreshToken: "refresh-1",
		onRefresh: func(seq int) {
			if seq == 1 {
				close(inFlight)
				<-release
			}
		},
	}

	var stopMu sync.Mutex
	var stopped []struct {
		auth, id, resourceID string
	}
	googleHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/calendar/v3/channels/stop" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+endpoint.currentAccess() {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		var payload struct {
			ID         string `json:"id"`
			ResourceID string `json:"resourceId"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		stopMu.Lock()
		stopped = append(stopped, struct{ auth, id, resourceID string }{
			auth:       r.Header.Get("Authorization"),
			id:         payload.ID,
			resourceID: payload.ResourceID,
		})
		stopMu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	})

	env := newRefreshTestEnv(t, map[string]http.Handler{
		testOAuthHost: endpoint,
		testDAVHost:   googleHandler,
	})

	secret := "secret-google"
	app, err := env.oauth.CreateApplication(env.ctx, env.admin, provideroauth.ApplicationInput{
		Provider:         providersync.ProviderGoogle,
		Name:             "Google",
		ServerURL:        "https://" + testDAVHost + "/calendar/v3/",
		AuthorizationURL: "https://" + testOAuthHost + "/authorize",
		TokenURL:         "https://" + testOAuthHost + "/token",
		ClientID:         "client-google",
		ClientSecret:     &secret,
		Scopes:           providersync.GoogleCalendarScope,
	})
	if err != nil {
		t.Fatalf("CreateApplication: %v", err)
	}

	connID := id.MustNew(id.PrefixSyncConnection)
	initial := syncconn.Credential{
		AccessToken:  "access-1",
		RefreshToken: "refresh-1",
		TokenType:    "Bearer",
		Expiry:       env.clk.Now().Add(time.Hour),
		Scope:        providersync.GoogleCalendarScope,
	}
	cipher, err := env.svc.SealCredential(env.ctx, env.userID, connID, syncconn.CredentialPurpose, initial)
	if err != nil {
		t.Fatalf("SealCredential: %v", err)
	}
	if err := env.store.WriteTx(env.ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := q.CreateSyncConnection(ctx, sqlcgen.CreateSyncConnectionParams{
			ID:          connID,
			WorkspaceID: env.workspaceID,
			Kind:        syncconn.KindGoogle,
		}); err != nil {
			return err
		}
		if err := q.CreateDAVConnection(ctx, sqlcgen.CreateDAVConnectionParams{
			ConnectionID:       connID,
			Provider:           providersync.ProviderGoogle,
			AccountLabel:       "alice@example.test",
			ServerUrl:          "https://" + testDAVHost + "/calendar/v3/",
			Origin:             "https://" + testDAVHost,
			AuthKind:           syncconn.AuthOAuth,
			OauthApplicationID: sql.NullString{String: app.ID, Valid: true},
			CredentialCipher:   cipher,
		}); err != nil {
			return err
		}
		return q.InsertGoogleChannel(ctx, sqlcgen.InsertGoogleChannelParams{
			ID:           "chan-1",
			WorkspaceID:  env.workspaceID,
			ConnectionID: connID,
			CalendarHref: "https://" + testDAVHost + "/calendar/v3/calendars/primary",
			State:        "active",
			TokenHash:    "hash-1",
			ResourceID:   "res-1",
			Address:      testPublicURL + syncconn.GoogleWebhookPath,
			ExpiresAt:    db.FormatTime(env.clk.Now().Add(7 * 24 * time.Hour)),
		})
	}); err != nil {
		t.Fatalf("seed Google connection: %v", err)
	}

	row, err := env.store.Queries().GetDAVConnection(env.ctx, sqlcgen.GetDAVConnectionParams{
		WorkspaceID: env.workspaceID,
		ID:          connID,
	})
	if err != nil {
		t.Fatalf("GetDAVConnection: %v", err)
	}
	settings, err := env.store.Queries().GetSyncProviderSettings(env.ctx)
	if err != nil {
		t.Fatalf("GetSyncProviderSettings: %v", err)
	}

	// Expire access-1 so a concurrent sync job triggers a token refresh.
	env.clk.Advance(2 * time.Hour)

	openDone := make(chan error, 1)
	go func() {
		_, err := env.svc.OpenSession(env.ctx, settings, row)
		openDone <- err
	}()
	<-inFlight

	disconnectWaiting := make(chan struct{})
	disconnectCtx := &doneObservedContext{Context: env.ctx, observed: disconnectWaiting}
	disconnectDone := make(chan error, 1)
	go func() {
		disconnectDone <- env.svc.DisconnectConnection(disconnectCtx, env.principal, connID, 0, 0, true)
	}()

	// Wait until DisconnectConnection is blocked on the connection's refresh
	// lock, then release the in-flight refresh.
	<-disconnectWaiting
	select {
	case err := <-disconnectDone:
		t.Fatalf("DisconnectConnection finished before in-flight refresh completed: %v", err)
	default:
	}
	close(release)

	if err := <-openDone; err != nil {
		t.Fatalf("OpenSession failed: %v", err)
	}
	if err := <-disconnectDone; err != nil {
		t.Fatalf("DisconnectConnection failed: %v", err)
	}

	if refreshes, invalid := endpoint.counts(); refreshes != 1 || invalid != 0 {
		t.Fatalf("upstream refreshes = %d, invalid_grants = %d; want 1 and 0", refreshes, invalid)
	}
	stopMu.Lock()
	gotStopped := append([]struct{ auth, id, resourceID string }(nil), stopped...)
	stopMu.Unlock()
	if len(gotStopped) != 1 || gotStopped[0].auth != "Bearer access-2" || gotStopped[0].id != "chan-1" || gotStopped[0].resourceID != "res-1" {
		t.Fatalf("channels.stop calls = %+v, want one call for chan-1/res-1 with Bearer access-2", gotStopped)
	}
	if _, err := env.store.Queries().GetDAVConnection(env.ctx, sqlcgen.GetDAVConnectionParams{
		WorkspaceID: env.workspaceID,
		ID:          connID,
	}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("GetDAVConnection after disconnect = %v, want sql.ErrNoRows", err)
	}
}

package dav_test

import (
	"bytes"
	"context"
	"crypto/tls"
	"database/sql"
	"encoding/xml"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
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
	"github.com/tumbleweedlabs/outpost/internal/dav"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

type calOutboxCall struct {
	op         string
	calendarID string
	eventID    string
}

type recordingCalOutbox struct {
	mu    sync.Mutex
	calls []calOutboxCall
}

func (o *recordingCalOutbox) OnEventUpsertTx(_ context.Context, _ *sqlcgen.Queries, ev sqlcgen.CalendarEvent) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.calls = append(o.calls, calOutboxCall{op: "upsert", calendarID: ev.CalendarID, eventID: ev.ID})
	return nil
}

func (o *recordingCalOutbox) OnEventDeleteTx(_ context.Context, _ *sqlcgen.Queries, ev sqlcgen.CalendarEvent) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.calls = append(o.calls, calOutboxCall{op: "delete", calendarID: ev.CalendarID, eventID: ev.ID})
	return nil
}

func (o *recordingCalOutbox) EventSyncStateTx(_ context.Context, _ *sqlcgen.Queries, _, _ string) (string, string, error) {
	return "", "", nil
}

func (o *recordingCalOutbox) HasPendingEventDeleteTx(_ context.Context, _ *sqlcgen.Queries, _, _, _ string) (bool, error) {
	return false, nil
}

func (o *recordingCalOutbox) snapshot() []calOutboxCall {
	o.mu.Lock()
	defer o.mu.Unlock()
	return append([]calOutboxCall(nil), o.calls...)
}

type recordingCalMailer struct {
	mu          sync.Mutex
	senderCalls int
	orgMsgs     []calendar.OrganizerMessage
}

func (m *recordingCalMailer) SenderTx(_ context.Context, _ *sqlcgen.Queries, _, _, identityID string) (calendar.InvitationSender, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.senderCalls++
	return calendar.InvitationSender{
		IdentityID: identityID,
		AccountID:  "mac_test",
		From:       calendar.Party{Name: "Alice", Address: "alice@example.com"},
	}, nil
}

func (m *recordingCalMailer) QueueOrganizerMessageTx(_ context.Context, _ *sqlcgen.Queries, msg calendar.OrganizerMessage) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.orgMsgs = append(m.orgMsgs, msg)
	return nil
}

func (m *recordingCalMailer) QueueInvitationReplyTx(_ context.Context, _ *sqlcgen.Queries, _ calendar.InvitationReplyMessage) error {
	return nil
}

func (m *recordingCalMailer) stats() (senderCalls, orgCount int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.senderCalls, len(m.orgMsgs)
}

type noopFeedFetcher struct{}

func (noopFeedFetcher) FetchFeed(_ context.Context, _ outbound.Policy, _ *url.URL, _ calendar.FeedValidators) (calendar.Feed, error) {
	return calendar.Feed{}, errors.New("unused in dav tests")
}

type contactsOutboxCall struct {
	op         string
	bookID     string
	resourceID string
}

type recordingContactsOutbox struct {
	mu    sync.Mutex
	calls []contactsOutboxCall
}

func (o *recordingContactsOutbox) OnContactUpsertTx(_ context.Context, _ *sqlcgen.Queries, c sqlcgen.Contact) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.calls = append(o.calls, contactsOutboxCall{op: "contact_upsert", bookID: c.AddressBookID, resourceID: c.ID})
	return nil
}

func (o *recordingContactsOutbox) OnContactDeleteTx(_ context.Context, _ *sqlcgen.Queries, c sqlcgen.Contact) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.calls = append(o.calls, contactsOutboxCall{op: "contact_delete", bookID: c.AddressBookID, resourceID: c.ID})
	return nil
}

func (o *recordingContactsOutbox) HasPendingContactDeleteTx(context.Context, *sqlcgen.Queries, string, string, string) (bool, error) {
	return false, nil
}

func (o *recordingContactsOutbox) OnGroupUpsertTx(_ context.Context, _ *sqlcgen.Queries, g sqlcgen.ContactGroup) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.calls = append(o.calls, contactsOutboxCall{op: "group_upsert", bookID: g.AddressBookID, resourceID: g.ID})
	return nil
}

func (o *recordingContactsOutbox) OnGroupDeleteTx(_ context.Context, _ *sqlcgen.Queries, g sqlcgen.ContactGroup) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.calls = append(o.calls, contactsOutboxCall{op: "group_delete", bookID: g.AddressBookID, resourceID: g.ID})
	return nil
}

func (o *recordingContactsOutbox) snapshot() []contactsOutboxCall {
	o.mu.Lock()
	defer o.mu.Unlock()
	return append([]contactsOutboxCall(nil), o.calls...)
}

type noopContactsJobs struct{}

func (noopContactsJobs) EnqueueImportTx(_ context.Context, _ *sqlcgen.Queries, _, _ string, _ []byte) (string, error) {
	return id.New(id.PrefixJob)
}

func (noopContactsJobs) RegisterImportJob(_ string, _ func(ctx context.Context, run contacts.ImportJobRun) error) error {
	return nil
}

type fakeAuthenticator struct {
	mu        sync.Mutex
	passwords map[string]dav.Credential // "user:pass" -> cred
	bearers   map[string]*authctx.Principal
	handles   map[string]string // "userID|wsID" -> handle
	pwWriteOK map[string]bool   // appPasswordID -> canWrite (absent => revoked/unauthenticated)
	bearerOK  map[string]bool   // tokenID -> still valid
}

func newFakeAuthenticator() *fakeAuthenticator {
	return &fakeAuthenticator{
		passwords: map[string]dav.Credential{},
		bearers:   map[string]*authctx.Principal{},
		handles:   map[string]string{},
		pwWriteOK: map[string]bool{},
		bearerOK:  map[string]bool{},
	}
}

func (a *fakeAuthenticator) VerifyPassword(_ context.Context, identifier, password string) (dav.Credential, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	cred, ok := a.passwords[identifier+":"+password]
	if !ok {
		return dav.Credential{}, authctx.ErrUnauthenticated
	}
	return cred, nil
}

func (a *fakeAuthenticator) AuthenticateBearer(_ context.Context, r *http.Request) (*authctx.Principal, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	raw := r.Header.Get("Authorization")
	token, ok := strings.CutPrefix(raw, "Bearer ")
	if !ok {
		return nil, authctx.ErrUnauthenticated
	}
	p, ok := a.bearers[token]
	if !ok {
		return nil, authctx.ErrUnauthenticated
	}
	return p, nil
}

func (a *fakeAuthenticator) DAVHandle(_ context.Context, userID, workspaceID string) (string, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	h, ok := a.handles[userID+"|"+workspaceID]
	if !ok {
		return "", sql.ErrNoRows
	}
	return h, nil
}

func (a *fakeAuthenticator) AuthorizePasswordWriteTx(_ context.Context, _ *sqlcgen.Queries, cred dav.Credential) (bool, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	canWrite, ok := a.pwWriteOK[cred.AppPasswordID]
	if !ok {
		return false, authctx.ErrUnauthenticated
	}
	return canWrite, nil
}

func (a *fakeAuthenticator) AuthorizeBearerWriteTx(_ context.Context, _ *sqlcgen.Queries, p *authctx.Principal) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	if !a.bearerOK[p.TokenID] {
		return authctx.ErrUnauthenticated
	}
	return nil
}

type davHarness struct {
	store          *db.Store
	clk            *clock.FakeClock
	auth           *fakeAuthenticator
	calOutbox      *recordingCalOutbox
	calMailer      *recordingCalMailer
	contactsOutbox *recordingContactsOutbox
	calSvc         *calendar.Service
	contactsSvc    *contacts.Service
	handler        *dav.Handler
	userID         string
	workspaceID    string
	handle         string
	calendarSlug   string
	calendarID     string
	bookSlug       string
	bookID         string

	mu      sync.Mutex
	changes []wsync.Change
}

func newDAVHarness(t *testing.T) *davHarness {
	t.Helper()
	return newDAVHarnessWithOptions(t, nil, nil)
}

func newDAVHarnessWithOptions(t *testing.T, logger *slog.Logger, virtualPrefs dav.VirtualCalendarPreferencesFunc) *davHarness {
	t.Helper()
	ctx := t.Context()
	clk := clock.NewFake(time.Date(2027, 5, 1, 10, 0, 0, 0, time.UTC))
	dir := t.TempDir()
	store := dbtest.Open(t, db.OpenOptions{DataDir: dir, Clock: clk})

	ring, err := crypto.LoadKeyRingWithAutoGenerate("", "", dir, true)
	if err != nil {
		t.Fatalf("load keyring: %v", err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatalf("new crypto service: %v", err)
	}
	t.Cleanup(cryptoSvc.Close)
	if err := cryptoSvc.EnsureInstanceDEK(ctx); err != nil {
		t.Fatalf("ensure instance DEK: %v", err)
	}

	jobsMgr, err := jobs.NewManager(jobs.Options{Store: store, Clock: clk})
	if err != nil {
		t.Fatalf("new jobs manager: %v", err)
	}

	h := &davHarness{
		store:          store,
		clk:            clk,
		auth:           newFakeAuthenticator(),
		calOutbox:      &recordingCalOutbox{},
		calMailer:      &recordingCalMailer{},
		contactsOutbox: &recordingContactsOutbox{},
		handle:         "alice",
	}

	recordChange := func(ch wsync.Change) {
		h.mu.Lock()
		h.changes = append(h.changes, ch)
		h.mu.Unlock()
	}

	h.calSvc, err = calendar.NewService(calendar.Options{
		Store:             store,
		Crypto:            cryptoSvc,
		Jobs:              jobsMgr,
		Clock:             clk,
		AuthorizeMutation: func(context.Context, *sqlcgen.Queries, *authctx.Principal, bool, bool) error { return nil },
		ProviderOutbox:    h.calOutbox,
		InvitationMailer:  h.calMailer,
		FeedFetcher:       noopFeedFetcher{},
		OnWorkspaceChange: recordChange,
		OnSyncStatus:      func(string, string, string, string) {},
		OnSyncActivity:    func(int64, int64) {},
	})
	if err != nil {
		t.Fatalf("new calendar service: %v", err)
	}

	h.contactsSvc, err = contacts.NewService(contacts.Options{
		Store:             store,
		Jobs:              noopContactsJobs{},
		Clock:             clk,
		AuthorizeMutation: func(context.Context, *sqlcgen.Queries, *authctx.Principal, bool, bool) error { return nil },
		ProviderOutbox:    h.contactsOutbox,
		OnWorkspaceChange: recordChange,
	})
	if err != nil {
		t.Fatalf("new contacts service: %v", err)
	}

	h.handler, err = dav.NewHandler(dav.Options{
		Store:                      store,
		Auth:                       h.auth,
		Calendar:                   h.calSvc,
		Contacts:                   h.contactsSvc,
		VirtualCalendarPreferences: virtualPrefs,
		Logger:                     logger,
	})
	if err != nil {
		t.Fatalf("new dav handler: %v", err)
	}

	h.userID = id.MustNew(id.PrefixUser)
	h.workspaceID = "ws_" + strings.TrimPrefix(h.userID, "usr_")
	nowStr := db.FormatTime(clk.Now())
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID:           h.userID,
			Email:        "alice@example.com",
			Username:     "alice",
			DisplayName:  "Alice",
			PasswordHash: sql.NullString{String: "hash", Valid: true},
			IsAdmin:      1,
			Status:       "active",
			StorageSlug:  "alice",
			CreatedAt:    nowStr,
			UpdatedAt:    nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID:        h.workspaceID,
			UserID:    h.userID,
			CreatedAt: nowStr,
		}); err != nil {
			return err
		}
		cal, err := h.calSvc.CreateCalendarTx(ctx, q, h.workspaceID, "Personal", "#3b82f6")
		if err != nil {
			return err
		}
		h.calendarID = cal.ID
		h.calendarSlug = cal.Slug
		book, err := h.contactsSvc.CreateAddressBookTx(ctx, q, contacts.OriginUser(h.userID), h.workspaceID, id.MustNew(id.PrefixAddressBook), "Personal")
		if err != nil {
			return err
		}
		h.bookID = book.ID
		h.bookSlug = book.Slug
		return nil
	}); err != nil {
		t.Fatalf("seed workspace: %v", err)
	}

	h.auth.handles[h.userID+"|"+h.workspaceID] = h.handle
	rwCred := dav.Credential{AppPasswordID: "ap_rw", UserID: h.userID, WorkspaceID: h.workspaceID, CanWrite: true}
	roCred := dav.Credential{AppPasswordID: "ap_ro", UserID: h.userID, WorkspaceID: h.workspaceID, CanWrite: false}
	h.auth.passwords["alice:rw-pass"] = rwCred
	h.auth.pwWriteOK["ap_rw"] = true
	h.auth.passwords["alice:ro-pass"] = roCred
	h.auth.pwWriteOK["ap_ro"] = false

	h.auth.bearers["tok-dav"] = &authctx.Principal{
		UserID:      h.userID,
		WorkspaceID: h.workspaceID,
		TokenID:     "tok_dav",
		AuthKind:    authctx.AuthKindOAuthBearer,
		Scopes:      []string{dav.ScopeDAV},
	}
	h.auth.bearerOK["tok_dav"] = true
	h.auth.bearers["tok-nodav"] = &authctx.Principal{
		UserID:      h.userID,
		WorkspaceID: h.workspaceID,
		TokenID:     "tok_nodav",
		AuthKind:    authctx.AuthKindOAuthBearer,
		Scopes:      []string{"read"},
	}
	h.auth.bearers["tok-session"] = &authctx.Principal{
		UserID:      h.userID,
		WorkspaceID: h.workspaceID,
		TokenID:     "tok_sess",
		AuthKind:    authctx.AuthKindSession,
		Scopes:      []string{dav.ScopeDAV},
	}
	return h
}

func (h *davHarness) do(t *testing.T, method, path, body string, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, "https://outpost.example"+path, strings.NewReader(body))
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.handler.ServeHTTP(rec, req)
	return rec
}

func (h *davHarness) doBasic(t *testing.T, method, path, password, body string, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, "https://outpost.example"+path, strings.NewReader(body))
	req.SetBasicAuth("alice", password)
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.handler.ServeHTTP(rec, req)
	return rec
}

func (h *davHarness) changesSnapshot() []wsync.Change {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]wsync.Change(nil), h.changes...)
}

func TestMiddlewareAndWellKnown(t *testing.T) {
	t.Parallel()

	nextCalled := false
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		nextCalled = true
		w.WriteHeader(http.StatusTeapot)
	})

	// Nil handler returns 503 for /dav/*, redirects .well-known, and passes other paths through.
	mw := dav.Middleware(func() *dav.Handler { return nil })(next)

	for _, wk := range []string{"/.well-known/caldav", "/.well-known/carddav"} {
		rec := httptest.NewRecorder()
		mw.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "https://outpost.example"+wk, nil))
		if rec.Code != http.StatusTemporaryRedirect {
			t.Fatalf("%s: got status %d, want 307", wk, rec.Code)
		}
		if loc := rec.Header().Get("Location"); loc != dav.RootPath {
			t.Fatalf("%s: got Location %q, want %q", wk, loc, dav.RootPath)
		}
		if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
			t.Fatalf("%s: got Cache-Control %q, want no-store", wk, cc)
		}
	}

	rec := httptest.NewRecorder()
	mw.ServeHTTP(rec, httptest.NewRequest(http.MethodOptions, "https://outpost.example/dav/", nil))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("nil handler OPTIONS /dav/: got %d, want 503", rec.Code)
	}
	if rec.Header().Get("DAV") == "" || rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("nil handler OPTIONS /dav/: missing DAV/security headers: %v", rec.Header())
	}

	rec = httptest.NewRecorder()
	mw.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "https://outpost.example/api/v1/meta", nil))
	if !nextCalled || rec.Code != http.StatusTeapot {
		t.Fatalf("non-DAV path should pass through to next handler")
	}
}

func TestDAVAuthenticationAndAuthorization(t *testing.T) {
	t.Parallel()
	h := newDAVHarness(t)
	calEventPath := dav.CalendarHomePath(h.handle) + h.calendarSlug + "/auth-check.ics"
	validICS := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Outpost//Test//EN\r\nBEGIN:VEVENT\r\nUID:auth-uid-1\r\nDTSTAMP:20270501T100000Z\r\nDTSTART:20270502T100000Z\r\nDTEND:20270502T110000Z\r\nSUMMARY:Auth Check\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"

	// Missing Authorization -> 401 with Basic + Bearer challenges.
	rec := h.do(t, "PROPFIND", dav.RootPath, "", map[string]string{"Depth": "0"})
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("missing auth: got %d, want 401", rec.Code)
	}
	challenges := rec.Header().Values("WWW-Authenticate")
	if len(challenges) != 2 || !strings.HasPrefix(challenges[0], "Basic ") || !strings.HasPrefix(challenges[1], "Bearer ") {
		t.Fatalf("missing auth challenges: got %v", challenges)
	}

	// Duplicate Authorization headers -> 401.
	req := httptest.NewRequest("PROPFIND", "https://outpost.example/dav/", nil)
	req.Header.Set("Depth", "0")
	req.Header.Add("Authorization", "Bearer tok-dav")
	req.Header.Add("Authorization", "Bearer tok-dav")
	rec = httptest.NewRecorder()
	h.handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("duplicate auth header: got %d, want 401", rec.Code)
	}

	// Invalid Bearer token -> 401 with invalid_token error.
	rec = h.do(t, "PROPFIND", dav.RootPath, "", map[string]string{
		"Depth":         "0",
		"Authorization": "Bearer wrong-token",
	})
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("invalid bearer: got %d, want 401", rec.Code)
	}
	if !strings.Contains(strings.Join(rec.Header().Values("WWW-Authenticate"), ";"), `error="invalid_token"`) {
		t.Fatalf("invalid bearer WWW-Authenticate missing invalid_token: %v", rec.Header().Values("WWW-Authenticate"))
	}

	// Non-Bearer session principal -> 401.
	rec = h.do(t, "PROPFIND", dav.RootPath, "", map[string]string{
		"Depth":         "0",
		"Authorization": "Bearer tok-session",
	})
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("session principal on DAV: got %d, want 401", rec.Code)
	}

	// OAuth Bearer missing dav scope -> 403 with insufficient_scope challenge.
	rec = h.do(t, "PROPFIND", dav.RootPath, "", map[string]string{
		"Depth":         "0",
		"Authorization": "Bearer tok-nodav",
	})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("missing dav scope: got %d, want 403", rec.Code)
	}
	if got := rec.Header().Get("WWW-Authenticate"); !strings.Contains(got, `error="insufficient_scope"`) || !strings.Contains(got, `scope="dav"`) {
		t.Fatalf("missing dav scope WWW-Authenticate: got %q", got)
	}

	// Read-only Basic App Password can PROPFIND, cannot PUT or PROPPATCH.
	rec = h.doBasic(t, "PROPFIND", dav.CalendarHomePath(h.handle), "ro-pass", "", map[string]string{"Depth": "1"})
	if rec.Code != http.StatusMultiStatus {
		t.Fatalf("ro PROPFIND: got %d, want 207", rec.Code)
	}
	rec = h.doBasic(t, http.MethodPut, calEventPath, "ro-pass", validICS, map[string]string{"Content-Type": "text/calendar"})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("ro PUT: got %d, want 403", rec.Code)
	}

	// OAuth Bearer with dav scope can PUT, and fails with 401 once revoked inside write tx.
	rec = h.do(t, http.MethodPut, calEventPath, validICS, map[string]string{
		"Authorization": "Bearer tok-dav",
		"Content-Type":  "text/calendar",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("bearer PUT create: got %d (%s), want 201", rec.Code, rec.Body.String())
	}
	etag := rec.Header().Get("ETag")
	h.auth.mu.Lock()
	h.auth.bearerOK["tok_dav"] = false
	h.auth.mu.Unlock()
	rec = h.do(t, http.MethodDelete, calEventPath, "", map[string]string{
		"Authorization": "Bearer tok-dav",
		"If-Match":      etag,
	})
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("revoked bearer DELETE: got %d, want 401", rec.Code)
	}

	// Basic password downgraded inside write tx -> 403.
	h.auth.mu.Lock()
	h.auth.pwWriteOK["ap_rw"] = false
	h.auth.mu.Unlock()
	rec = h.doBasic(t, http.MethodDelete, calEventPath, "rw-pass", "", map[string]string{"If-Match": etag})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("downgraded password DELETE: got %d, want 403", rec.Code)
	}
}

func TestCalDAVLifecycleAndOriginDAV(t *testing.T) {
	t.Parallel()
	h := newDAVHarness(t)
	calPath := dav.CalendarHomePath(h.handle) + h.calendarSlug + "/"
	evPath := calPath + "meeting.ics"

	// Depth infinity rejected with propfind-finite-depth.
	rec := h.doBasic(t, "PROPFIND", calPath, "rw-pass", "", map[string]string{"Depth": "infinity"})
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "propfind-finite-depth") {
		t.Fatalf("Depth infinity: got %d %s", rec.Code, rec.Body.String())
	}

	// PROPFIND Depth 1 on principal discovers both calendar-home-set and addressbook-home-set.
	rec = h.doBasic(t, "PROPFIND", dav.PrincipalPath(h.handle), "rw-pass", "", map[string]string{"Depth": "0"})
	if rec.Code != http.StatusMultiStatus {
		t.Fatalf("principal PROPFIND: got %d", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), dav.CalendarHomePath(h.handle)) || !strings.Contains(rec.Body.String(), dav.ContactsHomePath(h.handle)) {
		t.Fatalf("principal PROPFIND missing home sets: %s", rec.Body.String())
	}

	// PUT creates event with explicit OriginDAV (triggers provider outbox, does NOT email attendees).
	icsV1 := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Outpost//Test//EN\r\nBEGIN:VEVENT\r\nUID:meeting-1\r\nDTSTAMP:20270501T100000Z\r\nDTSTART:20270510T140000Z\r\nDTEND:20270510T150000Z\r\nORGANIZER:mailto:alice@example.com\r\nATTENDEE:mailto:bob@example.com\r\nSUMMARY:Design Review\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	rec = h.doBasic(t, http.MethodPut, evPath, "rw-pass", icsV1, map[string]string{"Content-Type": "text/calendar; charset=utf-8"})
	if rec.Code != http.StatusCreated {
		t.Fatalf("PUT create event: got %d (%s), want 201", rec.Code, rec.Body.String())
	}
	etag1 := rec.Header().Get("ETag")
	if etag1 == "" || rec.Header().Get("Location") != evPath {
		t.Fatalf("PUT create headers: ETag=%q Location=%q", etag1, rec.Header().Get("Location"))
	}
	if calls := h.calOutbox.snapshot(); len(calls) != 1 || calls[0].op != "upsert" {
		t.Fatalf("expected OriginDAV to trigger calendar provider outbox upsert, got %+v", calls)
	}
	if senderCalls, orgCount := h.calMailer.stats(); senderCalls != 0 || orgCount != 0 {
		t.Fatalf("expected OriginDAV to skip organizer mailer/versioning, got senderCalls=%d orgCount=%d", senderCalls, orgCount)
	}

	// Duplicate UID at a different member name -> 403 no-uid-conflict with existing href.
	rec = h.doBasic(t, http.MethodPut, calPath+"dup.ics", "rw-pass", icsV1, map[string]string{"Content-Type": "text/calendar"})
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "no-uid-conflict") || !strings.Contains(rec.Body.String(), evPath) {
		t.Fatalf("duplicate UID: got %d %s", rec.Code, rec.Body.String())
	}

	// Unsupported component VTODO -> 403 supported-calendar-component.
	vtodo := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Outpost//Test//EN\r\nBEGIN:VTODO\r\nUID:todo-1\r\nDTSTAMP:20270501T100000Z\r\nSUMMARY:Task\r\nEND:VTODO\r\nEND:VCALENDAR\r\n"
	rec = h.doBasic(t, http.MethodPut, calPath+"todo.ics", "rw-pass", vtodo, map[string]string{"Content-Type": "text/calendar"})
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "supported-calendar-component") {
		t.Fatalf("VTODO PUT: got %d %s", rec.Code, rec.Body.String())
	}

	// GET + If-None-Match -> 304; GET normal -> 200.
	rec = h.doBasic(t, http.MethodGet, evPath, "rw-pass", "", map[string]string{"If-None-Match": etag1})
	if rec.Code != http.StatusNotModified {
		t.Fatalf("GET If-None-Match: got %d, want 304", rec.Code)
	}
	rec = h.doBasic(t, http.MethodGet, evPath, "rw-pass", "", nil)
	if rec.Code != http.StatusOK || rec.Body.String() != icsV1 {
		t.Fatalf("GET event: status=%d body mismatch", rec.Code)
	}

	// PUT update: missing validator -> 428, stale If-Match -> 412, valid If-Match -> 204.
	icsV2 := strings.Replace(icsV1, "Design Review", "Architecture Review", 1)
	rec = h.doBasic(t, http.MethodPut, evPath, "rw-pass", icsV2, map[string]string{"Content-Type": "text/calendar"})
	if rec.Code != http.StatusPreconditionRequired {
		t.Fatalf("PUT without If-Match: got %d, want 428", rec.Code)
	}
	rec = h.doBasic(t, http.MethodPut, evPath, "rw-pass", icsV2, map[string]string{"Content-Type": "text/calendar", "If-Match": `"stale"`})
	if rec.Code != http.StatusPreconditionFailed {
		t.Fatalf("PUT stale If-Match: got %d, want 412", rec.Code)
	}
	rec = h.doBasic(t, http.MethodPut, evPath, "rw-pass", icsV2, map[string]string{"Content-Type": "text/calendar", "If-Match": etag1})
	if rec.Code != http.StatusNoContent {
		t.Fatalf("PUT valid If-Match: got %d (%s), want 204", rec.Code, rec.Body.String())
	}
	etag2 := rec.Header().Get("ETag")
	if etag2 == "" || etag2 == etag1 {
		t.Fatalf("expected updated ETag, got %q (was %q)", etag2, etag1)
	}

	// PROPPATCH updates displayname, calendar-color, calendar-order and records a Workspace change.
	// Also verify UpdateDAVCalendarPropertiesTx rejects a zero calendar.Origin.
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		cal, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: h.workspaceID, ID: h.calendarID})
		if err != nil {
			return err
		}
		return h.calSvc.UpdateDAVCalendarPropertiesTx(ctx, q, calendar.Origin{}, cal, calendar.DAVCalendarProperties{Name: "Bad"})
	}); !errors.Is(err, calendar.ErrInvalidOrigin) {
		t.Fatalf("UpdateDAVCalendarPropertiesTx zero origin: got %v, want ErrInvalidOrigin", err)
	}
	changesBefore := len(h.changesSnapshot())
	proppatch := `<?xml version="1.0" encoding="utf-8"?>
<D:propertyupdate xmlns:D="DAV:" xmlns:A="http://apple.com/ns/ical/">
  <D:set><D:prop>
    <D:displayname>Work Calendar</D:displayname>
    <A:calendar-color symbolic-color="green">#10B981FF</A:calendar-color>
    <A:calendar-order>3</A:calendar-order>
  </D:prop></D:set>
</D:propertyupdate>`
	rec = h.doBasic(t, "PROPPATCH", calPath, "rw-pass", proppatch, map[string]string{"Content-Type": "application/xml"})
	if rec.Code != http.StatusMultiStatus {
		t.Fatalf("PROPPATCH: got %d (%s), want 207", rec.Code, rec.Body.String())
	}
	if len(h.changesSnapshot()) <= changesBefore {
		t.Fatalf("PROPPATCH did not emit calendar workspace change")
	}

	// Atomic rollback when PROPPATCH mixes valid property with protected property.
	badPatch := `<?xml version="1.0" encoding="utf-8"?>
<D:propertyupdate xmlns:D="DAV:">
  <D:set><D:prop>
    <D:displayname>Should Roll Back</D:displayname>
    <D:getetag>"forged"</D:getetag>
  </D:prop></D:set>
</D:propertyupdate>`
	rec = h.doBasic(t, "PROPPATCH", calPath, "rw-pass", badPatch, map[string]string{"Content-Type": "application/xml"})
	if rec.Code != http.StatusMultiStatus || !strings.Contains(rec.Body.String(), "424 Failed Dependency") || !strings.Contains(rec.Body.String(), "cannot-modify-protected-property") {
		t.Fatalf("atomic PROPPATCH rejection: got %d %s", rec.Code, rec.Body.String())
	}

	// REPORT calendar-query with time-range matches May 10 event.
	queryBody := `<?xml version="1.0" encoding="utf-8"?>
<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop><D:getetag/><C:calendar-data/></D:prop>
  <C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"><C:time-range start="20270510T000000Z" end="20270511T000000Z"/></C:comp-filter></C:comp-filter></C:filter>
</C:calendar-query>`
	rec = h.doBasic(t, "REPORT", calPath, "rw-pass", queryBody, map[string]string{"Depth": "1", "Content-Type": "application/xml"})
	if rec.Code != http.StatusMultiStatus || !strings.Contains(rec.Body.String(), "Architecture Review") {
		t.Fatalf("calendar-query REPORT: got %d %s", rec.Code, rec.Body.String())
	}

	// REPORT calendar-multiget returns found + 404 missing in one 207 response.
	multigetBody := `<?xml version="1.0" encoding="utf-8"?>
<C:calendar-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop><D:getetag/></D:prop>
  <D:href>` + evPath + `</D:href>
  <D:href>` + calPath + `missing.ics</D:href>
</C:calendar-multiget>`
	rec = h.doBasic(t, "REPORT", calPath, "rw-pass", multigetBody, map[string]string{"Depth": "1", "Content-Type": "application/xml"})
	if rec.Code != http.StatusMultiStatus {
		t.Fatalf("calendar-multiget REPORT: got %d %s", rec.Code, rec.Body.String())
	}
	var mgMS dav.MultiStatus
	if err := xml.Unmarshal(rec.Body.Bytes(), &mgMS); err != nil {
		t.Fatalf("unmarshal calendar-multiget: %v", err)
	}
	if len(mgMS.Responses) != 2 || !strings.Contains(rec.Body.String(), strings.Trim(etag2, `"`)) || mgMS.Responses[1].Status != "HTTP/1.1 404 Not Found" {
		t.Fatalf("calendar-multiget unexpected: %+v (%s)", mgMS, rec.Body.String())
	}

	// REPORT sync-collection initial sync -> returns sync-token; DELETE event -> delta sync returns 404 tombstone.
	syncInit := `<?xml version="1.0" encoding="utf-8"?>
<D:sync-collection xmlns:D="DAV:"><D:sync-token/><D:sync-level>1</D:sync-level><D:prop><D:getetag/></D:prop></D:sync-collection>`
	rec = h.doBasic(t, "REPORT", calPath, "rw-pass", syncInit, map[string]string{"Depth": "0", "Content-Type": "application/xml"})
	if rec.Code != http.StatusMultiStatus {
		t.Fatalf("sync-collection init: got %d %s", rec.Code, rec.Body.String())
	}
	var ms dav.MultiStatus
	if err := xml.Unmarshal(rec.Body.Bytes(), &ms); err != nil {
		t.Fatalf("unmarshal sync-collection: %v", err)
	}
	if ms.SyncToken == "" || len(ms.Responses) != 1 {
		t.Fatalf("sync-collection init unexpected: token=%q responses=%d", ms.SyncToken, len(ms.Responses))
	}

	// DELETE using WebDAV If header.
	rec = h.doBasic(t, http.MethodDelete, evPath, "rw-pass", "", map[string]string{"If": "([" + etag2 + "])"})
	if rec.Code != http.StatusNoContent {
		t.Fatalf("DELETE with If header: got %d (%s), want 204", rec.Code, rec.Body.String())
	}
	if calls := h.calOutbox.snapshot(); len(calls) != 3 || calls[2].op != "delete" {
		t.Fatalf("expected OriginDAV delete outbox call, got %+v", calls)
	}

	// Delta sync-collection reports tombstone.
	syncDelta := `<?xml version="1.0" encoding="utf-8"?>
<D:sync-collection xmlns:D="DAV:"><D:sync-token>` + ms.SyncToken + `</D:sync-token><D:sync-level>1</D:sync-level><D:prop><D:getetag/></D:prop></D:sync-collection>`
	rec = h.doBasic(t, "REPORT", calPath, "rw-pass", syncDelta, map[string]string{"Depth": "0", "Content-Type": "application/xml"})
	if rec.Code != http.StatusMultiStatus || !strings.Contains(rec.Body.String(), "404 Not Found") {
		t.Fatalf("sync-collection delta: got %d %s", rec.Code, rec.Body.String())
	}

	// Invalid sync-token -> 403 valid-sync-token.
	badSync := `<?xml version="1.0" encoding="utf-8"?>
<D:sync-collection xmlns:D="DAV:"><D:sync-token>urn:outpost:caldav:sync:bogus:99</D:sync-token><D:sync-level>1</D:sync-level><D:prop><D:getetag/></D:prop></D:sync-collection>`
	rec = h.doBasic(t, "REPORT", calPath, "rw-pass", badSync, map[string]string{"Depth": "0", "Content-Type": "application/xml"})
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "valid-sync-token") {
		t.Fatalf("invalid sync-token: got %d %s", rec.Code, rec.Body.String())
	}
}

func TestCardDAVLifecycleAndOriginDAV(t *testing.T) {
	t.Parallel()
	h := newDAVHarness(t)
	bookPath := dav.ContactsHomePath(h.handle) + h.bookSlug + "/"
	personPath := bookPath + "ada.vcf"
	groupPath := bookPath + "engineers.vcf"

	// OPTIONS on address book and card.
	rec := h.doBasic(t, http.MethodOptions, personPath, "rw-pass", "", nil)
	if rec.Code != http.StatusNoContent || !strings.Contains(rec.Header().Get("Allow"), "PUT, DELETE") {
		t.Fatalf("CardDAV OPTIONS: status=%d allow=%q", rec.Code, rec.Header().Get("Allow"))
	}

	// PUT Contact card (vCard 4.0).
	personV1 := "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:ada-uid-1\r\nFN:Ada Lovelace\r\nEMAIL;TYPE=work:ada@example.com\r\nEND:VCARD\r\n"
	rec = h.doBasic(t, http.MethodPut, personPath, "rw-pass", personV1, map[string]string{"Content-Type": "text/vcard; charset=utf-8"})
	if rec.Code != http.StatusCreated {
		t.Fatalf("PUT contact: got %d (%s), want 201", rec.Code, rec.Body.String())
	}
	personETag1 := rec.Header().Get("ETag")
	if personETag1 == "" || rec.Header().Get("Location") != personPath {
		t.Fatalf("PUT contact headers: ETag=%q Location=%q", personETag1, rec.Header().Get("Location"))
	}

	// PUT Contact Group card referencing Ada.
	groupV1 := "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:eng-group-1\r\nKIND:group\r\nFN:Engineers\r\nMEMBER:urn:uuid:ada-uid-1\r\nEND:VCARD\r\n"
	rec = h.doBasic(t, http.MethodPut, groupPath, "rw-pass", groupV1, map[string]string{"Content-Type": "text/vcard"})
	if rec.Code != http.StatusCreated {
		t.Fatalf("PUT group: got %d (%s), want 201", rec.Code, rec.Body.String())
	}
	groupETag1 := rec.Header().Get("ETag")

	// Verify OriginDAV triggered Contacts provider outbox for both contact and group.
	if calls := h.contactsOutbox.snapshot(); len(calls) != 2 || calls[0].op != "contact_upsert" || calls[1].op != "group_upsert" {
		t.Fatalf("expected OriginDAV contacts outbox calls, got %+v", calls)
	}
	// Verify NormalizeUID linked MEMBER:urn:uuid:ada-uid-1 to UID:ada-uid-1.
	groupsPage, err := h.contactsSvc.ListContactGroups(t.Context(), h.workspaceID, h.bookID, "", 10)
	if err != nil || len(groupsPage.Items) != 1 || groupsPage.Items[0].MemberCount == nil || *groupsPage.Items[0].MemberCount != 1 {
		t.Fatalf("expected Engineers group to link opaque MEMBER:urn:uuid:ada-uid-1 (count=1), got %+v err=%v", groupsPage.Items, err)
	}

	// Duplicate UID rejected with no-uid-conflict + href.
	rec = h.doBasic(t, http.MethodPut, bookPath+"dup.vcf", "rw-pass", personV1, map[string]string{"Content-Type": "text/vcard"})
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "no-uid-conflict") || !strings.Contains(rec.Body.String(), personPath) {
		t.Fatalf("duplicate contact UID: got %d %s", rec.Code, rec.Body.String())
	}

	// Replacing a Contact with a Contact Group card is rejected.
	asGroup := "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:ada-uid-1\r\nKIND:group\r\nFN:Ada Group\r\nEND:VCARD\r\n"
	rec = h.doBasic(t, http.MethodPut, personPath, "rw-pass", asGroup, map[string]string{"Content-Type": "text/vcard", "If-Match": personETag1})
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "valid-address-data") {
		t.Fatalf("replace contact with group: got %d %s", rec.Code, rec.Body.String())
	}

	// Update Contact with valid If-Match.
	personV2 := strings.Replace(personV1, "Ada Lovelace", "Augusta Ada Lovelace", 1)
	rec = h.doBasic(t, http.MethodPut, personPath, "rw-pass", personV2, map[string]string{"Content-Type": "text/vcard", "If-Match": personETag1})
	if rec.Code != http.StatusNoContent {
		t.Fatalf("PUT update contact: got %d (%s), want 204", rec.Code, rec.Body.String())
	}
	personETag2 := rec.Header().Get("ETag")

	// HEAD and GET return stored vCard + ETag.
	rec = h.doBasic(t, http.MethodHead, personPath, "rw-pass", "", nil)
	if rec.Code != http.StatusOK || rec.Header().Get("ETag") != personETag2 || rec.Body.Len() != 0 {
		t.Fatalf("HEAD contact: status=%d etag=%q bodyLen=%d", rec.Code, rec.Header().Get("ETag"), rec.Body.Len())
	}
	rec = h.doBasic(t, http.MethodGet, personPath, "rw-pass", "", nil)
	if rec.Code != http.StatusOK || rec.Body.String() != personV2 {
		t.Fatalf("GET contact: status=%d body mismatch", rec.Code)
	}

	// REPORT addressbook-query filters by EMAIL param TYPE=work and text-match.
	queryBody := `<?xml version="1.0" encoding="utf-8"?>
<C:addressbook-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">
  <D:prop><D:getetag/><C:address-data/></D:prop>
  <C:filter>
    <C:prop-filter name="EMAIL">
      <C:param-filter name="TYPE"><C:text-match>work</C:text-match></C:param-filter>
      <C:text-match match-type="starts-with">ada@</C:text-match>
    </C:prop-filter>
  </C:filter>
</C:addressbook-query>`
	rec = h.doBasic(t, "REPORT", bookPath, "rw-pass", queryBody, map[string]string{"Depth": "1", "Content-Type": "application/xml"})
	if rec.Code != http.StatusMultiStatus || !strings.Contains(rec.Body.String(), "Augusta Ada Lovelace") || strings.Contains(rec.Body.String(), "Engineers") {
		t.Fatalf("addressbook-query REPORT: got %d %s", rec.Code, rec.Body.String())
	}

	// REPORT addressbook-multiget returns found + missing 404.
	multigetBody := `<?xml version="1.0" encoding="utf-8"?>
<C:addressbook-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">
  <D:prop><D:getetag/></D:prop>
  <D:href>` + personPath + `</D:href>
  <D:href>` + bookPath + `missing.vcf</D:href>
</C:addressbook-multiget>`
	rec = h.doBasic(t, "REPORT", bookPath, "rw-pass", multigetBody, map[string]string{"Depth": "1", "Content-Type": "application/xml"})
	if rec.Code != http.StatusMultiStatus {
		t.Fatalf("addressbook-multiget REPORT: got %d %s", rec.Code, rec.Body.String())
	}
	var cardMG dav.MultiStatus
	if err := xml.Unmarshal(rec.Body.Bytes(), &cardMG); err != nil {
		t.Fatalf("unmarshal addressbook-multiget: %v", err)
	}
	if len(cardMG.Responses) != 2 || !strings.Contains(rec.Body.String(), strings.Trim(personETag2, `"`)) || cardMG.Responses[1].Status != "HTTP/1.1 404 Not Found" {
		t.Fatalf("addressbook-multiget unexpected: %+v (%s)", cardMG, rec.Body.String())
	}

	// REPORT sync-collection init + DELETE contact & group + delta sync.
	syncInit := `<?xml version="1.0" encoding="utf-8"?>
<D:sync-collection xmlns:D="DAV:"><D:sync-token/><D:sync-level>1</D:sync-level><D:prop><D:getetag/></D:prop></D:sync-collection>`
	rec = h.doBasic(t, "REPORT", bookPath, "rw-pass", syncInit, map[string]string{"Depth": "0", "Content-Type": "application/xml"})
	if rec.Code != http.StatusMultiStatus {
		t.Fatalf("carddav sync-collection init: got %d %s", rec.Code, rec.Body.String())
	}
	var ms dav.MultiStatus
	if err := xml.Unmarshal(rec.Body.Bytes(), &ms); err != nil {
		t.Fatalf("unmarshal carddav sync: %v", err)
	}
	if ms.SyncToken == "" || len(ms.Responses) != 2 {
		t.Fatalf("carddav sync init unexpected: token=%q responses=%d", ms.SyncToken, len(ms.Responses))
	}

	rec = h.doBasic(t, http.MethodDelete, groupPath, "rw-pass", "", map[string]string{"If-Match": groupETag1})
	if rec.Code != http.StatusNoContent {
		t.Fatalf("DELETE group: got %d, want 204", rec.Code)
	}
	rec = h.doBasic(t, http.MethodDelete, personPath, "rw-pass", "", map[string]string{"If-Match": personETag2})
	if rec.Code != http.StatusNoContent {
		t.Fatalf("DELETE contact: got %d, want 204", rec.Code)
	}

	// Delta sync reports both deletions.
	syncDelta := `<?xml version="1.0" encoding="utf-8"?>
<D:sync-collection xmlns:D="DAV:"><D:sync-token>` + ms.SyncToken + `</D:sync-token><D:sync-level>1</D:sync-level><D:prop><D:getetag/></D:prop></D:sync-collection>`
	rec = h.doBasic(t, "REPORT", bookPath, "rw-pass", syncDelta, map[string]string{"Depth": "0", "Content-Type": "application/xml"})
	if rec.Code != http.StatusMultiStatus || bytes.Count(rec.Body.Bytes(), []byte("404 Not Found")) != 2 {
		t.Fatalf("carddav sync delta: got %d %s", rec.Code, rec.Body.String())
	}

	// Verify delete outbox calls happened via OriginDAV.
	var sawGroupDelete, sawContactDelete bool
	for _, call := range h.contactsOutbox.snapshot() {
		if call.op == "group_delete" {
			sawGroupDelete = true
		}
		if call.op == "contact_delete" {
			sawContactDelete = true
		}
	}
	if !sawGroupDelete || !sawContactDelete {
		t.Fatalf("expected OriginDAV delete outbox calls for group and contact, got %+v", h.contactsOutbox.snapshot())
	}

	// Make sure unused io import isn't needed; check body drain on a real httptest server too.
	srv := httptest.NewServer(h.handler)
	t.Cleanup(srv.Close)
	resp, err := srv.Client().Get(srv.URL + "/.well-known/carddav")
	if err != nil {
		t.Fatalf("GET .well-known/carddav: %v", err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	// Client followed redirect to /dav/ which requires auth -> 401.
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("followed .well-known/carddav: got %d, want 401", resp.StatusCode)
	}
}

func TestDAVHTTPSEnforcement(t *testing.T) {
	t.Parallel()

	h := newDAVHarness(t)
	var activeCfg *config.Config
	handler, err := dav.NewHandler(dav.Options{
		Store:    h.store,
		Auth:     h.auth,
		Calendar: h.calSvc,
		Contacts: h.contactsSvc,
		Config:   func() *config.Config { return activeCfg },
		Logger:   slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		t.Fatalf("new dav handler: %v", err)
	}

	resolveCfg := func(env map[string]string) *config.Config {
		t.Helper()
		cfg, err := config.Resolve(config.Input{Env: env})
		if err != nil {
			t.Fatalf("resolve cfg %v: %v", env, err)
		}
		return cfg
	}

	enforceHTTPSCfg := resolveCfg(map[string]string{
		"OUTPOST_PUBLIC_URL":        "https://outpost.example.test",
		"OUTPOST_TRUSTED_PROXIES":   "127.0.0.1",
		"OUTPOST_HTTPS_ENFORCEMENT": config.HTTPSEnforcementEnforce,
	})
	enforceNoProxyCfg := resolveCfg(map[string]string{
		"OUTPOST_PUBLIC_URL":        "https://outpost.example.test",
		"OUTPOST_HTTPS_ENFORCEMENT": config.HTTPSEnforcementEnforce,
	})
	enforceLimitedCfg := resolveCfg(map[string]string{
		"OUTPOST_PUBLIC_URL":        "http://outpost.lan:8080",
		"OUTPOST_HTTPS_ENFORCEMENT": config.HTTPSEnforcementEnforce,
	})
	enforceLoopbackCfg := resolveCfg(map[string]string{
		"OUTPOST_PUBLIC_URL":        "http://127.0.0.1:8080",
		"OUTPOST_TRUSTED_PROXIES":   "127.0.0.1",
		"OUTPOST_HTTPS_ENFORCEMENT": config.HTTPSEnforcementEnforce,
	})
	warnHTTPCfg := resolveCfg(map[string]string{
		"OUTPOST_PUBLIC_URL":        "http://outpost.lan:8080",
		"OUTPOST_HTTPS_ENFORCEMENT": config.HTTPSEnforcementWarn,
	})

	const propfindRoot = `<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:prop><D:current-user-principal/></D:prop></D:propfind>`

	cases := []struct {
		name       string
		cfg        *config.Config
		method     string
		path       string
		remoteAddr string
		directTLS  bool
		authMode   string // "", "basic", "bearer"
		headers    map[string]string
		wantStatus int
	}{
		{
			name:       "enforce plain HTTP unauthenticated refused without WWW-Authenticate",
			cfg:        enforceHTTPSCfg,
			method:     "PROPFIND",
			path:       dav.RootPath,
			remoteAddr: "203.0.113.10:54321",
			wantStatus: http.StatusForbidden,
		},
		{
			name:       "enforce plain HTTP OPTIONS refused without DAV or WWW-Authenticate",
			cfg:        enforceHTTPSCfg,
			method:     http.MethodOptions,
			path:       dav.RootPath,
			remoteAddr: "203.0.113.10:54321",
			wantStatus: http.StatusForbidden,
		},
		{
			name:       "enforce plain HTTP Basic App Password refused",
			cfg:        enforceHTTPSCfg,
			method:     "PROPFIND",
			path:       dav.RootPath,
			remoteAddr: "203.0.113.10:54321",
			authMode:   "basic",
			wantStatus: http.StatusForbidden,
		},
		{
			name:       "enforce plain HTTP Bearer refused",
			cfg:        enforceHTTPSCfg,
			method:     "PROPFIND",
			path:       dav.RootPath,
			remoteAddr: "203.0.113.10:54321",
			authMode:   "bearer",
			wantStatus: http.StatusForbidden,
		},
		{
			name:       "enforce untrusted proxy claiming https refused",
			cfg:        enforceNoProxyCfg,
			method:     "PROPFIND",
			path:       dav.RootPath,
			remoteAddr: "127.0.0.1:54321",
			authMode:   "basic",
			headers:    map[string]string{"X-Forwarded-Proto": "https", "X-Forwarded-For": "203.0.113.10"},
			wantStatus: http.StatusForbidden,
		},
		{
			name:       "enforce trusted proxy http refused",
			cfg:        enforceHTTPSCfg,
			method:     "PROPFIND",
			path:       dav.RootPath,
			remoteAddr: "127.0.0.1:54321",
			authMode:   "basic",
			headers:    map[string]string{"X-Forwarded-Proto": "http", "X-Forwarded-For": "203.0.113.10"},
			wantStatus: http.StatusForbidden,
		},
		{
			name:       "enforce direct TLS Basic allowed",
			cfg:        enforceHTTPSCfg,
			method:     "PROPFIND",
			path:       dav.RootPath,
			remoteAddr: "203.0.113.10:54321",
			directTLS:  true,
			authMode:   "basic",
			wantStatus: http.StatusMultiStatus,
		},
		{
			name:       "enforce direct TLS Bearer allowed",
			cfg:        enforceHTTPSCfg,
			method:     "PROPFIND",
			path:       dav.RootPath,
			remoteAddr: "203.0.113.10:54321",
			directTLS:  true,
			authMode:   "bearer",
			wantStatus: http.StatusMultiStatus,
		},
		{
			name:       "enforce trusted proxy https Basic allowed",
			cfg:        enforceHTTPSCfg,
			method:     "PROPFIND",
			path:       dav.RootPath,
			remoteAddr: "127.0.0.1:54321",
			authMode:   "basic",
			headers:    map[string]string{"X-Forwarded-Proto": "https", "X-Forwarded-For": "203.0.113.10"},
			wantStatus: http.StatusMultiStatus,
		},
		{
			name:       "enforce trusted proxy https Bearer allowed",
			cfg:        enforceHTTPSCfg,
			method:     "PROPFIND",
			path:       dav.RootPath,
			remoteAddr: "127.0.0.1:54321",
			authMode:   "bearer",
			headers:    map[string]string{"X-Forwarded-Proto": "https", "X-Forwarded-For": "203.0.113.10"},
			wantStatus: http.StatusMultiStatus,
		},
		{
			name:       "enforce well-known caldav still redirects",
			cfg:        enforceHTTPSCfg,
			method:     http.MethodGet,
			path:       "/.well-known/caldav",
			remoteAddr: "203.0.113.10:54321",
			wantStatus: http.StatusTemporaryRedirect,
		},
		{
			name:       "enforce limited non-loopback http state refuses even over direct TLS",
			cfg:        enforceLimitedCfg,
			method:     "PROPFIND",
			path:       dav.RootPath,
			remoteAddr: "203.0.113.10:54321",
			directTLS:  true,
			authMode:   "basic",
			wantStatus: http.StatusForbidden,
		},
		{
			name:       "enforce loopback public URL allows same-machine loopback peer",
			cfg:        enforceLoopbackCfg,
			method:     "PROPFIND",
			path:       dav.RootPath,
			remoteAddr: "127.0.0.1:54321",
			authMode:   "basic",
			wantStatus: http.StatusMultiStatus,
		},
		{
			name:       "enforce loopback public URL refuses non-loopback peer",
			cfg:        enforceLoopbackCfg,
			method:     "PROPFIND",
			path:       dav.RootPath,
			remoteAddr: "198.51.100.10:54321",
			authMode:   "basic",
			wantStatus: http.StatusForbidden,
		},
		{
			name:       "enforce loopback public URL refuses forwarded non-loopback client over HTTP",
			cfg:        enforceLoopbackCfg,
			method:     "PROPFIND",
			path:       dav.RootPath,
			remoteAddr: "127.0.0.1:54321",
			authMode:   "basic",
			headers:    map[string]string{"X-Forwarded-Proto": "http", "X-Forwarded-For": "203.0.113.10"},
			wantStatus: http.StatusForbidden,
		},
		{
			name:       "warn mode allows plain HTTP Basic",
			cfg:        warnHTTPCfg,
			method:     "PROPFIND",
			path:       dav.RootPath,
			remoteAddr: "203.0.113.10:54321",
			authMode:   "basic",
			wantStatus: http.StatusMultiStatus,
		},
		{
			name:       "warn mode allows plain HTTP Bearer",
			cfg:        warnHTTPCfg,
			method:     "PROPFIND",
			path:       dav.RootPath,
			remoteAddr: "203.0.113.10:54321",
			authMode:   "bearer",
			wantStatus: http.StatusMultiStatus,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			activeCfg = tc.cfg
			var body io.Reader
			if tc.method == "PROPFIND" {
				body = strings.NewReader(propfindRoot)
			}
			req := httptest.NewRequest(tc.method, tc.path, body)
			req.RemoteAddr = tc.remoteAddr
			if tc.directTLS {
				req.TLS = &tls.ConnectionState{}
			}
			if tc.method == "PROPFIND" {
				req.Header.Set("Depth", "0")
				req.Header.Set("Content-Type", "application/xml")
			}
			switch tc.authMode {
			case "basic":
				req.SetBasicAuth("alice", "rw-pass")
			case "bearer":
				req.Header.Set("Authorization", "Bearer tok-dav")
			}
			for k, v := range tc.headers {
				req.Header.Set(k, v)
			}

			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d; body=%q", rec.Code, tc.wantStatus, rec.Body.String())
			}
			if tc.wantStatus == http.StatusForbidden {
				if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
					t.Fatalf("Cache-Control = %q, want no-store", cc)
				}
				if www := rec.Header().Get("WWW-Authenticate"); www != "" {
					t.Fatalf("expected no WWW-Authenticate header on HTTPS refusal, got %q", www)
				}
				if !strings.Contains(rec.Body.String(), "HTTPS is required") {
					t.Fatalf("body = %q, want HTTPS is required", rec.Body.String())
				}
			}
		})
	}
}

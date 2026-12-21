package app_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

const (
	isolationPassword = "a long test password"
	sessionPath       = "/api/v1/me/sessions"
	appPasswordPath   = "/api/v1/me/app-passwords"
	sharesAPIPath     = "/api/v1/shares"
	adminUserPath     = "/api/v1/admin/users"
	adminInvitePath   = "/api/v1/admin/invites"
)

type isolationOperation struct {
	method string
	path   string
}

type isolationTarget struct {
	id              string
	pathParams      map[string]string // path parameters besides {id}
	payload         any
	query           url.Values
	headers         map[string]string
	actorHeaders    map[*http.Cookie]map[string]string // optional per-actor headers (replaces cookie auth for Bearer-only endpoints)
	assertUnchanged func(*testing.T)
}

type idIsolationCase struct {
	target       func(*testing.T, isolationFixture) isolationTarget
	adminOnly    bool
	queryID      string
	allowed      int
	assertDenied func(*testing.T, *http.Response, []byte)
}

// isolationRegistry holds the cross-Workspace case for each authenticated
// operation that takes a resource ID. Each feature registers its cases from
// init in its own isolation_<feature>_test.go file.
type isolationRegistry map[isolationOperation]idIsolationCase

var isolationCases = isolationRegistry{}

func registerIsolationCases(cases map[isolationOperation]idIsolationCase) {
	isolationCases.register(cases)
}

// register panics on an operation that already has a case, so two features
// cannot both claim one operation and silently drop a case.
func (r isolationRegistry) register(cases map[isolationOperation]idIsolationCase) {
	for operation, test := range cases {
		if _, ok := r[operation]; ok {
			panic(fmt.Sprintf("duplicate isolation case for %s %s", operation.method, operation.path))
		}
		r[operation] = test
	}
}

// isolationCoverageProblems names every discovered operation with no case
// and every case whose operation is no longer in the contract.
func isolationCoverageProblems(discovered map[isolationOperation]bool, cases isolationRegistry) []string {
	var problems []string
	for operation := range discovered {
		if _, ok := cases[operation]; !ok {
			problems = append(problems, fmt.Sprintf("%s %s needs a cross-Workspace isolation case", operation.method, operation.path))
		}
	}
	for operation := range cases {
		if !discovered[operation] {
			problems = append(problems, fmt.Sprintf("stale isolation case for %s %s", operation.method, operation.path))
		}
	}
	slices.Sort(problems)
	return problems
}

func TestOpenAPIWorkspaceIDIsolation(t *testing.T) {
	t.Parallel()
	discovered := authenticatedIDOperations(t)
	cases := isolationCases
	t.Logf("isolation registry: %d operations, %d discovered", len(cases), len(discovered))
	for _, problem := range isolationCoverageProblems(discovered, cases) {
		t.Error(problem)
	}
	if t.Failed() {
		t.FailNow()
	}

	ops := make([]isolationOperation, 0, len(cases))
	for operation := range cases {
		ops = append(ops, operation)
	}
	slices.SortFunc(ops, func(a, b isolationOperation) int {
		if c := strings.Compare(a.path, b.path); c != 0 {
			return c
		}
		return strings.Compare(a.method, b.method)
	})

	const shardCount = 10
	shards := make([][]isolationOperation, shardCount)
	for i, op := range ops {
		shards[i%shardCount] = append(shards[i%shardCount], op)
	}

	for shardIdx, shardOps := range shards {
		if len(shardOps) == 0 {
			continue
		}
		t.Run(fmt.Sprintf("shard-%d", shardIdx), func(t *testing.T) {
			t.Parallel()
			// Made before the fixture, so it is removed after the Instance shuts down.
			localRoot := t.TempDir()
			f := newIsolationFixture(t, testutil.WithProviderNetwork(outbound.Network{
				LookupIP: func(context.Context, string, string) ([]netip.Addr, error) { return nil, nil },
			}))
			f.localRoot = localRoot
			createOrdinaryDriveFolders(t, f)
			for _, operation := range shardOps {
				test := cases[operation]
				t.Run(operation.method+" "+operation.path, func(t *testing.T) {
					target := test.target(t, f)
					if target.id == "" {
						t.Fatal("expected an existing resource ID")
					}
					path := strings.ReplaceAll(operation.path, "{id}", target.id)
					for name, value := range target.pathParams {
						path = strings.ReplaceAll(path, "{"+name+"}", value)
					}
					query := target.query
					if query == nil {
						query = make(url.Values)
					}
					if test.queryID != "" {
						query.Set(test.queryID, target.id)
					}
					if len(query) != 0 {
						path += "?" + query.Encode()
					}
					reqHeaders := sameOriginHeaders(f.ti)
					for key, value := range target.headers {
						reqHeaders[key] = value
					}
					reqFor := func(cookie *http.Cookie) (*http.Cookie, map[string]string) {
						h := make(map[string]string, len(reqHeaders))
						for key, value := range reqHeaders {
							h[key] = value
						}
						if cookie != nil && target.actorHeaders != nil {
							if ah, ok := target.actorHeaders[cookie]; ok {
								for key, value := range ah {
									h[key] = value
								}
								return nil, h
							}
						}
						return cookie, h
					}
					check := func(cookie *http.Cookie, status int, code string) {
						t.Helper()
						effCookie, effHeaders := reqFor(cookie)
						resp, body := doJSONReq(t, f.ti, operation.method, path, target.payload, effCookie, effHeaders)
						if operation.method == http.MethodHead {
							if len(body) != 0 {
								t.Fatalf("HEAD returned a body: %q", body)
							}
							code = ""
						}
						assertAccountStatus(t, resp, body, status, code)
					}
					check(nil, http.StatusUnauthorized, "unauthenticated")
					if test.adminOnly {
						check(f.bobCookie, http.StatusForbidden, "admin_required")
						check(f.adminCookie, test.allowed, "")
						return
					}
					if test.assertDenied != nil {
						for _, cookie := range []*http.Cookie{f.bobCookie, f.adminCookie} {
							effCookie, effHeaders := reqFor(cookie)
							resp, body := doJSONReq(t, f.ti, operation.method, path, target.payload, effCookie, effHeaders)
							test.assertDenied(t, resp, body)
						}
					} else {
						check(f.bobCookie, http.StatusNotFound, "not_found")
						check(f.adminCookie, http.StatusNotFound, "not_found")
					}
					if target.assertUnchanged != nil {
						target.assertUnchanged(t)
					}
					check(f.aliceCookie, test.allowed, "")
				})
			}
		})
	}
}

func TestIsolationRegistryRejectsDuplicateOperation(t *testing.T) {
	t.Parallel()
	operation := isolationOperation{http.MethodGet, "/api/v1/things/{id}"}
	registry := isolationRegistry{}
	registry.register(map[isolationOperation]idIsolationCase{operation: {allowed: http.StatusOK}})
	defer func() {
		if got, want := recover(), "duplicate isolation case for GET /api/v1/things/{id}"; got != want {
			t.Fatalf("second registration: got panic %v, want %q", got, want)
		}
		if registry[operation].allowed != http.StatusOK {
			t.Fatalf("the duplicate replaced the first case: %+v", registry[operation])
		}
	}()
	registry.register(map[isolationOperation]idIsolationCase{operation: {allowed: http.StatusNoContent}})
}

func TestIsolationCoverageNamesMissingAndStaleCases(t *testing.T) {
	t.Parallel()
	covered := isolationOperation{http.MethodGet, "/api/v1/things/{id}"}
	missing := isolationOperation{http.MethodDelete, "/api/v1/things/{id}"}
	stale := isolationOperation{http.MethodPut, "/api/v1/gone/{id}"}
	registry := isolationRegistry{covered: {}, stale: {}}
	got := isolationCoverageProblems(map[isolationOperation]bool{covered: true, missing: true}, registry)
	want := []string{
		"DELETE /api/v1/things/{id} needs a cross-Workspace isolation case",
		"stale isolation case for PUT /api/v1/gone/{id}",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("coverage problems = %q, want %q", got, want)
	}
	if problems := isolationCoverageProblems(map[isolationOperation]bool{covered: true}, isolationRegistry{covered: {}}); len(problems) != 0 {
		t.Fatalf("a fully covered contract reported problems: %q", problems)
	}
}

func authenticatedIDOperations(t *testing.T) map[isolationOperation]bool {
	t.Helper()
	// make check-openapi keeps this committed contract equal to what the
	// binary serves, so the test reads it instead of building the binary.
	raw, err := os.ReadFile("../../api/openapi.json")
	if err != nil {
		t.Fatalf("read OpenAPI contract: %v", err)
	}
	type securityRequirements []map[string][]string
	type operation struct {
		Security    securityRequirements `json:"security"`
		RequestBody struct {
			Content map[string]struct {
				Schema struct {
					Ref string `json:"$ref"`
				} `json:"schema"`
			} `json:"content"`
		} `json:"requestBody"`
		Parameters []struct {
			Name string `json:"name"`
			In   string `json:"in"`
		} `json:"parameters"`
	}
	var spec struct {
		Security   securityRequirements                  `json:"security"`
		Paths      map[string]map[string]json.RawMessage `json:"paths"`
		Components struct {
			Schemas map[string]struct {
				Properties map[string]json.RawMessage `json:"properties"`
			} `json:"schemas"`
		} `json:"components"`
	}
	if err := json.Unmarshal(raw, &spec); err != nil {
		t.Fatalf("decode OpenAPI contract: %v", err)
	}

	methods := []string{"get", "put", "post", "delete", "options", "head", "patch", "trace"}
	result := make(map[isolationOperation]bool)
	for path, item := range spec.Paths {
		for _, method := range methods {
			data, ok := item[method]
			if !ok {
				continue
			}
			op := decodeIsolation[operation](t, data)
			hasResourceID := strings.Contains(path, "{id}")
			for _, param := range op.Parameters {
				if param.In == "query" && (param.Name == "parent_id" || param.Name == "item_id" || param.Name == "folder_id" || param.Name == "calendar_id" || param.Name == "address_book_id" || param.Name == "group_id" || param.Name == "contact_id" || param.Name == "target_id" || param.Name == "column_id") {
					hasResourceID = true
				}
			}
			bodyRef := strings.TrimPrefix(op.RequestBody.Content["application/json"].Schema.Ref, "#/components/schemas/")
			bodyProps := spec.Components.Schemas[bodyRef].Properties
			for _, key := range []string{"item_ids", "calendar_id", "item_id", "address_book_id", "contact_ids", "connection_id", "message_ids", "draft_ids", "account_id", "account_ids", "mail_account_id", "rule_ids", "task_ids", "column_id", "linked_email_id", "target_id", "signature_id", "new_signature_id", "reply_signature_id"} {
				if _, ok := bodyProps[key]; ok {
					hasResourceID = true
				}
			}
			for _, property := range bodyProps {
				var nested struct {
					Ref string `json:"$ref"`
				}
				if json.Unmarshal(property, &nested) == nil && nested.Ref != "" {
					nestedProps := spec.Components.Schemas[strings.TrimPrefix(nested.Ref, "#/components/schemas/")].Properties
					if _, ok := nestedProps["folder_id"]; ok {
						hasResourceID = true
					}
				}
			}
			if !hasResourceID {
				continue
			}
			security := op.Security
			if security == nil {
				security = spec.Security
			}
			if security == nil {
				t.Errorf("%s %s needs an explicit OpenAPI security declaration", strings.ToUpper(method), path)
			}
			for _, scheme := range security {
				if len(scheme) > 0 {
					result[isolationOperation{strings.ToUpper(method), path}] = true
					break
				}
			}
		}
	}
	return result
}

// TestWorkspaceIsolationSurfaces verifies session/app-password listing,
// per-workspace idempotency keys, and delta/SSE stream isolation on one shared
// three-user TestInstance.
func TestWorkspaceIsolationSurfaces(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	t.Run("sessions_and_app_passwords", func(t *testing.T) {
		aliceSession, aliceSessionID := f.loginAlice(t)
		aliceDAV, _ := f.createAppPassword(t, f.aliceCookie, "Alice DAV", "")
		bobDAV, _ := f.createAppPassword(t, f.bobCookie, "Bob DAV", "")
		for _, cookie := range []*http.Cookie{f.bobCookie, f.adminCookie, f.aliceCookie} {
			isAlice := cookie == f.aliceCookie
			resp, body := doJSONReq(t, f.ti, http.MethodGet, sessionPath, nil, cookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			if bytes.Contains(body, []byte(aliceSessionID)) != isAlice {
				t.Fatal("session listing did not respect Workspace ownership")
			}
			resp, body = doJSONReq(t, f.ti, http.MethodGet, appPasswordPath, nil, cookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			if bytes.Contains(body, []byte(aliceDAV.ID)) != isAlice ||
				bytes.Contains(body, []byte(bobDAV.ID)) != (cookie == f.bobCookie) ||
				bytes.Contains(body, []byte(aliceDAV.Password)) || bytes.Contains(body, []byte(bobDAV.Password)) {
				t.Fatal("App Password listing leaked another User's ID or a credential")
			}
		}

		// The Admin can read Instance account metadata without seeing private records.
		resp, body := doJSONReq(t, f.ti, http.MethodGet, adminUserPath, nil, f.adminCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		if !bytes.Contains(body, []byte(f.alice.ID)) || bytes.Contains(body, []byte(aliceSessionID)) ||
			bytes.Contains(body, []byte(aliceDAV.ID)) || bytes.Contains(body, []byte(aliceDAV.Password)) {
			t.Fatal("Admin User list did not preserve the private Workspace boundary")
		}

		if _, err := f.ti.Auth.VerifyDAVPassword(t.Context(), "alice", aliceDAV.Password); err != nil {
			t.Fatal("test fixture did not issue a valid DAV credential")
		}
		for _, headers := range []map[string]string{
			{"Authorization": "Basic " + base64.StdEncoding.EncodeToString([]byte("alice:"+aliceDAV.Password))},
			bearer(aliceDAV.Password),
		} {
			resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me", nil, nil, headers)
			assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
		}
		resp, body = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me", nil, aliceSession, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
	})

	t.Run("idempotency_keys", func(t *testing.T) {
		const key = "607efcac-043b-4d27-afae-f3d14ed53fd2"
		alice, aliceResponse := f.createAppPassword(t, f.aliceCookie, "Alice calendar", key)
		bob, bobResponse := f.createAppPassword(t, f.bobCookie, "Bob calendar", key)
		admin, adminResponse := f.createAppPassword(t, f.adminCookie, "Alice calendar", key)
		if alice.ID == bob.ID || alice.ID == admin.ID || bob.ID == admin.ID ||
			alice.Password == bob.Password || alice.Password == admin.Password || bob.Password == admin.Password {
			t.Fatal("idempotency key returned a credential from a different Workspace")
		}
		for _, original := range []struct {
			cookie   *http.Cookie
			label    string
			response []byte
		}{
			{f.aliceCookie, "Alice calendar", aliceResponse},
			{f.bobCookie, "Bob calendar", bobResponse},
			{f.adminCookie, "Alice calendar", adminResponse},
		} {
			_, replay := f.createAppPassword(t, original.cookie, original.label, key)
			if !bytes.Equal(original.response, replay) {
				t.Fatal("idempotent replay did not return this Workspace's original response")
			}
		}
	})

	t.Run("delta_and_event_streams", func(t *testing.T) {
		status, tokens := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.bobCookie, "workspace:read"))
		if status != http.StatusOK || tokens.Access == "" {
			t.Fatalf("Bob OAuth exchange returned %d", status)
		}

		const preferences = "/api/v1/me/preferences"
		changeTheme := func(cookie *http.Cookie, mode string) string {
			t.Helper()
			resp, body := doJSONReq(t, f.ti, http.MethodPatch, preferences,
				map[string]string{"mode": mode}, cookie, sameOriginHeaders(f.ti))
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			etag := resp.Header.Get("ETag")
			if etag == "" {
				t.Fatal("preference mutation did not return an ETag")
			}
			return etag
		}
		// Give each stream history to replay, then deliver interleaved live changes.
		aliceBase := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
		bobBase := latestWorkspaceChange(t, f.ti, f.bob.WorkspaceID)
		adminBase := latestWorkspaceChange(t, f.ti, f.admin.WorkspaceID)
		aliceFirst := changeTheme(f.aliceCookie, "dark")
		bobFirst := changeTheme(f.bobCookie, "light")
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()
		aliceEvents := openWorkspaceStream(t, ctx, f.ti, f.aliceCookie, nil, aliceBase)
		bobEvents := openWorkspaceStream(t, ctx, f.ti, nil, bearer(tokens.Access), bobBase)
		adminEvents := openWorkspaceStream(t, ctx, f.ti, f.adminCookie, nil, adminBase)

		aliceSecond := changeTheme(f.aliceCookie, "light")
		bobSecond := changeTheme(f.bobCookie, "dark")
		adminFirst := changeTheme(f.adminCookie, "dark")
		for _, check := range []struct {
			events *bufio.Scanner
			userID string
			cookie *http.Cookie
			oauth  map[string]string
			base   int64
			want   []string
		}{
			{aliceEvents, f.alice.ID, f.aliceCookie, nil, aliceBase, []string{aliceFirst, aliceSecond}},
			{bobEvents, f.bob.ID, f.bobCookie, bearer(tokens.Access), bobBase, []string{bobFirst, bobSecond}},
			{adminEvents, f.admin.ID, f.adminCookie, nil, adminBase, []string{adminFirst}},
		} {
			// A final owner event follows all earlier writes, so a leaked frame
			// already queued on this stream cannot hide after the last assertion.
			check.want = append(check.want, changeTheme(check.cookie, "system"))
			for _, expected := range check.want {
				change := readWorkspaceEvent(t, check.events)
				if change.ResourceID != check.userID || change.ETag == nil || *change.ETag != expected {
					t.Fatalf("SSE delivered an unexpected Workspace change: %+v", change)
				}
			}
			cookie := check.cookie
			if check.oauth != nil {
				cookie = nil
			}
			resp, body := doJSONReq(t, f.ti, http.MethodGet, fmt.Sprintf("/api/v1/sync/changes?since=%d", check.base),
				nil, cookie, check.oauth)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			delta := decodeIsolation[httpapi.SyncChangesResponseBody](t, body)
			if len(delta.Items) != len(check.want) {
				t.Fatalf("delta length %d, want %d", len(delta.Items), len(check.want))
			}
			for i, change := range delta.Items {
				if change.ResourceID != check.userID || change.ETag == nil || *change.ETag != check.want[i] {
					t.Fatalf("delta delivered the wrong Workspace change at index %d", i)
				}
			}
		}
	})
}

func openWorkspaceStream(t *testing.T, ctx context.Context, ti *testutil.TestInstance, cookie *http.Cookie, headers map[string]string, after int64) *bufio.Scanner {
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
	t.Cleanup(func() { resp.Body.Close() })
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Type") != "text/event-stream" {
		t.Fatalf("open Workspace stream returned %d", resp.StatusCode)
	}
	return bufio.NewScanner(resp.Body)
}

func readWorkspaceEvent(t *testing.T, stream *bufio.Scanner) httpapi.SyncChangeItem {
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
			return decodeIsolation[httpapi.SyncChangeItem](t, []byte(data))
		}
	}
	t.Fatalf("expected a Workspace change frame: %v", stream.Err())
	return httpapi.SyncChangeItem{}
}

type isolationFixture struct {
	ti          *testutil.TestInstance
	admin       httpapi.UserProfileResponse
	alice       auth.User
	bob         auth.User
	aliceCookie *http.Cookie
	bobCookie   *http.Cookie
	adminCookie *http.Cookie
	// localRoot is an empty directory that an admin case can attach as a
	// User's local storage. Only TestOpenAPIWorkspaceIDIsolation sets it.
	localRoot string
}

func newIsolationFixture(t *testing.T, opts ...testutil.Option) isolationFixture {
	t.Helper()
	f := isolationFixture{ti: testutil.NewTestInstance(t, opts...)}
	f.admin, f.adminCookie = setupAdminHTTP(t, f.ti, "admin@example.test", "admin", isolationPassword)
	f.alice = f.createUser(t, "alice")
	f.bob = f.createUser(t, "bob")
	f.aliceCookie = loginAccount(t, f.ti, "alice", isolationPassword)
	f.bobCookie = loginAccount(t, f.ti, "bob", isolationPassword)
	stepUpAccount(t, f.ti, f.aliceCookie, isolationPassword)
	stepUpAccount(t, f.ti, f.bobCookie, isolationPassword)
	return f
}

// newSingleUserFixture starts a TestInstance with one bootstrapped account
// (aliased as admin and alice) for tests that do not need a separate bob or
// non-admin workspace.
func newSingleUserFixture(t *testing.T, opts ...testutil.Option) isolationFixture {
	t.Helper()
	f := isolationFixture{ti: testutil.NewTestInstance(t, opts...)}
	f.admin, f.adminCookie = setupAdminHTTP(t, f.ti, "alice@example.test", "alice", isolationPassword)
	f.alice = auth.User{
		ID:          f.admin.ID,
		WorkspaceID: f.admin.WorkspaceID,
		Email:       f.admin.Email,
		Username:    f.admin.Username,
		DisplayName: f.admin.DisplayName,
		IsAdmin:     f.admin.IsAdmin,
	}
	f.aliceCookie = f.adminCookie
	return f
}

func (f isolationFixture) createUser(t *testing.T, username string) auth.User {
	t.Helper()
	return apiclient.CreateUser(t, f.ti, f.adminCookie, username+"@example.test", username, isolationPassword)
}

func (f isolationFixture) loginAlice(t *testing.T) (*http.Cookie, string) {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/login",
		map[string]string{"identifier": "alice", "password": isolationPassword}, nil, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	result := decodeIsolation[struct {
		Session httpapi.SessionResponse `json:"session"`
	}](t, body)
	cookie := findCookie(resp, apiclient.SessionCookieName(f.ti))
	if cookie == nil || result.Session.ID == "" {
		t.Fatal("login did not issue a test session")
	}
	return cookie, result.Session.ID
}

func (f isolationFixture) createAppPassword(t *testing.T, cookie *http.Cookie, label, key string) (auth.CreatedAppPassword, []byte) {
	t.Helper()
	headers := sameOriginHeaders(f.ti)
	if key != "" {
		headers["Idempotency-Key"] = key
	}
	resp, body := doJSONReq(t, f.ti, http.MethodPost, appPasswordPath,
		map[string]string{"label": label}, cookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	result := decodeIsolation[auth.CreatedAppPassword](t, body)
	if result.ID == "" || result.Password == "" {
		t.Fatal("creation did not issue a test App Password")
	}
	return result, body
}

func (f isolationFixture) assertAppPasswordUnchanged(t *testing.T, credential auth.AppPassword) {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, appPasswordPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	result := decodeIsolation[struct {
		Items []auth.AppPassword `json:"items"`
	}](t, body)
	for _, item := range result.Items {
		if item.ID == credential.ID && item.Label == credential.Label {
			return
		}
	}
	t.Fatal("a denied request modified or removed the owner's App Password")
}

func decodeIsolation[T any](t *testing.T, body []byte) T {
	t.Helper()
	return apiclient.Decode[T](t, body)
}

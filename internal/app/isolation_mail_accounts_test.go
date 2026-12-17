package app_test

import (
	"bytes"
	"net"
	"net/http"
	"slices"
	"strconv"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
)

const mailAccountsPath = "/api/v1/mail/accounts"

// Cross-Workspace isolation cases for Mail Account endpoints taking an ID.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodGet, mailAccountsPath + "/{id}"}: {
			target:  mailAccountIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodPatch, mailAccountsPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				target := mailAccountIsolationTarget(t, f)
				target.payload = map[string]any{
					"name":            "Renamed Account",
					"color":           "#10b981",
					"saves_sent_mail": true,
				}
				return target
			},
			allowed: http.StatusOK,
		},
		{http.MethodPost, mailAccountsPath + "/{id}/test"}: {
			target:  mailAccountLiveTestIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodPost, mailAccountsPath + "/{id}/auth-filter/reset"}: {
			target:  mailAccountIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodPut, mailAccountsPath + "/order"}: {
			target:  mailAccountReorderIsolationTarget,
			allowed: http.StatusOK,
		},
	})
}

func listMailAccountIDsHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie) []string {
	t.Helper()
	var ids []string
	var after string
	for {
		path := mailAccountsPath + "?limit=200"
		if after != "" {
			path += "&after=" + after
		}
		resp, body := doJSONReq(t, f.ti, http.MethodGet, path, nil, cookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		page := decodeIsolation[struct {
			Items      []mail.MailAccountResource `json:"items"`
			NextCursor *string                    `json:"next_cursor"`
			HasMore    bool                       `json:"has_more"`
		}](t, body)
		for _, item := range page.Items {
			ids = append(ids, item.ID)
		}
		if !page.HasMore || page.NextCursor == nil {
			break
		}
		after = *page.NextCursor
	}
	return ids
}

func mailAccountReorderIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	first := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Alice Order First",
		"email":         "alice-order-1@example.test",
		"color":         "#3b82f6",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice-order-1@example.test",
		"imap_password": "alice-secret-password",
	})
	createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Alice Order Second",
		"email":         "alice-order-2@example.test",
		"color":         "#10b981",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice-order-2@example.test",
		"imap_password": "alice-secret-password",
	})
	before := listMailAccountIDsHTTP(t, f, f.aliceCookie)
	reordered := make([]string, len(before))
	for i := range before {
		reordered[i] = before[len(before)-1-i]
	}
	return isolationTarget{
		id:      first.ID,
		payload: map[string]any{"account_ids": reordered},
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			got := listMailAccountIDsHTTP(t, f, f.aliceCookie)
			if len(got) != len(before) {
				t.Fatalf("cross-Workspace reorder changed Alice's account count: got %v, want %v", got, before)
			}
			for i := range before {
				if got[i] != before[i] {
					t.Fatalf("cross-Workspace reorder mutated Alice's account order: got %v, want %v", got, before)
				}
			}
		},
	}
}

func mailAccountLiveTestIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	fake, err := fakemail.Start(fakemail.Options{EnablePlain: true})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	if _, err := fake.AddAccount("alice@example.test", "alice-secret-password"); err != nil {
		t.Fatalf("fakemail.AddAccount: %v", err)
	}
	_, portStr, err := net.SplitHostPort(fake.PlainAddr())
	if err != nil {
		t.Fatalf("SplitHostPort: %v", err)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil {
		t.Fatalf("Atoi: %v", err)
	}
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Alice Bridge",
		"email":         "alice@example.test",
		"color":         "#3b82f6",
		"imap_host":     "127.0.0.1",
		"imap_port":     port,
		"imap_security": "local_bridge",
		"imap_username": "alice@example.test",
		"imap_password": "alice-secret-password",
	})
	return isolationTarget{
		id: acct.ID,
	}
}

func mailAccountIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Alice Personal",
		"email":         "alice@example.test",
		"color":         "#3b82f6",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "alice-secret-password",
	})
	return isolationTarget{
		id: acct.ID,
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			resp, body := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath+"/"+acct.ID, nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			got := decodeIsolation[mail.MailAccountResource](t, body)
			if got.Name != "Alice Personal" || got.Color != "#3b82f6" || got.SavesSentMail || got.HasPinnedCert {
				t.Fatalf("cross-Workspace call mutated Alice's Mail Account: %+v", got)
			}
		},
	}
}

func createMailAccountHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, payload map[string]any) mail.MailAccountResource {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath, payload, cookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	return decodeIsolation[mail.MailAccountResource](t, body)
}

func TestMailAccountsListIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	aliceSecret := "alice-ultra-secret-pw-991"
	bobSecret := "bob-ultra-secret-pw-882"

	aliceAcct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Alice Work",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": aliceSecret,
	})
	bobAcct := createMailAccountHTTP(t, f, f.bobCookie, map[string]any{
		"name":          "Bob Personal",
		"email":         "bob@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "bob@example.test",
		"imap_password": bobSecret,
	})

	for name, tc := range map[string]struct {
		cookie   *http.Cookie
		wantID   string
		forbidID string
	}{
		"alice": {cookie: f.aliceCookie, wantID: aliceAcct.ID, forbidID: bobAcct.ID},
		"bob":   {cookie: f.bobCookie, wantID: bobAcct.ID, forbidID: aliceAcct.ID},
		"admin": {cookie: f.adminCookie, wantID: "", forbidID: aliceAcct.ID},
	} {
		t.Run(name, func(t *testing.T) {
			resp, body := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath, nil, tc.cookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			if tc.wantID != "" && !bytes.Contains(body, []byte(tc.wantID)) {
				t.Fatalf("%s list missing own account %s: %s", name, tc.wantID, string(body))
			}
			if bytes.Contains(body, []byte(tc.forbidID)) {
				t.Fatalf("%s list leaked other Workspace account %s: %s", name, tc.forbidID, string(body))
			}
			if name == "admin" && bytes.Contains(body, []byte(bobAcct.ID)) {
				t.Fatalf("admin list leaked Bob's account %s", bobAcct.ID)
			}
			if bytes.Contains(body, []byte(aliceSecret)) || bytes.Contains(body, []byte(bobSecret)) {
				t.Fatalf("%s list leaked a credential", name)
			}
		})
	}
}

func TestMailAccountsReorderIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	mk := func(cookie *http.Cookie, name, email string) mail.MailAccountResource {
		t.Helper()
		return createMailAccountHTTP(t, f, cookie, map[string]any{
			"name":          name,
			"email":         email,
			"imap_host":     "imap.example.test",
			"imap_port":     993,
			"imap_security": "tls",
			"imap_username": email,
			"imap_password": "secret-password",
		})
	}

	alice1 := mk(f.aliceCookie, "Alice 1", "alice1@example.test")
	alice2 := mk(f.aliceCookie, "Alice 2", "alice2@example.test")
	bob1 := mk(f.bobCookie, "Bob 1", "bob1@example.test")
	bob2 := mk(f.bobCookie, "Bob 2", "bob2@example.test")

	// Bob passing Alice's ID alone or mixed with Bob's own ID must return 404 without mutating either Workspace.
	for _, payload := range [][]string{
		{alice2.ID, alice1.ID},
		{bob1.ID, alice1.ID},
		{bob2.ID, bob1.ID, alice1.ID},
	} {
		resp, body := doJSONReq(t, f.ti, http.MethodPut, mailAccountsPath+"/order", map[string]any{
			"account_ids": payload,
		}, f.bobCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	}

	if got := listMailAccountIDsHTTP(t, f, f.aliceCookie); !slices.Equal(got, []string{alice1.ID, alice2.ID}) {
		t.Fatalf("Alice order mutated after Bob's 404 calls: %v", got)
	}
	if got := listMailAccountIDsHTTP(t, f, f.bobCookie); !slices.Equal(got, []string{bob1.ID, bob2.ID}) {
		t.Fatalf("Bob order mutated after Bob's 404 calls: %v", got)
	}

	// Alice reordering her own accounts never affects Bob's order.
	resp, body := doJSONReq(t, f.ti, http.MethodPut, mailAccountsPath+"/order", map[string]any{
		"account_ids": []string{alice2.ID, alice1.ID},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := listMailAccountIDsHTTP(t, f, f.aliceCookie); !slices.Equal(got, []string{alice2.ID, alice1.ID}) {
		t.Fatalf("Alice order after reorder = %v", got)
	}
	if got := listMailAccountIDsHTTP(t, f, f.bobCookie); !slices.Equal(got, []string{bob1.ID, bob2.ID}) {
		t.Fatalf("Bob order changed when Alice reordered: %v", got)
	}
}

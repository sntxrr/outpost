package syncconn_test

import (
	"net/http"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func seedMailAccountColor(t *testing.T, f syncFixture, id, workspaceID, provider, email, color string) {
	t.Helper()
	const now = "2026-12-01T12:00:00.000000Z"
	if _, err := f.TI.DB.Writer().ExecContext(t.Context(), `
		INSERT INTO mail_accounts (
			id, workspace_id, name, email, color, provider, protocol, auth_kind,
			imap_host, imap_port, imap_security, imap_username, credential_cipher,
			state, sort_position, created_at, updated_at
		) VALUES (?, ?, 'Mail', ?, ?, ?, 'imap', 'password', 'imap.example.test', 993, 'tls', ?, 'enc', 'ready', 0, ?, ?)`,
		id, workspaceID, email, color, provider, email, now, now,
	); err != nil {
		t.Fatalf("seed mail_accounts %s: %v", id, err)
	}
}

func TestSyncedAddressBookColorInheritanceAndFallbackHTTP(t *testing.T) {
	t.Parallel()

	t.Run("carddav_inherits_matching_mail_account_color", func(t *testing.T) {
		t.Parallel()
		f := newDAVConnectFixture(t)
		f.provider.addBook("people", "People")
		f.provider.put("people", "ada.vcf", providerCard(adaUID, "Ada"))

		// Matching generic Mail Account in Alice's Workspace with uppercase email & color.
		seedMailAccountColor(t, f.syncFixture, "mac_carddav_1", f.Alice.WorkspaceID, "generic", "ALICE@PROVIDER.TEST", "#8B5CF6")

		found := f.discoverAll(t, f.account(davProviderPassword))
		awaitSyncJob(t, f.syncFixture, f.connectAll(t, f.account(davProviderPassword), found), "succeeded")

		bookID := f.collection(t, "People").AddressBookID
		got := listAddressBooks(t, f)[bookID]
		if got.Color != "#8b5cf6" {
			t.Fatalf("synced CardDAV Address Book color = %q, want inherited #8b5cf6", got.Color)
		}

		// Color-only PATCH succeeds on the synced book; name PATCH still returns 409 synced_address_book.
		headers := apiclient.SameOriginHeaders(f.TI)
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodPatch, addressBooksPath+"/"+bookID, map[string]string{
			"color": "#06B6D4",
		}, f.AliceCookie, headers)
		apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
		if updated := apiclient.Decode[listedAddressBook](t, body); updated.Color != "#06b6d4" || updated.Name != "People" {
			t.Fatalf("updated synced book = %+v, want color=#06b6d4 name=People", updated)
		}

		resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, addressBooksPath+"/"+bookID, map[string]string{
			"name": "Local Rename",
		}, f.AliceCookie, headers)
		apiclient.AssertStatus(t, resp, body, http.StatusConflict, "synced_address_book")
	})

	t.Run("carddav_without_matching_mail_account_uses_next_unused_preset", func(t *testing.T) {
		t.Parallel()
		f := newDAVConnectFixture(t)
		f.provider.addBook("people", "People")
		f.provider.put("people", "ada.vcf", providerCard(adaUID, "Ada"))

		// Seed a matching Mail Account in Bob's Workspace — must NOT leak into Alice's Workspace.
		seedMailAccountColor(t, f.syncFixture, "mac_bob_other_ws", f.Bob.WorkspaceID, "generic", "alice@provider.test", "#f43f5e")

		found := f.discoverAll(t, f.account(davProviderPassword))
		awaitSyncJob(t, f.syncFixture, f.connectAll(t, f.account(davProviderPassword), found), "succeeded")

		bookID := f.collection(t, "People").AddressBookID
		got := listAddressBooks(t, f)[bookID]
		// Alice's provisioned default local book already took #3b82f6, so the
		// newly attached synced book takes preset #1 (#10b981).
		if got.Color != "#10b981" {
			t.Fatalf("unmatched synced CardDAV Address Book color = %q, want next unused preset #10b981", got.Color)
		}
	})

	t.Run("google_contacts_inherits_gmail_mail_account_color", func(t *testing.T) {
		t.Parallel()
		f := newGoogleFixture(t)
		f.seed()
		f.seedContacts()
		f.google.grantContacts(true)
		f.askForContactsReadOnly(t)

		seedMailAccountColor(t, f.syncFixture, "mac_gmail_1", f.Alice.WorkspaceID, "gmail", strings.ToUpper(googlePrimary), "#F43F5E")

		grant := f.signIn(t, "").Get("oauth_grant")
		found := f.discoverGoogleAll(t, grant)
		resp, body := f.post(t, connectionsPath+"/google", map[string]any{
			"oauth_grant_id": grant,
			"calendars":      found.Calendars,
			"address_books":  found.AddressBooks,
		})
		awaitSyncJob(t, f.syncFixture, jobOf(t, resp, body), "succeeded")

		bookID := f.collection(t, googleContactsBook).AddressBookID
		got := listAddressBooks(t, f.davConnectFixture)[bookID]
		if got.Color != "#f43f5e" {
			t.Fatalf("Google Contacts Address Book color = %q, want inherited Gmail color #f43f5e", got.Color)
		}
	})
}

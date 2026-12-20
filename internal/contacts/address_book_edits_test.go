package contacts_test

import (
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

type listedBook struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Slug         string `json:"slug"`
	Color        string `json:"color"`
	ContactCount int    `json:"contact_count"`
}

func listBooks(t *testing.T, f contactsFixture) map[string]listedBook {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, addressBooksPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	books := map[string]listedBook{}
	for _, book := range apiclient.Decode[struct{ Items []listedBook }](t, body).Items {
		books[book.ID] = book
	}
	return books
}

func TestAddressBookCountsRenameAndDeleteHTTP(t *testing.T) {
	t.Parallel()
	f := newSingleUserContactsFixture(t)
	headers := apiclient.SameOriginHeaders(f.TI)
	book := createAddressBookFor(t, f, f.AliceCookie, "Friends")
	other := createAddressBookFor(t, f, f.AliceCookie, "Work")
	var ids []string
	for _, name := range []string{"Ada", "Lin", "Grace"} {
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, addressBooksPath+"/"+book.ID+"/contacts", map[string]string{"first_name": name}, f.AliceCookie, headers)
		apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
		ids = append(ids, apiclient.Decode[struct{ ID string }](t, body).ID)
	}
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, addressBooksPath+"/"+book.ID+"/groups", map[string]string{"name": "Neighbors"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	group := apiclient.Decode[struct{ ID, ETag string }](t, body)
	headers["If-Match"] = group.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, "/api/v1/contact-groups/"+group.ID, map[string]any{"add_contact_ids": ids[:2]}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	delete(headers, "If-Match")

	books := listBooks(t, f)
	if books[book.ID].ContactCount != 3 || books[other.ID].ContactCount != 0 {
		t.Fatalf("contact counts = %+v", books)
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, addressBooksPath+"/"+book.ID+"/groups", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	groups := apiclient.Decode[struct {
		Items []struct {
			MemberCount int `json:"member_count"`
		}
	}](t, body).Items
	if len(groups) != 1 || groups[0].MemberCount != 2 {
		t.Fatalf("groups = %s", body)
	}

	// Renaming keeps the slug, so the CardDAV URL does not move.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, addressBooksPath+"/"+book.ID, map[string]string{"name": "  Close friends "}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	if renamed := apiclient.Decode[listedBook](t, body); renamed.Name != "Close friends" || renamed.Slug != book.Slug || renamed.ContactCount != 3 {
		t.Fatalf("renamed = %s", body)
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, addressBooksPath+"/"+book.ID, map[string]string{"name": "   "}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusUnprocessableEntity, "")

	resp, body = apiclient.DoJSON(t, f.TI, http.MethodDelete, addressBooksPath+"/"+book.ID, nil, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
	books = listBooks(t, f)
	// What is left is Work and the Address Book the Workspace started with.
	if _, ok := books[book.ID]; ok || len(books) != 2 {
		t.Fatalf("after delete, books = %+v", books)
	}
	for _, contactID := range ids {
		resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, contactsPath+"/"+contactID, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, resp, body, http.StatusNotFound, "")
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/contact-groups/"+group.ID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusNotFound, "")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, contactSearchPath+"?q=Ada", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	if hits := apiclient.Decode[struct {
		TotalCount int `json:"total_count"`
	}](t, body); hits.TotalCount != 0 {
		t.Fatalf("search still finds deleted Contacts: %s", body)
	}

	// A book that follows a provider is renamed and removed from Settings.
	ws := f.Alice.WorkspaceID
	const connection = "syc_00000000-0000-7000-8000-0000000000e1"
	const mirror = "abk_00000000-0000-7000-8000-0000000000e1"
	for _, stmt := range []struct {
		query string
		args  []any
	}{
		{`INSERT INTO sync_connections (id, workspace_id, kind, state) VALUES (?, ?, 'caldav', 'ready')`, []any{connection, ws}},
		{`INSERT INTO address_books (id, workspace_id, name, slug, sync_connection_id) VALUES (?, ?, 'Mirror', 'mirror', ?)`, []any{mirror, ws, connection}},
	} {
		if _, err := f.TI.DB.Writer().ExecContext(t.Context(), stmt.query, stmt.args...); err != nil {
			t.Fatal(err)
		}
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, addressBooksPath+"/"+mirror, map[string]string{"name": "Mine"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusConflict, "synced_address_book")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodDelete, addressBooksPath+"/"+mirror, nil, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusConflict, "synced_address_book")
	if got := listBooks(t, f)[mirror]; got.Name != "Mirror" {
		t.Fatalf("mirror changed: %+v", got)
	}
}

func TestAddressBookColorsAndSyncedColorEditsHTTP(t *testing.T) {
	t.Parallel()
	f := newSingleUserContactsFixture(t)
	headers := apiclient.SameOriginHeaders(f.TI)

	// The Workspace starts with one provisioned default Address Book taking preset 0 (#3b82f6).
	initialBooks := listBooks(t, f)
	if len(initialBooks) != 1 {
		t.Fatalf("initial books = %+v, want 1", initialBooks)
	}
	for _, b := range initialBooks {
		if b.Color != "#3b82f6" {
			t.Fatalf("default book color = %q, want #3b82f6", b.Color)
		}
	}

	// Creating 5 more Address Books without an explicit color takes the remaining 5
	// Mail presets in order, and a 7th cycles back to #3b82f6.
	wantSequence := []string{"#10b981", "#f59e0b", "#f43f5e", "#8b5cf6", "#06b6d4", "#3b82f6"}
	var createdIDs []string
	for i, want := range wantSequence {
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, addressBooksPath, map[string]string{
			"name": "Book " + string(rune('A'+i)),
		}, f.AliceCookie, headers)
		apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
		created := apiclient.Decode[listedBook](t, body)
		if created.Color != want {
			t.Fatalf("created book %d color = %q, want %q", i, created.Color, want)
		}
		createdIDs = append(createdIDs, created.ID)
	}

	// Explicit color on create is accepted and normalized to lowercase; invalid hex returns 422.
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, addressBooksPath, map[string]string{
		"name":  "Custom",
		"color": "#ABCDEF",
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	customBook := apiclient.Decode[listedBook](t, body)
	if customBook.Color != "#abcdef" {
		t.Fatalf("custom color = %q, want #abcdef", customBook.Color)
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, addressBooksPath, map[string]string{
		"name":  "Bad Color",
		"color": "blue",
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusUnprocessableEntity, "")

	// Local Address Book PATCH: color-only, name+color, invalid hex, and empty body.
	localID := createdIDs[0]
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, addressBooksPath+"/"+localID, map[string]string{
		"color": "#1234AB",
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	if got := apiclient.Decode[listedBook](t, body); got.Color != "#1234ab" || got.Name != "Book A" {
		t.Fatalf("local color-only patch = %+v, want color=#1234ab name=Book A", got)
	}

	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, addressBooksPath+"/"+localID, map[string]string{
		"name":  "Book Alpha",
		"color": "#654321",
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	if got := apiclient.Decode[listedBook](t, body); got.Color != "#654321" || got.Name != "Book Alpha" {
		t.Fatalf("local name+color patch = %+v, want color=#654321 name=Book Alpha", got)
	}

	for _, badBody := range []map[string]any{
		{"color": "not-a-color"},
		{"color": "#12345"},
		{"color": "#gggggg"},
		{"color": ""},
		{},
	} {
		resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, addressBooksPath+"/"+localID, badBody, f.AliceCookie, headers)
		apiclient.AssertStatus(t, resp, body, http.StatusUnprocessableEntity, "")
	}

	// Synced Address Book PATCH: color-only succeeds (any valid #rrggbb) and records
	// a workspace change, invalid hex fails with 422, and name edits (alone or
	// alongside color) still fail with 409 synced_address_book without mutating color.
	ws := f.Alice.WorkspaceID
	const connID = "syc_00000000-0000-7000-8000-0000000000e2"
	const syncedID = "abk_00000000-0000-7000-8000-0000000000e2"
	for _, stmt := range []struct {
		query string
		args  []any
	}{
		{`INSERT INTO sync_connections (id, workspace_id, kind, state) VALUES (?, ?, 'caldav', 'ready')`, []any{connID, ws}},
		{`INSERT INTO address_books (id, workspace_id, name, slug, color, sync_connection_id) VALUES (?, ?, 'Synced Book', 'synced-book', '#3b82f6', ?)`, []any{syncedID, ws, connID}},
	} {
		if _, err := f.TI.DB.Writer().ExecContext(t.Context(), stmt.query, stmt.args...); err != nil {
			t.Fatal(err)
		}
	}

	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, addressBooksPath+"/"+syncedID, map[string]string{
		"color": "#F43F5E",
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	if got := apiclient.Decode[listedBook](t, body); got.Color != "#f43f5e" || got.Name != "Synced Book" {
		t.Fatalf("synced color-only patch = %+v, want color=#f43f5e name=Synced Book", got)
	}

	var changeCount int
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM workspace_changes WHERE workspace_id = ? AND pillar = 'contacts' AND resource_type = 'address_book' AND resource_id = ? AND op = 'upsert'`,
		ws, syncedID,
	).Scan(&changeCount); err != nil || changeCount != 1 {
		t.Fatalf("synced color patch workspace_changes = (%d, %v), want 1", changeCount, err)
	}

	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, addressBooksPath+"/"+syncedID, map[string]string{
		"color": "red",
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusUnprocessableEntity, "")

	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, addressBooksPath+"/"+syncedID, map[string]string{
		"name": "Local Rename Attempt",
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusConflict, "synced_address_book")

	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, addressBooksPath+"/"+syncedID, map[string]string{
		"name":  "Sneaky Rename",
		"color": "#06b6d4",
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusConflict, "synced_address_book")

	if got := listBooks(t, f)[syncedID]; got.Name != "Synced Book" || got.Color != "#f43f5e" {
		t.Fatalf("synced book mutated on 409: %+v", got)
	}

	// No-op color PATCH on a synced Address Book before first sync still sets
	// dav_collections.color_preference = TRUE so the provider default won't overwrite it.
	const syncedNoopID = "abk_00000000-0000-7000-8000-0000000000e3"
	const colID = "dvc_00000000-0000-7000-8000-0000000000e3"
	for _, stmt := range []struct {
		query string
		args  []any
	}{
		{`INSERT INTO address_books (id, workspace_id, name, slug, color, sync_connection_id) VALUES (?, ?, 'Synced Noop', 'synced-noop', '#3b82f6', ?)`, []any{syncedNoopID, ws, connID}},
		{`INSERT INTO dav_collections (id, connection_id, workspace_id, pillar, href, remote_name, remote_color, remote_writable, available, address_book_id, state, color_preference) VALUES (?, ?, ?, 'contacts', '/dav/noop/', 'Synced Noop', '#10b981', 1, 1, ?, 'ready', 0)`, []any{colID, connID, ws, syncedNoopID}},
	} {
		if _, err := f.TI.DB.Writer().ExecContext(t.Context(), stmt.query, stmt.args...); err != nil {
			t.Fatal(err)
		}
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, addressBooksPath+"/"+syncedNoopID, map[string]string{
		"color": "#3b82f6",
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	var colorPref bool
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
		`SELECT color_preference FROM dav_collections WHERE workspace_id = ? AND address_book_id = ?`,
		ws, syncedNoopID,
	).Scan(&colorPref); err != nil || !colorPref {
		t.Fatalf("color_preference after no-op color PATCH = (%v, %v), want (true, nil)", colorPref, err)
	}
}

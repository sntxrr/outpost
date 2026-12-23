package app_test

import (
	"net/http"
	"net/url"
	"testing"
)

// Cross-Workspace isolation cases for address books, contacts and groups.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{"GET", contactSearchPath}: {
			target: contactIsolationTarget(false), queryID: "address_book_id", allowed: 200,
		},
		{"PATCH", addressBooksPath + "/{id}"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := contactIsolationTarget(false)(t, f)
			target.payload = map[string]string{"name": "Renamed"}
			return target
		}, allowed: 200},
		{"DELETE", addressBooksPath + "/{id}"}:                    {target: contactIsolationTarget(false), allowed: 204},
		{"GET", addressBooksPath + "/{id}/contacts"}:              {target: contactIsolationTarget(false), allowed: 200},
		{"GET", addressBooksPath + "/{id}/contacts/index"}:        {target: contactIsolationTarget(false), allowed: 200},
		{"POST", addressBooksPath + "/{id}/contacts"}:             {target: contactIsolationTarget(false), allowed: 201},
		{"POST", addressBooksPath + "/{id}" + contactMergeSuffix}: {target: mergeContactIsolationTarget, allowed: 200},
		{"GET", contactsPath}: {
			target: contactGroupIsolationTarget(true), queryID: "group_id", allowed: 200,
		},
		{"GET", contactsPath + "/index"}: {
			target: contactIsolationTarget(true), queryID: "contact_id", allowed: 200,
		},
		{"GET", contactsPath + "/{id}"}:             {target: contactIsolationTarget(true), allowed: 200},
		{"GET", contactsPath + "/{id}/vcard"}:       {target: contactIsolationTarget(true), allowed: 200},
		{"GET", contactsPath + "/{id}/photo"}:       {target: contactPhotoIsolationTarget, allowed: 200},
		{"PATCH", contactsPath + "/{id}"}:           {target: contactIsolationTarget(true), allowed: 200},
		{"DELETE", contactsPath + "/{id}"}:          {target: contactIsolationTarget(true), allowed: 204},
		{"GET", contactsPath + "/{id}/groups"}:      {target: contactIsolationTarget(true), allowed: 200},
		{"GET", addressBooksPath + "/{id}/groups"}:  {target: contactGroupIsolationTarget(false), allowed: 200},
		{"POST", addressBooksPath + "/{id}/groups"}: {target: contactGroupIsolationTarget(false), allowed: 201},
		{"GET", contactGroupsPath + "/{id}"}:        {target: contactGroupIsolationTarget(true), allowed: 200},
		{"PATCH", contactGroupsPath + "/{id}"}:      {target: contactGroupIsolationTarget(true), allowed: 200},
		{"DELETE", contactGroupsPath + "/{id}"}:     {target: contactGroupIsolationTarget(true), allowed: 204},

		{"POST", addressBooksPath + "/{id}/contacts/bulk"}: {target: bulkContactIsolationTarget, allowed: 200},
		{"GET", addressBooksPath + "/{id}/export"}:         {target: contactIsolationTarget(false), allowed: 200},
		{"POST", addressBooksPath + "/{id}/dav-exposure"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := contactIsolationTarget(false)(t, f)
			target.payload = map[string]bool{"dav_exposed": false}
			return target
		}, allowed: 200},
		{"GET", contactsPath + "/{id}/export"}:      {target: contactIsolationTarget(true), allowed: 200},
		{"GET", contactGroupsPath + "/{id}/export"}: {target: contactGroupIsolationTarget(true), allowed: 200},

		{"POST", contactsPath + "/import/preview"}: {target: contactImportIsolationTarget, allowed: 200},
		{"POST", contactsPath + "/import"}:         {target: contactImportIsolationTarget, allowed: 202},
		{"POST", contactsPath + "/export"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := contactIsolationTarget(true)(t, f)
			target.payload = map[string][]string{"contact_ids": {target.id}}
			return target
		}, allowed: 200},
		{"GET", contactsPath + "/trash/{id}"}:                        {target: contactTrashIsolationTarget, allowed: 200},
		{"POST", contactsPath + "/trash/{id}/restore"}:               {target: contactTrashIsolationTarget, allowed: 200},
		{"DELETE", contactsPath + "/trash/{id}"}:                     {target: contactTrashIsolationTarget, allowed: 204},
		{"GET", contactsPath + "/trash/address-books/{id}"}:          {target: addressBookTrashIsolationTarget, allowed: 200},
		{"POST", contactsPath + "/trash/address-books/{id}/restore"}: {target: addressBookTrashIsolationTarget, allowed: 200},
		{"DELETE", contactsPath + "/trash/address-books/{id}"}:       {target: addressBookTrashIsolationTarget, allowed: 204},
	})
}

func TestContactsIndexQueryParamWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	headers := sameOriginHeaders(f.ti)

	// Alice's Address Book, Contact, and Contact Group.
	resp, body := doJSONReq(t, f.ti, "POST", addressBooksPath, map[string]string{"name": "Alice Book"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	aliceBook := decodeIsolation[struct{ ID string }](t, body).ID

	resp, body = doJSONReq(t, f.ti, "POST", addressBooksPath+"/"+aliceBook+"/contacts", map[string]string{"first_name": "AliceSecret", "last_name": "Contact"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	aliceContact := decodeIsolation[struct{ ID string }](t, body).ID

	resp, body = doJSONReq(t, f.ti, "POST", addressBooksPath+"/"+aliceBook+"/groups", map[string]any{"name": "Alice Secret Group"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	createdGroup := decodeIsolation[struct{ ID, ETag string }](t, body)
	aliceGroup := createdGroup.ID
	patchHeaders := sameOriginHeaders(f.ti)
	patchHeaders["If-Match"] = createdGroup.ETag
	resp, body = doJSONReq(t, f.ti, "PATCH", contactGroupsPath+"/"+aliceGroup, map[string]any{"add_contact_ids": []string{aliceContact}}, f.aliceCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Bob's own Address Book and Contact.
	resp, body = doJSONReq(t, f.ti, "POST", addressBooksPath, map[string]string{"name": "Bob Book"}, f.bobCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	bobBook := decodeIsolation[struct{ ID string }](t, body).ID

	resp, body = doJSONReq(t, f.ti, "POST", addressBooksPath+"/"+bobBook+"/contacts", map[string]string{"first_name": "Bob", "last_name": "Own"}, f.bobCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")

	bobIndex := addressBooksPath + "/" + bobBook + "/contacts/index"
	aliceIndex := addressBooksPath + "/" + aliceBook + "/contacts/index"

	// Bob querying his own Address Book with Alice's group_id or contact_id must return 404.
	for _, query := range []url.Values{
		{"group_id": {aliceGroup}},
		{"contact_id": {aliceContact}},
		{"group_id": {aliceGroup}, "contact_id": {aliceContact}},
	} {
		resp, body = doJSONReq(t, f.ti, "GET", bobIndex+"?"+query.Encode(), nil, f.bobCookie, headers)
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
		resp, body = doJSONReq(t, f.ti, "GET", bobIndex+"?"+query.Encode(), nil, f.adminCookie, headers)
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	}

	// Alice querying her own book with her own group_id and contact_id succeeds and returns contact_jump.
	aliceQuery := url.Values{"group_id": {aliceGroup}, "contact_id": {aliceContact}}
	resp, body = doJSONReq(t, f.ti, "GET", aliceIndex+"?"+aliceQuery.Encode(), nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	got := decodeIsolation[struct {
		TotalCount  int `json:"total_count"`
		ContactJump *struct {
			Offset int    `json:"offset"`
			Cursor string `json:"cursor"`
		} `json:"contact_jump"`
	}](t, body)
	if got.TotalCount != 1 || got.ContactJump == nil || got.ContactJump.Offset != 0 || got.ContactJump.Cursor == "" {
		t.Fatalf("unexpected Alice index response: %s", body)
	}

	// Unified GET /api/v1/contacts and GET /api/v1/contacts/index must also enforce
	// Workspace isolation on group_id and contact_id query params and omit Alice's
	// contacts from Bob's unfiltered responses.
	unifiedIndex := contactsPath + "/index"
	for _, query := range []url.Values{
		{"group_id": {aliceGroup}},
		{"contact_id": {aliceContact}},
		{"group_id": {aliceGroup}, "contact_id": {aliceContact}},
	} {
		resp, body = doJSONReq(t, f.ti, "GET", unifiedIndex+"?"+query.Encode(), nil, f.bobCookie, headers)
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
		resp, body = doJSONReq(t, f.ti, "GET", unifiedIndex+"?"+query.Encode(), nil, f.adminCookie, headers)
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	}
	resp, body = doJSONReq(t, f.ti, "GET", contactsPath+"?group_id="+url.QueryEscape(aliceGroup), nil, f.bobCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	resp, body = doJSONReq(t, f.ti, "GET", contactsPath+"?group_id="+url.QueryEscape(aliceGroup), nil, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	resp, body = doJSONReq(t, f.ti, "GET", unifiedIndex+"?"+aliceQuery.Encode(), nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	gotUnified := decodeIsolation[struct {
		TotalCount  int `json:"total_count"`
		ContactJump *struct {
			Offset int    `json:"offset"`
			Cursor string `json:"cursor"`
		} `json:"contact_jump"`
	}](t, body)
	if gotUnified.TotalCount != 1 || gotUnified.ContactJump == nil || gotUnified.ContactJump.Offset != 0 || gotUnified.ContactJump.Cursor == "" {
		t.Fatalf("unexpected Alice unified index response: %s", body)
	}
}

func contactTrashIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	target := contactIsolationTarget(true)(t, f)
	headers := sameOriginHeaders(f.ti)
	for k, v := range target.headers {
		headers[k] = v
	}
	resp, body := doJSONReq(t, f.ti, http.MethodDelete, contactsPath+"/"+target.id, nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	return isolationTarget{id: target.id}
}

func addressBookTrashIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	target := contactIsolationTarget(false)(t, f)
	headers := sameOriginHeaders(f.ti)
	resp, body := doJSONReq(t, f.ti, http.MethodDelete, addressBooksPath+"/"+target.id, nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	return isolationTarget{id: target.id}
}

func TestContactsTrashRestoreDestinationBookWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	headers := sameOriginHeaders(f.ti)

	resp, body := doJSONReq(t, f.ti, http.MethodPost, addressBooksPath, map[string]string{"name": "Alice Temp"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	aliceBook := decodeIsolation[struct{ ID string }](t, body).ID

	resp, body = doJSONReq(t, f.ti, http.MethodPost, addressBooksPath+"/"+aliceBook+"/contacts", map[string]string{"first_name": "Alice", "last_name": "Trashed"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	aliceContact := decodeIsolation[struct{ ID string }](t, body).ID
	etag := resp.Header.Get("ETag")

	delHeaders := sameOriginHeaders(f.ti)
	delHeaders["If-Match"] = etag
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, contactsPath+"/"+aliceContact, nil, f.aliceCookie, delHeaders)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	resp, body = doJSONReq(t, f.ti, http.MethodPost, addressBooksPath, map[string]string{"name": "Bob Private"}, f.bobCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	bobBook := decodeIsolation[struct{ ID string }](t, body).ID

	// Alice attempting to restore her trashed contact into Bob's Address Book must fail with 404.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, contactsPath+"/trash/"+aliceContact+"/restore?address_book_id="+url.QueryEscape(bobBook), nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
}

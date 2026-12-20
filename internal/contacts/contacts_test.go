package contacts_test

import (
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestContactVCardInspectionAndConditionalEdit(t *testing.T) {
	t.Parallel()
	f := newContactsFixture(t)
	for _, version := range []string{"v3", "v4"} {
		t.Run(version, func(t *testing.T) {
			original, err := os.ReadFile("testdata/" + version + ".vcf")
			if err != nil {
				t.Fatal(err)
			}
			ending, phone, date := "\n", "TEL;VALUE=uri;PREF=1:tel:+15550100", "ANNIVERSARY:20240315"
			if version == "v3" {
				ending, phone, date = "\r\n", "TEL;TYPE=HOME,VOICE:+15550100", "X-ANNIVERSARY:2024-03-15"
			}
			richFields := strings.Join([]string{
				phone, date,
				"item3.X-ABDATE:2000-12-31", "item3.X-ABLABEL:Milestone",
				"ADR;TYPE=WORK:Box 1;Unit 5;1 Main St\\nFloor 2;Old City;County;12345;Country",
				"URL:https://example.test/a?x=1&y=2",
				"IMPP:xmpp:mary@example.test",
				"X-SOCIALPROFILE;TYPE=example;X-USER=mary:https://example.test/mary",
				"NOTE:Keep the comma\\, and the newline\\nverbatim",
			}, ending)
			source := strings.Replace(string(original), "FN:Mary Example", "FN:Dr. Mary"+ending+"  Example", 1)
			original = []byte(strings.Replace(source, "END:VCARD", richFields+ending+"END:VCARD", 1))
			headers := apiclient.SameOriginHeaders(f.TI)
			resp, body := apiclient.DoJSON(t, f.TI, "POST", addressBooksPath, map[string]string{"name": version}, f.AliceCookie, headers)
			apiclient.AssertStatus(t, resp, body, 201, "")
			book := apiclient.Decode[struct{ ID string }](t, body)
			resp, body = apiclient.DoJSON(t, f.TI, "POST", addressBooksPath+"/"+book.ID+"/contacts", map[string]string{"first_name": "Mary", "last_name": "Example", "organization": "Example Inc"}, f.AliceCookie, headers)
			apiclient.AssertStatus(t, resp, body, 201, "")
			contact := apiclient.Decode[struct{ ID string }](t, body)
			// Import and CardDAV are separate tickets. Seed a canonical native card
			// in an existing Contact, then exercise all reads and edits over HTTP.
			_, err = f.TI.DB.Writer().ExecContext(t.Context(), "UPDATE contacts SET card = ? WHERE id = ?", string(original), contact.ID)
			if err != nil {
				t.Fatal(err)
			}
			path := contactsPath + "/" + contact.ID
			resp, body = apiclient.DoJSON(t, f.TI, "GET", path, nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, resp, body, 200, "")
			oldETag := resp.Header.Get("ETag")
			listResp, listBody := apiclient.DoJSON(t, f.TI, "GET", addressBooksPath+"/"+book.ID+"/contacts", nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, listResp, listBody, 200, "")
			names := apiclient.Decode[struct {
				Items []struct {
					DisplayName string `json:"display_name"`
				}
			}](t, listBody).Items
			if len(names) != 1 || names[0].DisplayName != "Dr. Mary Example" {
				t.Fatalf("Contact list lost the formatted name: %s", listBody)
			}
			card := apiclient.Decode[struct {
				Details []contacts.Detail
			}](t, body)
			fields := map[string]contacts.Detail{}
			for _, detail := range card.Details {
				if detail.OtherDate {
					fields["X-ABDATE"] = detail
				} else {
					fields[detail.Kind] = detail
				}
			}
			if fields["EMAIL"].Label != "Personal projects" || fields["X-ABDATE"].Label != "Milestone" ||
				fields["ADR"].Address == nil || fields["ADR"].Address.Street != "1 Main St\nFloor 2" ||
				fields["URL"].Value != "https://example.test/a?x=1&y=2" || fields["IMPP"].Value != "xmpp:mary@example.test" ||
				fields["X-SOCIALPROFILE"].Value != "https://example.test/mary" || fields["NOTE"].Value != "Keep the comma, and the newline\nverbatim" {
				t.Fatalf("unexpected rich-card projection: %s", body)
			}
			checkRaw := func(want, etag string) {
				t.Helper()
				rawResp, rawBody := apiclient.DoJSON(t, f.TI, "GET", path+"/vcard", nil, f.AliceCookie, nil)
				apiclient.AssertStatus(t, rawResp, rawBody, 200, "")
				raw := apiclient.Decode[struct{ VCard string }](t, rawBody)
				if raw.VCard != want || rawResp.Header.Get("ETag") != etag || rawResp.Header.Get("Cache-Control") != "no-store" {
					t.Fatalf("unexpected raw vCard or headers: %q %v", raw.VCard, rawResp.Header)
				}
			}
			checkRaw(string(original), oldETag)
			email, milestone, tel := fields["EMAIL"], fields["X-ABDATE"], fields["TEL"]
			email.Value = "marie@example.test"
			tel.Value = "+15550123"
			milestone.Value = "2001-01-01"
			edit := map[string]any{"department": "Research", "details": []contacts.Detail{email, tel, milestone}}
			resp, body = apiclient.DoJSON(t, f.TI, "PATCH", path, edit, f.AliceCookie, headers)
			apiclient.AssertStatus(t, resp, body, 428, "precondition_required")
			headers["If-Match"] = oldETag
			resp, body = apiclient.DoJSON(t, f.TI, "PATCH", path, edit, f.AliceCookie, headers)
			apiclient.AssertStatus(t, resp, body, 200, "")
			newETag := resp.Header.Get("ETag")
			if newETag == "" || newETag == oldETag {
				t.Fatalf("edit did not advance the ETag: %q to %q", oldETag, newETag)
			}
			resp, body = apiclient.DoJSON(t, f.TI, "PATCH", path, map[string]string{"first_name": "Stale draft"}, f.AliceCookie, headers)
			apiclient.AssertStatus(t, resp, body, 412, "precondition_failed")
			want := strings.NewReplacer("ORG:Example Inc;Engineering", "ORG:Example Inc;Research",
				"EMAIL;TYPE=INTERNET:mary@example.test", "EMAIL;TYPE=INTERNET:marie@example.test",
				"+15550100", "+15550123", "X-ABDATE:2000-12-31", "X-ABDATE:2001-01-01").Replace(string(original))
			checkRaw(want, newETag)
		})
	}
}

func TestNicknameOnlyContact(t *testing.T) {
	t.Parallel()
	f := newSingleUserContactsFixture(t)
	headers := apiclient.SameOriginHeaders(f.TI)
	resp, body := apiclient.DoJSON(t, f.TI, "POST", addressBooksPath, map[string]string{"name": "Friends"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	book := apiclient.Decode[struct{ ID string }](t, body)
	listPath := addressBooksPath + "/" + book.ID + "/contacts"
	resp, body = apiclient.DoJSON(t, f.TI, "POST", listPath, map[string]any{
		"details": []any{map[string]any{"kind": "NICKNAME", "line": -1, "value": "Ada", "label": ""}},
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	type identity struct {
		ID          string
		DisplayName string `json:"display_name"`
		FirstName   string `json:"first_name"`
	}
	card := apiclient.Decode[struct {
		identity
		Details []struct{ Line int }
	}](t, body)
	if card.DisplayName != "Ada" || card.FirstName != "" {
		t.Fatalf("nickname should name the Contact: %s", body)
	}
	path := contactsPath + "/" + card.ID
	headers["If-Match"] = resp.Header.Get("ETag")
	resp, body = apiclient.DoJSON(t, f.TI, "PATCH", path, map[string]any{
		"details": []any{map[string]any{"kind": "NICKNAME", "line": card.Details[0].Line, "value": "Augusta", "label": ""}},
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if got := apiclient.Decode[identity](t, body); got.DisplayName != "Augusta" {
		t.Fatalf("nickname did not update the displayed name: %s", body)
	}
	resp, body = apiclient.DoJSON(t, f.TI, "GET", listPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	items := apiclient.Decode[struct{ Items []identity }](t, body).Items
	if len(items) != 1 || items[0].DisplayName != "Augusta" || items[0].FirstName != "" {
		t.Fatalf("nickname-only Contact is not identifiable in the list: %s", body)
	}
}

func TestLocalContacts(t *testing.T) {
	t.Parallel()
	f := newSingleUserContactsFixture(t)
	headers := apiclient.SameOriginHeaders(f.TI)
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, addressBooksPath, map[string]string{"name": "Friends"}, f.AliceCookie, headers)
	if resp.StatusCode != 201 {
		t.Fatalf("create Address Book: %d %s", resp.StatusCode, body)
	}
	book := apiclient.Decode[struct{ ID, Slug string }](t, body)
	if book.Slug != "friends" {
		t.Fatalf("Address Book slug = %q, want friends", book.Slug)
	}
	path := addressBooksPath + "/" + book.ID + "/contacts"
	payload := map[string]string{"first_name": "Ada", "last_name": "Lovelace"}
	headers["Idempotency-Key"] = "a87a1e95-9b72-4548-8b93-7594232b53a9"
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, path, payload, f.AliceCookie, headers)
	if resp.StatusCode != 201 {
		t.Fatalf("create Contact: %d %s", resp.StatusCode, body)
	}
	contact := apiclient.Decode[struct{ ID string }](t, body)
	etag := resp.Header.Get("ETag")
	resp, replay := apiclient.DoJSON(t, f.TI, http.MethodPost, path, payload, f.AliceCookie, headers)
	if resp.StatusCode != 201 || string(replay) != string(body) {
		t.Fatalf("retry: %d %s", resp.StatusCode, replay)
	}
	path = contactsPath + "/" + contact.ID
	var currentETag string
	for _, step := range []struct {
		method, match string
		status        int
	}{
		{"GET", "", 200}, {"PATCH", "", 428}, {"PATCH", etag, 200}, {"DELETE", etag, 412},
	} {
		if step.match != "" {
			headers["If-Match"] = step.match
		} else {
			delete(headers, "If-Match")
		}
		resp, body = apiclient.DoJSON(t, f.TI, step.method, path, map[string]string{"first_name": "Augusta"}, f.AliceCookie, headers)
		if resp.StatusCode != step.status {
			t.Fatalf("%s: %d %s", step.method, resp.StatusCode, body)
		}
		if step.method == "PATCH" && step.status == 200 {
			currentETag = resp.Header.Get("ETag")
		}
	}
	headers["If-Match"] = currentETag
	resp, body = apiclient.DoJSON(t, f.TI, "DELETE", path, nil, f.AliceCookie, headers)
	if resp.StatusCode != 204 {
		t.Fatalf("delete: %d %s", resp.StatusCode, body)
	}
	resp, body = apiclient.DoJSON(t, f.TI, "GET", "/api/v1/sync/changes?pillars=contacts", nil, f.AliceCookie, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("delta catch-up: %d %s", resp.StatusCode, body)
	}
	changes := apiclient.Decode[struct {
		Items []struct {
			ResourceID string `json:"resource_id"`
			Op         string
		}
	}](t, body)
	if len(changes.Items) != 5 || changes.Items[4].ResourceID != contact.ID || changes.Items[4].Op != "delete" {
		t.Fatalf("expected the starting Address Book, book creation and one change per committed Contact mutation: %s", body)
	}
	resp, body = apiclient.DoJSON(t, f.TI, "GET", path, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 404, "not_found")
}

func TestContactListsSortAndPageByEitherName(t *testing.T) {
	t.Parallel()
	f := newSingleUserContactsFixture(t)
	headers := apiclient.SameOriginHeaders(f.TI)
	resp, body := apiclient.DoJSON(t, f.TI, "POST", addressBooksPath, map[string]string{"name": "Sort test"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	path := addressBooksPath + "/" + apiclient.Decode[struct{ ID string }](t, body).ID + "/contacts"
	// A sort key skips a leading [tag] and punctuation, so "[UI test] Zed"
	// sorts under Z, "#bea" under B and "“Cy”" under C.
	for _, contact := range []map[string]any{
		{"first_name": "Ada", "last_name": "Zed", "details": []map[string]any{
			{"line": -1, "kind": "EMAIL", "label": "home", "value": "ada@example.test"},
			{"line": -1, "kind": "TEL", "label": "cell", "value": "+15550100"},
		}},
		{"first_name": "ada", "last_name": "Able"},
		{"first_name": "Zoe", "last_name": "Able"},
		{"organization": "Solo"},
		{"first_name": "[UI test] Zed"},
		{"first_name": "#bea"},
		{"first_name": "“Cy”"},
	} {
		resp, body = apiclient.DoJSON(t, f.TI, "POST", path, contact, f.AliceCookie, headers)
		apiclient.AssertStatus(t, resp, body, 201, "")
	}
	for _, test := range []struct {
		sort string
		want []string
	}{
		{"first", []string{"ada Able", "Ada Zed", "#bea", "“Cy”", "Solo", "[UI test] Zed", "Zoe Able"}},
		{"last", []string{"ada Able", "Zoe Able", "#bea", "“Cy”", "Solo", "Ada Zed", "[UI test] Zed"}},
	} {
		t.Run(test.sort, func(t *testing.T) {
			query := path + "?limit=1&sort=" + test.sort
			for i, want := range test.want {
				resp, body := apiclient.DoJSON(t, f.TI, "GET", query, nil, f.AliceCookie, nil)
				apiclient.AssertStatus(t, resp, body, 200, "")
				page := apiclient.Decode[struct {
					Items []struct {
						FirstName    string `json:"first_name"`
						LastName     string `json:"last_name"`
						Organization string `json:"organization"`
						Email        string `json:"email"`
						Phone        string `json:"phone"`
					}
					Cursor *string `json:"next_cursor"`
				}](t, body)
				if len(page.Items) != 1 {
					t.Fatalf("page %d: expected one Contact, got %s", i, body)
				}
				item := page.Items[0]
				name := strings.TrimSpace(item.FirstName + " " + item.LastName)
				if name == "" {
					name = item.Organization
				}
				if name != want {
					t.Fatalf("page %d: expected %q, got %s", i, want, body)
				}
				// The list's second line falls back to email, then phone.
				if name == "Ada Zed" && (item.Email != "ada@example.test" || item.Phone != "+15550100") {
					t.Fatalf("list row lost its email or phone: %s", body)
				}
				if i < len(test.want)-1 {
					if page.Cursor == nil {
						t.Fatalf("no continuation on page %d", i)
					}
					query = path + "?limit=1&sort=" + test.sort + "&cursor=" + *page.Cursor
				} else if page.Cursor != nil {
					t.Fatalf("unexpected continuation: %s", body)
				}
			}
		})
	}
}

func TestAddressBookSlugsAndRetry(t *testing.T) {
	t.Parallel()
	f := newContactsFixture(t)
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["Idempotency-Key"] = "be89585b-185f-420d-8bcf-23e43b7b6c78"
	payload := map[string]string{"name": "Work & Friends"}
	resp, first := apiclient.DoJSON(t, f.TI, "POST", addressBooksPath, payload, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, first, 201, "")
	book := apiclient.Decode[struct{ ID, Slug string }](t, first)
	if book.Slug != "work-friends" {
		t.Fatalf("slug = %q, want work-friends", book.Slug)
	}
	resp, replay := apiclient.DoJSON(t, f.TI, "POST", addressBooksPath, payload, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, replay, 201, "")
	if string(first) != string(replay) {
		t.Fatalf("retry produced a different Address Book: %s", replay)
	}
	delete(headers, "Idempotency-Key")
	resp, body := apiclient.DoJSON(t, f.TI, "POST", addressBooksPath, payload, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	if another := apiclient.Decode[struct{ ID, Slug string }](t, body); another.ID == book.ID || another.Slug != "work-friends-2" {
		t.Fatalf("Address Book slug collision: %s", body)
	}
	resp, body = apiclient.DoJSON(t, f.TI, "POST", addressBooksPath, payload, f.BobCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	if another := apiclient.Decode[struct{ Slug string }](t, body); another.Slug != book.Slug {
		t.Fatalf("Workspace scope did not isolate slugs: %s", body)
	}
}

func TestIndexLetter(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"Alice", "A"},
		{"alice", "A"},
		{"Zed", "Z"},
		{"Élodie", "E"},
		{"élan", "E"},
		{"Åsa", "A"},
		{"ñandú", "N"},
		{"Łukasz", "L"},
		{"Øyvind", "O"},
		{"Đorđe", "D"},
		{"Ðorđe", "D"},
		{"Ægir", "A"},
		{"Œuvre", "O"},
		{"straße", "S"},
		{"Þór", "T"},
		{"ırmak", "I"},
		{"Ａlpha", "A"},
		{"411 Info", "#"},
		{"#1 Support", "#"},
		{"東京", "#"},
		{"Алексей", "#"},
		{"😀 Smile", "#"},
		{"", "#"},
	}
	for _, tc := range cases {
		if got := contacts.IndexLetter(tc.in); got != tc.want {
			t.Errorf("IndexLetter(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestContactsIndexAndBidirectionalCursor(t *testing.T) {
	t.Parallel()
	f := newSingleUserContactsFixture(t)
	headers := apiclient.SameOriginHeaders(f.TI)

	resp, body := apiclient.DoJSON(t, f.TI, "POST", addressBooksPath, map[string]string{"name": "Main"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	book := apiclient.Decode[struct{ ID string }](t, body)

	resp, body = apiclient.DoJSON(t, f.TI, "POST", addressBooksPath, map[string]string{"name": "Other"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	otherBook := apiclient.Decode[struct{ ID string }](t, body)

	listPath := addressBooksPath + "/" + book.ID + "/contacts"
	indexPath := listPath + "/index"

	// Empty Address Book returns zero count and an empty non-null sections array.
	resp, body = apiclient.DoJSON(t, f.TI, "GET", indexPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if !strings.Contains(string(body), `"sections":[]`) {
		t.Fatalf("empty index should serialize sections as []: %s", body)
	}
	emptyIdx := apiclient.Decode[contacts.ContactsIndex](t, body)
	if emptyIdx.TotalCount != 0 || len(emptyIdx.Sections) != 0 || emptyIdx.ContactJump != nil {
		t.Fatalf("unexpected empty index: %+v", emptyIdx)
	}

	// Seed contacts spanning digits (# before A), ASCII A..Z (including [tag]),
	// accented Latin (E and A after Z in SQLite NOCASE walk order), and CJK (# after Z).
	seed := []map[string]string{
		{"first_name": "411", "last_name": "Directory"},
		{"first_name": "Alice", "last_name": "Young"},
		{"first_name": "[VIP] Anna", "last_name": "Bell"},
		{"first_name": "Bob", "last_name": "Stone"},
		{"first_name": "Clara", "last_name": "Mills"},
		{"first_name": "Eva", "last_name": "North"},
		{"first_name": "Zed", "last_name": "Adams"},
		{"first_name": "Åsa", "last_name": "Lind"},
		{"first_name": "Élodie", "last_name": "Dupont"},
		{"first_name": "東京", "last_name": "Office"},
	}
	idsByFirst := map[string]string{}
	for _, c := range seed {
		resp, body = apiclient.DoJSON(t, f.TI, "POST", listPath, c, f.AliceCookie, headers)
		apiclient.AssertStatus(t, resp, body, 201, "")
		created := apiclient.Decode[struct{ ID string }](t, body)
		idsByFirst[c["first_name"]] = created.ID
	}

	// Create one contact in otherBook to verify cross-book same-Workspace contact_id behavior.
	resp, body = apiclient.DoJSON(t, f.TI, "POST", addressBooksPath+"/"+otherBook.ID+"/contacts", map[string]string{"first_name": "OtherBook", "last_name": "Person"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	otherContactID := apiclient.Decode[struct{ ID string }](t, body).ID

	// Create a group containing a subset of contacts in book.
	resp, body = apiclient.DoJSON(t, f.TI, "POST", addressBooksPath+"/"+book.ID+"/groups", map[string]any{
		"name": "Core",
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	createdGroup := apiclient.Decode[struct{ ID, ETag string }](t, body)
	groupID := createdGroup.ID
	patchHeaders := apiclient.SameOriginHeaders(f.TI)
	patchHeaders["If-Match"] = createdGroup.ETag
	resp, body = apiclient.DoJSON(t, f.TI, "PATCH", "/api/v1/contact-groups/"+groupID, map[string]any{
		"add_contact_ids": []string{idsByFirst["Bob"], idsByFirst["Zed"], idsByFirst["Élodie"]},
	}, f.AliceCookie, patchHeaders)
	apiclient.AssertStatus(t, resp, body, 200, "")

	type pagePayload struct {
		Items []struct {
			ID        string `json:"id"`
			FirstName string `json:"first_name"`
			LastName  string `json:"last_name"`
		} `json:"items"`
		NextCursor *string `json:"next_cursor"`
		HasMore    bool    `json:"has_more"`
	}

	// Verify both sort=first and sort=last against full list, section start_cursors, and bidirectional traversal.
	for _, sortMode := range []string{"first", "last"} {
		t.Run("sort_"+sortMode, func(t *testing.T) {
			// Collect full ground-truth ordered IDs via standard forward listing.
			resp, body := apiclient.DoJSON(t, f.TI, "GET", listPath+"?sort="+sortMode+"&limit=50", nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, resp, body, 200, "")
			full := apiclient.Decode[pagePayload](t, body)
			allIDs := make([]string, len(full.Items))
			for i, item := range full.Items {
				allIDs[i] = item.ID
			}
			if len(allIDs) != len(seed) {
				t.Fatalf("full list len = %d, want %d", len(allIDs), len(seed))
			}

			// Fetch index with contact_id targeting Clara.
			targetID := idsByFirst["Clara"]
			resp, body = apiclient.DoJSON(t, f.TI, "GET", indexPath+"?sort="+sortMode+"&contact_id="+url.QueryEscape(targetID), nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, resp, body, 200, "")
			idx := apiclient.Decode[contacts.ContactsIndex](t, body)
			if idx.TotalCount != len(allIDs) {
				t.Fatalf("total_count = %d, want %d", idx.TotalCount, len(allIDs))
			}

			// Verify section offsets and counts partition [0, TotalCount) cleanly.
			cursorOffset := 0
			for _, sec := range idx.Sections {
				if sec.Offset != cursorOffset {
					t.Fatalf("section %+v offset = %d, want %d", sec, sec.Offset, cursorOffset)
				}
				if sec.Count <= 0 || sec.StartCursor == "" {
					t.Fatalf("invalid section %+v", sec)
				}
				cursorOffset += sec.Count
			}
			if cursorOffset != idx.TotalCount {
				t.Fatalf("section counts sum to %d, want %d", cursorOffset, idx.TotalCount)
			}

			if sortMode == "first" {
				// Exact walk order: # (411), A (Alice, Anna), B (Bob), C (Clara), E (Eva), Z (Zed), A (Åsa), E (Élodie), # (東京)
				wantLetters := []string{"#", "A", "B", "C", "E", "Z", "A", "E", "#"}
				gotLetters := make([]string, len(idx.Sections))
				for i, s := range idx.Sections {
					gotLetters[i] = s.Letter
				}
				if !slices.Equal(gotLetters, wantLetters) {
					t.Fatalf("sections letters = %v, want %v", gotLetters, wantLetters)
				}
			}

			// Every section's start_cursor walks forward to allIDs[sec.Offset:] and backward to allIDs[:sec.Offset].
			for _, sec := range idx.Sections {
				// Forward from start_cursor with limit=2.
				var forward []string
				cur := sec.StartCursor
				for {
					resp, body := apiclient.DoJSON(t, f.TI, "GET", listPath+"?sort="+sortMode+"&direction=after&limit=2&cursor="+url.QueryEscape(cur), nil, f.AliceCookie, nil)
					apiclient.AssertStatus(t, resp, body, 200, "")
					p := apiclient.Decode[pagePayload](t, body)
					for _, it := range p.Items {
						forward = append(forward, it.ID)
					}
					if !p.HasMore {
						if p.NextCursor != nil {
							t.Fatalf("expected nil next_cursor when has_more=false")
						}
						break
					}
					if p.NextCursor == nil {
						t.Fatalf("expected next_cursor when has_more=true")
					}
					cur = *p.NextCursor
				}
				if !slices.Equal(forward, allIDs[sec.Offset:]) {
					t.Fatalf("forward from section %s (offset %d) = %v, want %v", sec.Letter, sec.Offset, forward, allIDs[sec.Offset:])
				}

				// Backward from start_cursor with limit=2.
				var backward []string
				cur = sec.StartCursor
				for {
					resp, body := apiclient.DoJSON(t, f.TI, "GET", listPath+"?sort="+sortMode+"&direction=before&limit=2&cursor="+url.QueryEscape(cur), nil, f.AliceCookie, nil)
					apiclient.AssertStatus(t, resp, body, 200, "")
					p := apiclient.Decode[pagePayload](t, body)
					pageIDs := make([]string, len(p.Items))
					for i, it := range p.Items {
						pageIDs[i] = it.ID
					}
					backward = append(pageIDs, backward...)
					if !p.HasMore {
						if p.NextCursor != nil {
							t.Fatalf("expected nil next_cursor when has_more=false on before")
						}
						break
					}
					if p.NextCursor == nil {
						t.Fatalf("expected next_cursor when has_more=true on before")
					}
					cur = *p.NextCursor
				}
				if !slices.Equal(backward, allIDs[:sec.Offset]) {
					t.Fatalf("backward from section %s (offset %d) = %v, want %v", sec.Letter, sec.Offset, backward, allIDs[:sec.Offset])
				}
			}

			// Verify contact_jump offset and cursor match targetID exactly.
			wantOffset := slices.Index(allIDs, targetID)
			if idx.ContactJump == nil || idx.ContactJump.Offset != wantOffset || idx.ContactJump.Cursor == "" {
				t.Fatalf("contact_jump = %+v, want offset %d", idx.ContactJump, wantOffset)
			}
			resp, body = apiclient.DoJSON(t, f.TI, "GET", listPath+"?sort="+sortMode+"&direction=after&limit=1&cursor="+url.QueryEscape(idx.ContactJump.Cursor), nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, resp, body, 200, "")
			afterJump := apiclient.Decode[pagePayload](t, body)
			if len(afterJump.Items) != 1 || afterJump.Items[0].ID != targetID {
				t.Fatalf("after contact_jump returned %+v, want %s", afterJump.Items, targetID)
			}
			resp, body = apiclient.DoJSON(t, f.TI, "GET", listPath+"?sort="+sortMode+"&direction=before&limit=1&cursor="+url.QueryEscape(idx.ContactJump.Cursor), nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, resp, body, 200, "")
			beforeJump := apiclient.Decode[pagePayload](t, body)
			if wantOffset > 0 && (len(beforeJump.Items) != 1 || beforeJump.Items[0].ID != allIDs[wantOffset-1]) {
				t.Fatalf("before contact_jump returned %+v, want %s", beforeJump.Items, allIDs[wantOffset-1])
			}
		})
	}

	// Group-filtered index and bidirectional cursor listing.
	resp, body = apiclient.DoJSON(t, f.TI, "GET", indexPath+"?group_id="+url.QueryEscape(groupID)+"&contact_id="+url.QueryEscape(idsByFirst["Zed"]), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	groupIdx := apiclient.Decode[contacts.ContactsIndex](t, body)
	if groupIdx.TotalCount != 3 || len(groupIdx.Sections) != 3 || groupIdx.ContactJump == nil || groupIdx.ContactJump.Offset != 1 {
		t.Fatalf("unexpected group index: %+v", groupIdx)
	}
	resp, body = apiclient.DoJSON(t, f.TI, "GET", listPath+"?group_id="+url.QueryEscape(groupID)+"&direction=before&limit=5&cursor="+url.QueryEscape(groupIdx.ContactJump.Cursor), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	groupBefore := apiclient.Decode[pagePayload](t, body)
	if len(groupBefore.Items) != 1 || groupBefore.Items[0].ID != idsByFirst["Bob"] || groupBefore.HasMore {
		t.Fatalf("unexpected group direction=before: %+v", groupBefore)
	}

	// Same-Workspace contact_id in another Address Book -> 200 with contact_jump omitted.
	resp, body = apiclient.DoJSON(t, f.TI, "GET", indexPath+"?contact_id="+url.QueryEscape(otherContactID), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if idx := apiclient.Decode[contacts.ContactsIndex](t, body); idx.ContactJump != nil || idx.TotalCount != len(seed) {
		t.Fatalf("cross-book contact_id should omit contact_jump: %+v", idx)
	}

	// Same-Workspace contact_id in this Address Book but not in group_id -> 200 with contact_jump omitted.
	resp, body = apiclient.DoJSON(t, f.TI, "GET", indexPath+"?group_id="+url.QueryEscape(groupID)+"&contact_id="+url.QueryEscape(idsByFirst["Alice"]), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if idx := apiclient.Decode[contacts.ContactsIndex](t, body); idx.ContactJump != nil || idx.TotalCount != 3 {
		t.Fatalf("non-member contact_id should omit contact_jump: %+v", idx)
	}

	// Malformed / nonexistent contact_id -> 404.
	resp, body = apiclient.DoJSON(t, f.TI, "GET", indexPath+"?contact_id=not-a-contact-id", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 404, "not_found")

	// direction=before without cursor -> 400 invalid_cursor.
	resp, body = apiclient.DoJSON(t, f.TI, "GET", listPath+"?direction=before", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 400, "invalid_cursor")

	// Cross-sort cursor rejected with 400 invalid_cursor.
	resp, body = apiclient.DoJSON(t, f.TI, "GET", listPath+"?sort=last&direction=before&cursor="+url.QueryEscape(groupIdx.ContactJump.Cursor), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 400, "invalid_cursor")
}

func TestUnifiedContactsListAndIndexHTTP(t *testing.T) {
	t.Parallel()
	f := newContactsFixture(t)
	headers := apiclient.SameOriginHeaders(f.TI)

	bookA := createAddressBookFor(t, f, f.AliceCookie, "Personal")
	bookB := createAddressBookFor(t, f, f.AliceCookie, "Work")
	bobBook := createAddressBookFor(t, f, f.BobCookie, "Bob Book")

	// Seed Bob's contact to verify unified endpoints never leak across Workspaces.
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, addressBooksPath+"/"+bobBook.ID+"/contacts", map[string]string{
		"first_name": "BobSecret",
		"last_name":  "Isolated",
	}, f.BobCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	bobContactID := apiclient.Decode[struct{ ID string }](t, body).ID

	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, addressBooksPath+"/"+bobBook.ID+"/groups", map[string]string{
		"name": "Bob Group",
	}, f.BobCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	bobGroupID := apiclient.Decode[struct{ ID string }](t, body).ID

	// Seed contacts across both of Alice's books spanning #, A–Z, accented, and non-Latin names.
	type seeded struct {
		bookID string
		first  string
		last   string
	}
	seed := []seeded{
		{bookA.ID, "411", "Info"},
		{bookB.ID, "Alice", "Young"},
		{bookA.ID, "Anna", "Zimmer"},
		{bookB.ID, "Bob", "Brown"},
		{bookA.ID, "Clara", "Mills"},
		{bookB.ID, "Eva", "North"},
		{bookA.ID, "Zed", "Adams"},
		{bookB.ID, "Åsa", "Lind"},
		{bookA.ID, "Élodie", "Dupont"},
		{bookB.ID, "東京", "Office"},
	}
	idsByFirst := map[string]string{}
	bookByID := map[string]string{}
	for _, c := range seed {
		resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, addressBooksPath+"/"+c.bookID+"/contacts", map[string]string{
			"first_name": c.first,
			"last_name":  c.last,
		}, f.AliceCookie, headers)
		apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
		created := apiclient.Decode[struct {
			ID            string `json:"id"`
			AddressBookID string `json:"address_book_id"`
		}](t, body)
		if created.AddressBookID != c.bookID {
			t.Fatalf("created contact address_book_id = %q, want %q", created.AddressBookID, c.bookID)
		}
		idsByFirst[c.first] = created.ID
		bookByID[created.ID] = c.bookID
	}

	// Create a Contact Group in bookA containing Anna and Zed.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, addressBooksPath+"/"+bookA.ID+"/groups", map[string]string{
		"name": "Inner Circle",
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	group := apiclient.Decode[struct{ ID, ETag string }](t, body)
	patchHeaders := apiclient.SameOriginHeaders(f.TI)
	patchHeaders["If-Match"] = group.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, "/api/v1/contact-groups/"+group.ID, map[string]any{
		"add_contact_ids": []string{idsByFirst["Anna"], idsByFirst["Zed"]},
	}, f.AliceCookie, patchHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")

	type pagePayload struct {
		Items []struct {
			ID            string `json:"id"`
			AddressBookID string `json:"address_book_id"`
			FirstName     string `json:"first_name"`
			LastName      string `json:"last_name"`
		} `json:"items"`
		NextCursor *string `json:"next_cursor"`
		HasMore    bool    `json:"has_more"`
	}

	// Per-book list responses must also include address_book_id on every ContactSummary.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, addressBooksPath+"/"+bookA.ID+"/contacts?limit=50", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	perBookPage := apiclient.Decode[pagePayload](t, body)
	if len(perBookPage.Items) != 5 {
		t.Fatalf("per-book len = %d, want 5", len(perBookPage.Items))
	}
	for _, it := range perBookPage.Items {
		if it.AddressBookID != bookA.ID {
			t.Fatalf("per-book item %s address_book_id = %q, want %q", it.ID, it.AddressBookID, bookA.ID)
		}
	}

	unifiedListPath := contactsPath
	unifiedIndexPath := contactsPath + "/index"

	for _, sortMode := range []string{"first", "last"} {
		t.Run("sort_"+sortMode, func(t *testing.T) {
			resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, unifiedListPath+"?sort="+sortMode+"&limit=50", nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
			full := apiclient.Decode[pagePayload](t, body)
			if len(full.Items) != len(seed) {
				t.Fatalf("unified list len = %d, want %d", len(full.Items), len(seed))
			}
			allIDs := make([]string, len(full.Items))
			for i, it := range full.Items {
				allIDs[i] = it.ID
				if it.AddressBookID != bookByID[it.ID] {
					t.Fatalf("unified item %s address_book_id = %q, want %q", it.ID, it.AddressBookID, bookByID[it.ID])
				}
			}

			// Verify cross-book sort order explicitly.
			if sortMode == "first" {
				wantFirstOrder := []string{
					idsByFirst["411"], idsByFirst["Alice"], idsByFirst["Anna"], idsByFirst["Bob"],
					idsByFirst["Clara"], idsByFirst["Eva"], idsByFirst["Zed"], idsByFirst["Åsa"],
					idsByFirst["Élodie"], idsByFirst["東京"],
				}
				if !slices.Equal(allIDs, wantFirstOrder) {
					t.Fatalf("sort=first order = %v, want %v", allIDs, wantFirstOrder)
				}
			} else {
				wantLastOrder := []string{
					idsByFirst["Zed"], idsByFirst["Bob"], idsByFirst["Élodie"], idsByFirst["411"],
					idsByFirst["Åsa"], idsByFirst["Clara"], idsByFirst["Eva"], idsByFirst["東京"],
					idsByFirst["Alice"], idsByFirst["Anna"],
				}
				if !slices.Equal(allIDs, wantLastOrder) {
					t.Fatalf("sort=last order = %v, want %v", allIDs, wantLastOrder)
				}
			}

			// Fetch unified index with contact_id jump targeting Clara.
			targetID := idsByFirst["Clara"]
			resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, unifiedIndexPath+"?sort="+sortMode+"&contact_id="+url.QueryEscape(targetID), nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
			idx := apiclient.Decode[contacts.ContactsIndex](t, body)
			if idx.TotalCount != len(seed) {
				t.Fatalf("unified index total_count = %d, want %d", idx.TotalCount, len(seed))
			}

			// Every section start_cursor walks forward and backward across both books.
			for _, sec := range idx.Sections {
				var forward []string
				cur := sec.StartCursor
				for {
					resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, unifiedListPath+"?sort="+sortMode+"&direction=after&limit=2&cursor="+url.QueryEscape(cur), nil, f.AliceCookie, nil)
					apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
					p := apiclient.Decode[pagePayload](t, body)
					for _, it := range p.Items {
						if it.AddressBookID != bookByID[it.ID] {
							t.Fatalf("paged item %s address_book_id = %q, want %q", it.ID, it.AddressBookID, bookByID[it.ID])
						}
						forward = append(forward, it.ID)
					}
					if !p.HasMore {
						break
					}
					cur = *p.NextCursor
				}
				if !slices.Equal(forward, allIDs[sec.Offset:]) {
					t.Fatalf("forward from section %s (offset %d) = %v, want %v", sec.Letter, sec.Offset, forward, allIDs[sec.Offset:])
				}

				var backward []string
				cur = sec.StartCursor
				for {
					resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, unifiedListPath+"?sort="+sortMode+"&direction=before&limit=2&cursor="+url.QueryEscape(cur), nil, f.AliceCookie, nil)
					apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
					p := apiclient.Decode[pagePayload](t, body)
					pageIDs := make([]string, len(p.Items))
					for i, it := range p.Items {
						pageIDs[i] = it.ID
					}
					backward = append(pageIDs, backward...)
					if !p.HasMore {
						break
					}
					cur = *p.NextCursor
				}
				if !slices.Equal(backward, allIDs[:sec.Offset]) {
					t.Fatalf("backward from section %s (offset %d) = %v, want %v", sec.Letter, sec.Offset, backward, allIDs[:sec.Offset])
				}
			}

			// Verify contact_jump cursor lands on targetID (after) and predecessor (before).
			wantOffset := slices.Index(allIDs, targetID)
			if idx.ContactJump == nil || idx.ContactJump.Offset != wantOffset || idx.ContactJump.Cursor == "" {
				t.Fatalf("unified contact_jump = %+v, want offset %d", idx.ContactJump, wantOffset)
			}
			resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, unifiedListPath+"?sort="+sortMode+"&direction=after&limit=1&cursor="+url.QueryEscape(idx.ContactJump.Cursor), nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
			afterJump := apiclient.Decode[pagePayload](t, body)
			if len(afterJump.Items) != 1 || afterJump.Items[0].ID != targetID {
				t.Fatalf("after contact_jump = %+v, want %s", afterJump.Items, targetID)
			}
			resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, unifiedListPath+"?sort="+sortMode+"&direction=before&limit=1&cursor="+url.QueryEscape(idx.ContactJump.Cursor), nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
			beforeJump := apiclient.Decode[pagePayload](t, body)
			if len(beforeJump.Items) != 1 || beforeJump.Items[0].ID != allIDs[wantOffset-1] {
				t.Fatalf("before contact_jump = %+v, want %s", beforeJump.Items, allIDs[wantOffset-1])
			}
		})
	}

	// Group filter on unified list and index.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, unifiedIndexPath+"?group_id="+url.QueryEscape(group.ID)+"&contact_id="+url.QueryEscape(idsByFirst["Zed"]), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	groupIdx := apiclient.Decode[contacts.ContactsIndex](t, body)
	if groupIdx.TotalCount != 2 || groupIdx.ContactJump == nil || groupIdx.ContactJump.Offset != 1 {
		t.Fatalf("unified group index = %+v, want total=2 jump offset=1", groupIdx)
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, unifiedListPath+"?group_id="+url.QueryEscape(group.ID)+"&direction=before&limit=5&cursor="+url.QueryEscape(groupIdx.ContactJump.Cursor), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	groupBefore := apiclient.Decode[pagePayload](t, body)
	if len(groupBefore.Items) != 1 || groupBefore.Items[0].ID != idsByFirst["Anna"] || groupBefore.Items[0].AddressBookID != bookA.ID {
		t.Fatalf("unified group before = %+v, want Anna in bookA", groupBefore.Items)
	}

	// Per-book cursor must not be accepted on unified endpoint and vice versa.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, addressBooksPath+"/"+bookA.ID+"/contacts/index", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	perBookIdx := apiclient.Decode[contacts.ContactsIndex](t, body)
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, unifiedListPath+"?cursor="+url.QueryEscape(perBookIdx.Sections[0].StartCursor), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusBadRequest, "invalid_cursor")

	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, addressBooksPath+"/"+bookA.ID+"/contacts?cursor="+url.QueryEscape(groupIdx.ContactJump.Cursor), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusBadRequest, "invalid_cursor")

	// Cross-Workspace isolation: Alice cannot pass Bob's group_id or contact_id;
	// Bob's unified list and index only see Bob's single contact.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, unifiedListPath+"?group_id="+url.QueryEscape(bobGroupID), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusNotFound, "not_found")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, unifiedIndexPath+"?contact_id="+url.QueryEscape(bobContactID), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusNotFound, "not_found")

	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, unifiedListPath, nil, f.BobCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	bobUnified := apiclient.Decode[pagePayload](t, body)
	if len(bobUnified.Items) != 1 || bobUnified.Items[0].ID != bobContactID || bobUnified.Items[0].AddressBookID != bobBook.ID {
		t.Fatalf("Bob unified contacts leaked Alice's rows: %+v", bobUnified.Items)
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, unifiedIndexPath, nil, f.BobCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	if bobIdx := apiclient.Decode[contacts.ContactsIndex](t, body); bobIdx.TotalCount != 1 {
		t.Fatalf("Bob unified index total_count = %d, want 1", bobIdx.TotalCount)
	}
}

package app_test

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

const unifiedSearchPath = "/api/v1/search"

type unifiedSearchResponse struct {
	Calendar []calendarSearchHit   `json:"calendar"`
	Contacts []contactSearchHit    `json:"contacts"`
	Drive    []drive.SearchHit     `json:"drive"`
	Mail     []mail.MailSearchHit  `json:"mail"`
	Notes    []drive.NoteSearchHit `json:"notes"`
	Tasks    []tasks.TaskSearchHit `json:"tasks"`
}

func searchWorkspace(t *testing.T, f isolationFixture, cookie *http.Cookie, headers map[string]string, query url.Values) unifiedSearchResponse {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, unifiedSearchPath+"?"+query.Encode(), nil, cookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("search cache policy = %q", got)
	}
	return decodeIsolation[unifiedSearchResponse](t, body)
}

// TestUnifiedSearchHTTP exercises unified search grouping, partial-service
// availability, pillar prefixes/limits, workspace/share isolation, and Tasks
// ref pinning on one shared TestInstance (using distinct query terms per case).
func TestUnifiedSearchHTTP(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	t.Run("tasks_pinning_kinds_and_limits", func(t *testing.T) {
		// Create 21 tasks so we can test default=5, multi-kind max=10, single-kind max=20.
		t1 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Aurora primary task"})
		t2 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Aurora notes about T-01 and T-01"})
		for i := 3; i <= 21; i++ {
			createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": fmt.Sprintf("Aurora item %d", i)})
		}
		for i := range 12 {
			createNoteHTTP(t, f, map[string]any{"name": fmt.Sprintf("AuroraNote%d.md", i), "content": "Aurora T-01 cross ref"}, nil)
		}
		successfulUpload(t, f, "", "Aurora File.txt", []byte("Aurora file body"), nil)

		// 1. Exact T- ref pins T-01 first anywhere in Unified Search (any case / leading zeros).
		for _, q := range []string{"T-01", "t-1", "T-0001"} {
			got := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {q}})
			if len(got.Tasks) < 2 || got.Tasks[0].ID != t1.ID || !got.Tasks[0].Pinned || got.Tasks[1].ID != t2.ID {
				t.Fatalf("unscoped %q tasks = %+v, want pinned %s then %s", q, got.Tasks, t1.Ref, t2.Ref)
			}
		}

		// 2. Bare number "1" does NOT pin T-01 in unscoped Unified Search,
		//    but DOES pin T-01 when scoped via tasks:1 or kinds=task.
		unscopedOne := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"1"}})
		for _, hit := range unscopedOne.Tasks {
			if hit.ID == t1.ID || hit.Pinned {
				t.Fatalf("unscoped bare '1' should not match or pin T-01: %+v", unscopedOne.Tasks)
			}
		}
		prefixOne := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"tasks:1"}})
		if len(prefixOne.Tasks) == 0 || prefixOne.Tasks[0].ID != t1.ID || !prefixOne.Tasks[0].Pinned {
			t.Fatalf("tasks:1 should pin T-01, got %+v", prefixOne.Tasks)
		}
		kindTaskOne := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"1"}, "kinds": {"task"}})
		if len(kindTaskOne.Tasks) == 0 || kindTaskOne.Tasks[0].ID != t1.ID || !kindTaskOne.Tasks[0].Pinned {
			t.Fatalf("kinds=task bare '1' should pin T-01, got %+v", kindTaskOne.Tasks)
		}

		// 3. Default limit stays 5 without kinds (and limit=6 is rejected with 422).
		def := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"aurora"}})
		if len(def.Tasks) != 5 || len(def.Notes) != 5 {
			t.Fatalf("default limits = (tasks=%d, notes=%d), want (5, 5)", len(def.Tasks), len(def.Notes))
		}
		resp, raw := doJSONReq(t, f.ti, http.MethodGet, unifiedSearchPath+"?q=aurora&limit=6", nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "validation_failed")

		// 4. Multiple kinds filter narrows results and permits limit up to 10 (11 -> 422).
		multi := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"aurora"}, "kinds": {"note,task"}, "limit": {"10"}})
		if len(multi.Tasks) != 10 || len(multi.Notes) != 10 || len(multi.Drive) != 0 || len(multi.Calendar) != 0 || len(multi.Contacts) != 0 {
			t.Fatalf("kinds=note,task limit=10 = (tasks=%d notes=%d drive=%d), want (10, 10, 0)", len(multi.Tasks), len(multi.Notes), len(multi.Drive))
		}
		resp, raw = doJSONReq(t, f.ti, http.MethodGet, unifiedSearchPath+"?q=aurora&kinds=note,task&limit=11", nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "validation_failed")

		// 5. Single kind filter permits limit up to 20 (21 -> 422).
		single := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"aurora"}, "kinds": {"task"}, "limit": {"20"}})
		if len(single.Tasks) != 20 || len(single.Notes) != 0 || len(single.Drive) != 0 {
			t.Fatalf("kinds=task limit=20 = (tasks=%d notes=%d drive=%d), want (20, 0, 0)", len(single.Tasks), len(single.Notes), len(single.Drive))
		}
		resp, raw = doJSONReq(t, f.ti, http.MethodGet, unifiedSearchPath+"?q=aurora&kinds=task&limit=21", nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "")

		// 6. Unknown kind or malformed kinds list returns 422.
		for _, badKinds := range []string{"bogus", "task,", "note,tasks"} {
			resp, raw = doJSONReq(t, f.ti, http.MethodGet, unifiedSearchPath+"?"+url.Values{"q": {"aurora"}, "kinds": {badKinds}}.Encode(), nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "validation_failed")
		}

		// 7. Disjoint prefix + kinds returns empty arrays cleanly.
		disjoint := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"tasks:aurora"}, "kinds": {"note"}})
		if len(disjoint.Tasks) != 0 || len(disjoint.Notes) != 0 {
			t.Fatalf("disjoint prefix + kinds should return empty arrays, got %+v", disjoint)
		}

		// 8. An unknown timezone on Unified Search degrades gracefully without failing other pillars.
		badTZ := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"aurora"}, "timezone": {"Mars/Olympus"}})
		if len(badTZ.Tasks) != 5 || len(badTZ.Notes) != 5 {
			t.Fatalf("unknown timezone on unified search = (tasks=%d, notes=%d), want (5, 5)", len(badTZ.Tasks), len(badTZ.Notes))
		}

		// 9. Partial T-0 prefix matches T-01..T-09 in Unified Search (unpinned, capped by limit),
		//    and T-1 pins T-01 while matching T-10..T-19 (with kinds=task allowing higher limits).
		t0 := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"T-0"}, "kinds": {"task"}, "limit": {"20"}})
		wantT0 := []string{"T-01", "T-02", "T-03", "T-04", "T-05", "T-06", "T-07", "T-08", "T-09"}
		gotT0 := make([]string, len(t0.Tasks))
		for i, hit := range t0.Tasks {
			gotT0[i] = hit.Ref
			if hit.Pinned {
				t.Fatalf("unified search T-0 should not pin %s", hit.Ref)
			}
		}
		slices.Sort(gotT0)
		if !slices.Equal(gotT0, wantT0) {
			t.Fatalf("unified search T-0 = %v, want %v", gotT0, wantT0)
		}

		t1Res := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"T-1"}, "kinds": {"task"}, "limit": {"20"}})
		if len(t1Res.Tasks) == 0 || t1Res.Tasks[0].ID != t1.ID || !t1Res.Tasks[0].Pinned {
			t.Fatalf("unified search T-1 first hit = %+v, want pinned %s", t1Res.Tasks, t1.Ref)
		}
		gotT1 := make([]string, len(t1Res.Tasks))
		for i, hit := range t1Res.Tasks {
			gotT1[i] = hit.Ref
		}
		for _, wantRef := range []string{"T-01", "T-02", "T-10", "T-11", "T-19"} {
			if !slices.Contains(gotT1, wantRef) {
				t.Fatalf("unified search T-1 missing %s in %v", wantRef, gotT1)
			}
		}
	})

	t.Run("groups_matches_and_deduplicates_notes", func(t *testing.T) {
		file := successfulUpload(t, f, "", "Café Budget.txt", []byte("Annual budget"), nil)
		note := createNoteHTTP(t, f, map[string]any{
			"name": "Café.md", "content": "🌲 Café with `<img src=x>`.",
		}, nil)
		book := groupBook(t, f, "Local Contacts")
		contactID, _ := groupContact(t, f, book, "Café Baker")
		cal := createCalendarHTTP(t, f)
		event := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "start": "2027-03-14", "summary": "Café Event"}, "")
		task := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Café Errand"})
		query := url.Values{"q": {"caf"}, "limit": {"1"}}
		if got := searchDrive(t, f.ti, f.aliceCookie, nil, query); got.TotalCount != 2 || len(got.Items) != 1 || got.Items[0].ID != note.ID {
			t.Fatalf("expected the Note to rank first among two Drive matches: %+v", got)
		}
		got := searchWorkspace(t, f, f.aliceCookie, nil, query)
		if len(got.Drive) != 1 || got.Drive[0].ID != file.ID || len(got.Notes) != 1 || got.Notes[0].ID != note.ID ||
			len(got.Contacts) != 1 || got.Contacts[0].ID != contactID || len(got.Calendar) != 1 || got.Calendar[0].ID != event.ID ||
			len(got.Tasks) != 1 || got.Tasks[0].ID != task.ID {
			t.Fatalf("grouped matches = %+v, want Drive %s, Notes %s, Contacts %s, Calendar %s and Tasks %s", got, file.ID, note.ID, contactID, event.ID, task.ID)
		}
		selected := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {" CaLeNdAr:caf"}})
		if len(selected.Calendar) != 1 || selected.Calendar[0].ID != event.ID ||
			len(selected.Drive)+len(selected.Notes)+len(selected.Contacts)+len(selected.Tasks) != 0 {
			t.Fatalf("Calendar selector: %+v", selected)
		}
		selectedTasks := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {" TaSkS:caf"}})
		if len(selectedTasks.Tasks) != 1 || selectedTasks.Tasks[0].ID != task.ID ||
			len(selectedTasks.Drive)+len(selectedTasks.Notes)+len(selectedTasks.Contacts)+len(selectedTasks.Calendar) != 0 {
			t.Fatalf("Tasks selector: %+v", selectedTasks)
		}
		if name := got.Drive[0].NameHighlight; name.Text != "Café Budget.txt" || len(name.Spans) != 1 || name.Spans[0] != (drive.HighlightSpan{Start: 0, End: 4}) {
			t.Fatalf("Drive name highlight = %+v", name)
		}
		if snippet := got.Notes[0].Snippet; snippet == nil || snippet.Text != "🌲 Café with <img src=x>." || len(snippet.Spans) != 1 || snippet.Spans[0] != (drive.HighlightSpan{Start: 2, End: 6}) {
			t.Fatalf("plain-text Note excerpt and code point highlight = %+v", snippet)
		}
	})

	t.Run("only_one_service_available", func(t *testing.T) {
		book := groupBook(t, f, "Local Contacts")
		contactID, _ := groupContact(t, f, book, "Quartz Baker")
		file := successfulUpload(t, f, "", "Quartz Budget.txt", []byte("Annual budget"), nil)
		event := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": createCalendarHTTP(t, f).ID, "start": "2027-03-14", "summary": "Quartz review"}, "")
		task := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Quartz checklist"})
		auth := testHeaderAuthenticator(map[string]*authctx.Principal{
			"alice": {UserID: f.alice.ID, WorkspaceID: f.alice.WorkspaceID, AuthKind: authctx.AuthKindSession},
		})

		for _, tc := range []struct {
			name        string
			deps        httpapi.Dependencies
			available   []string
			unavailable []string
		}{
			{"Contacts and Calendar only", httpapi.Dependencies{Contacts: f.ti.Instance.Contacts, Calendar: f.ti.Instance.Calendar}, []string{"contacts", "calendar"}, []string{"drive", "tasks"}},
			{"Drive only", httpapi.Dependencies{Drive: f.ti.Instance.Drive}, []string{"drive"}, []string{"contacts", "calendar", "tasks"}},
			{"Tasks only", httpapi.Dependencies{Tasks: f.ti.Instance.Tasks}, []string{"tasks"}, []string{"drive", "contacts", "calendar"}},
		} {
			t.Run(tc.name, func(t *testing.T) {
				tc.deps.Authenticator = func() authctx.Authenticator { return auth }
				router, err := httpapi.NewRouter(tc.deps)
				if err != nil {
					t.Fatal(err)
				}
				check := func(query string, wantStatus int) unifiedSearchResponse {
					t.Helper()
					req := httptest.NewRequest("GET", unifiedSearchPath+"?"+url.Values{"q": {query}}.Encode(), nil)
					req.Header.Set("X-Test-Token", "alice")
					rec := httptest.NewRecorder()
					router.Handler.ServeHTTP(rec, req)
					if rec.Code != wantStatus {
						t.Fatalf("search for %q: got %d, want %d: %s", query, rec.Code, wantStatus, rec.Body)
					}
					if wantStatus != 200 {
						return unifiedSearchResponse{}
					}
					return decodeIsolation[unifiedSearchResponse](t, rec.Body.Bytes())
				}
				got := check("quartz", 200)
				if tc.available[0] == "contacts" && (len(got.Contacts) != 1 || got.Contacts[0].ID != contactID ||
					len(got.Calendar) != 1 || got.Calendar[0].ID != event.ID || len(got.Drive)+len(got.Notes)+len(got.Tasks) != 0) {
					t.Fatalf("Contacts and Calendar results with no Drive service: %+v", got)
				}
				if tc.available[0] == "drive" && (len(got.Drive) != 1 || got.Drive[0].ID != file.ID || len(got.Contacts)+len(got.Calendar)+len(got.Tasks) != 0) {
					t.Fatalf("Drive results with no database service: %+v", got)
				}
				if tc.available[0] == "tasks" && (len(got.Tasks) != 1 || got.Tasks[0].ID != task.ID || len(got.Drive)+len(got.Notes)+len(got.Contacts)+len(got.Calendar) != 0) {
					t.Fatalf("Tasks results with only Tasks service: %+v", got)
				}
				for _, pillar := range tc.available {
					got := check(pillar+":quartz", 200)
					if found := len(got.Drive) + len(got.Contacts) + len(got.Calendar) + len(got.Tasks); found != 1 {
						t.Fatalf("%s selector returned %d results: %+v", pillar, found, got)
					}
				}
				for _, pillar := range tc.unavailable {
					check(pillar+":quartz", 503)
				}
			})
		}
	})

	t.Run("prefixes_and_limits", func(t *testing.T) {
		file := successfulUpload(t, f, "", "Café Atlas.txt", []byte("🌲 <em>cedar</em> grove"), nil)
		note := createNoteHTTP(t, f, map[string]any{"name": "Café Atlas.md", "content": "A cedar grove #field."}, nil)
		waitForDriveBodyHit(t, f, "cedar", file.ID)

		search := func(query string) unifiedSearchResponse {
			t.Helper()
			return searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {query}})
		}
		got := search(`  DrIvE:"cafe atlas" ext:md`)
		if len(got.Drive) != 1 || got.Drive[0].ID != note.ID || got.Notes == nil || len(got.Notes) != 0 {
			t.Fatalf("Drive prefix did not select the Note's Drive metadata exclusively: %+v", got)
		}
		got = search(`notes: "cedar grove" tag:field -draft`)
		if len(got.Notes) != 1 || got.Notes[0].ID != note.ID || got.Drive == nil || len(got.Drive) != 0 {
			t.Fatalf("Notes prefix did not preserve the Notes query grammar: %+v", got)
		}
		got = search("drive: ced")
		if len(got.Drive) != 1 || got.Drive[0].ID != file.ID {
			t.Fatalf("Drive text search returned %+v", got)
		}
		if snippet := got.Drive[0].BodySnippet; snippet == nil || snippet.Text != "🌲 <em>cedar</em> grove" || len(snippet.Spans) != 1 || snippet.Spans[0] != (drive.HighlightSpan{Start: 6, End: 11}) {
			t.Fatalf("plain-text Drive excerpt and code point highlight = %+v", snippet)
		}

		for _, query := range []string{"", " \t ", "notes:", "drive: ", "contacts:", "calendar:", "tasks:"} {
			if got := search(query); got.Notes == nil || got.Drive == nil || got.Contacts == nil || got.Calendar == nil || got.Tasks == nil || len(got.Notes)+len(got.Drive)+len(got.Contacts)+len(got.Calendar)+len(got.Tasks) != 0 {
				t.Fatalf("blank term %q should return empty arrays: %+v", query, got)
			}
		}
		for i := range 6 {
			driveCreateFolder(t, f, "", fmt.Sprintf("Hazel grove observations folder %d", i), nil)
			createNoteHTTP(t, f, map[string]any{"name": fmt.Sprintf("Hazel%d.md", i)}, nil)
		}
		got = search("hazel")
		if len(got.Drive) != 5 || len(got.Notes) != 5 {
			t.Fatalf("default result cap per pillar = (%d, %d), want (5, 5)", len(got.Drive), len(got.Notes))
		}
		isReturnedNote := func(hit drive.SearchHit) bool {
			return slices.ContainsFunc(got.Notes, func(note drive.NoteSearchHit) bool { return note.ID == hit.ID })
		}
		driveOnly := search("drive: hazel")
		overlap := 0
		for _, hit := range driveOnly.Drive {
			if isReturnedNote(hit) {
				overlap++
			}
		}
		if overlap < 2 || slices.ContainsFunc(got.Drive, isReturnedNote) {
			t.Fatalf("expected the unified Drive group to replace at least two overlapping hits, got %d overlaps before deduplication", overlap)
		}
		resp, raw := doJSONReq(t, f.ti, http.MethodGet, unifiedSearchPath+"?q=hazel&limit=6", nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "")
	})

	t.Run("workspace_and_share_boundaries", func(t *testing.T) {
		seed := func(cookie *http.Cookie, owner string) (drive.UploadResult, drive.NoteDocument) {
			t.Helper()
			ownerFixture := isolationFixture{ti: f.ti, aliceCookie: cookie}
			file := successfulUpload(t, ownerFixture, "", "Compass "+owner+".txt", nil, nil)
			note := createNoteHTTP(t, ownerFixture, map[string]any{
				"name": "Journal.md", "content": "Compass coordinates for " + owner,
			}, nil)
			return file, note
		}
		aliceFile, aliceNote := seed(f.aliceCookie, "alicesurvey")
		bobFile, bobNote := seed(f.bobCookie, "bobsurvey")
		adminFile, adminNote := seed(f.adminCookie, "adminsurvey")
		status, tokens := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.bobCookie, "workspace:read"))
		if status != http.StatusOK || tokens.Access == "" {
			t.Fatalf("OAuth token exchange status %d", status)
		}
		for _, caller := range []struct {
			name    string
			cookie  *http.Cookie
			headers map[string]string
			fileID  string
			noteID  string
		}{
			{"Alice session", f.aliceCookie, nil, aliceFile.ID, aliceNote.ID},
			{"Bob session", f.bobCookie, nil, bobFile.ID, bobNote.ID},
			{"Bob Bearer", nil, bearer(tokens.Access), bobFile.ID, bobNote.ID},
			{"Admin session", f.adminCookie, nil, adminFile.ID, adminNote.ID},
		} {
			t.Run(caller.name, func(t *testing.T) {
				query := url.Values{"q": {"compass"}, "workspace_id": {f.alice.WorkspaceID}}
				got := searchWorkspace(t, f, caller.cookie, caller.headers, query)
				if len(got.Drive) != 1 || got.Drive[0].ID != caller.fileID || len(got.Notes) != 1 || got.Notes[0].ID != caller.noteID {
					t.Fatalf("Workspace scope mismatch: %+v", got)
				}
				if caller.cookie != f.aliceCookie {
					query.Set("q", "alicesurvey")
					if got := searchWorkspace(t, f, caller.cookie, caller.headers, query); len(got.Drive) != 0 || len(got.Notes) != 0 {
						t.Fatalf("foreign term returned private matches: %+v", got)
					}
				}
			})
		}

		link := createShareLinkForTest(t, f, aliceFile.ID, "Compass share")
		shareToken := extractShareToken(t, link.URL)
		public := "/api/v1/public/shares/" + shareToken
		resp, raw := doJSONReq(t, f.ti, http.MethodGet, public, nil, nil, nil)
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		resp, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/search?q=compass", nil, nil, nil)
		assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
		resp, raw = doJSONReq(t, f.ti, http.MethodGet, unifiedSearchPath+"?q=compass", nil, nil, bearer(shareToken))
		assertAccountStatus(t, resp, raw, http.StatusUnauthorized, "unauthenticated")
		resp, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/admin/search?q=compass", nil, f.adminCookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
	})

	t.Run("universal_tag_search_and_in_app_scoping", func(t *testing.T) {
		// Seed across all 6 pillars with a shared tag/term ("kestrel", "#project-x") plus
		// plain-text fallback markers (#828, #foo!, "#project-x").
		projNote := createNoteHTTP(t, f, map[string]any{
			"name":    "KestrelNote.md",
			"content": "# Kestrel Plan\n\n#project-x/alpha #828 `#foo!` `\"#project-x\"` kestrel note body.\n",
		}, nil)
		archNote := createNoteHTTP(t, f, map[string]any{
			"name":    "KestrelArchivedNote.md",
			"content": "# Kestrel Old\n\n#archive kestrel old note.\n",
		}, nil)
		projFile := successfulUpload(t, f, "", "kestrel-brief.txt", []byte("kestrel #828 #foo! \"#project-x\" kestrelprojbodyready file body"), nil).Item
		setDriveItemTagsHTTP(t, f, f.aliceCookie, projFile.ID, []string{"project-x", "shared-doc"}, false)
		waitForDriveBodyHit(t, f, "kestrelprojbodyready", projFile.ID)

		archFile := successfulUpload(t, f, "", "kestrel-old.txt", []byte("kestrel archived kestrelarchbodyready file body"), nil).Item
		setDriveItemTagsHTTP(t, f, f.aliceCookie, archFile.ID, []string{"archive"}, false)
		waitForDriveBodyHit(t, f, "kestrelarchbodyready", archFile.ID)

		trashedFile := successfulUpload(t, f, "", "kestrel-trash.txt", []byte("trashed kestrel"), nil).Item
		setDriveItemTagsHTTP(t, f, f.aliceCookie, trashedFile.ID, []string{"trashed-proj"}, false)
		trashDriveSelection(t, f, trashedFile.ID)

		projTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
			"title":       "Kestrel task #828 #foo!",
			"description": `Literal "#project-x" description.`,
			"tags":        []string{"project-x/beta"},
		})
		archTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
			"title": "Kestrel archived task",
			"tags":  []string{"archive", "arch-proj"},
		})
		resp, raw := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+archTask.ID+"/archive", nil, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, raw, http.StatusOK, "")

		// Mail message in account named "Unified Mail" containing literal "#project-x", "#828", "#foo!", "kestrel".
		mailIDs := seedUnifiedSearchMailAccountAndMessages(t, f.ti, f.alice.WorkspaceID, "workmail@example.test", []struct {
			subject string
			body    string
		}{
			{subject: "Kestrel #project-x update #828", body: `Notes on #project-x, "#project-x", #828, #foo!, and kestrel.`},
		})
		mailID := mailIDs[0]

		book := groupBook(t, f, "Kestrel Contacts")
		contactID, _ := groupContact(t, f, book, "Kestrel #project-x #828 #foo! Contact")
		cal := createCalendarHTTP(t, f)
		event := createCalendarEventHTTP(t, f, map[string]string{
			"calendar_id": cal.ID,
			"start":       "2027-04-10",
			"summary":     "Kestrel #project-x #828 #foo! Event",
		}, "")

		// 1. Unscoped #tag and tag: restrict fan-out strictly to Notes, Tasks, and Drive
		//    (zero Mail, Calendar, or Contacts hits), preserve Note/Drive dedupe, and populate tags[].
		for _, q := range []string{"#project-x", "tag:project-x"} {
			got := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {q}})
			if len(got.Mail) != 0 || len(got.Calendar) != 0 || len(got.Contacts) != 0 {
				t.Fatalf("unscoped %q leaked non-tag pillars: mail=%d cal=%d contacts=%d", q, len(got.Mail), len(got.Calendar), len(got.Contacts))
			}
			if len(got.Notes) != 1 || got.Notes[0].ID != projNote.ID || !slices.Equal(got.Notes[0].Tags, []string{"project-x/alpha"}) {
				t.Fatalf("unscoped %q notes = %+v, want %s with [project-x/alpha]", q, got.Notes, projNote.ID)
			}
			if len(got.Drive) != 1 || got.Drive[0].ID != projFile.ID || !slices.Equal(got.Drive[0].Tags, []string{"project-x", "shared-doc"}) {
				t.Fatalf("unscoped %q drive = %+v, want %s with [project-x shared-doc]", q, got.Drive, projFile.ID)
			}
			if len(got.Tasks) != 1 || got.Tasks[0].ID != projTask.ID || !slices.Equal(got.Tasks[0].Tags, []string{"project-x/beta"}) {
				t.Fatalf("unscoped %q tasks = %+v, want %s with [project-x/beta]", q, got.Tasks, projTask.ID)
			}
		}

		// 2. Unscoped negative-only tag filter (-#archive / -tag:archive) also restricts fan-out
		//    to Notes, Tasks, and Drive AND preserves Note Folder .md ownership so the #archive Note
		//    never leaks into Drive hits.
		for _, q := range []string{"-#archive kestrel", "-tag:archive kestrel"} {
			got := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {q}})
			if len(got.Mail) != 0 || len(got.Calendar) != 0 || len(got.Contacts) != 0 {
				t.Fatalf("unscoped %q leaked non-tag pillars: mail=%d cal=%d contacts=%d", q, len(got.Mail), len(got.Calendar), len(got.Contacts))
			}
			if len(got.Notes) != 1 || got.Notes[0].ID != projNote.ID {
				t.Fatalf("unscoped %q notes = %+v, want only %s (excluding %s)", q, got.Notes, projNote.ID, archNote.ID)
			}
			if len(got.Drive) != 1 || got.Drive[0].ID != projFile.ID {
				t.Fatalf("unscoped %q drive = %+v, want only %s (excluding %s and Note Folder .md %s)", q, got.Drive, projFile.ID, archFile.ID, archNote.ID)
			}
			if len(got.Tasks) != 1 || got.Tasks[0].ID != projTask.ID {
				t.Fatalf("unscoped %q tasks = %+v, want only %s", q, got.Tasks, projTask.ID)
			}
		}

		// 3. Leading in:<app> scope tokens (including in:email alias and bare-number Task pinning).
		inNotes := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"in:notes #project-x"}})
		if len(inNotes.Notes) != 1 || inNotes.Notes[0].ID != projNote.ID || len(inNotes.Drive)+len(inNotes.Tasks)+len(inNotes.Mail)+len(inNotes.Calendar)+len(inNotes.Contacts) != 0 {
			t.Fatalf("in:notes #project-x = %+v", inNotes)
		}
		inDrive := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"In:Drive #project-x"}})
		if len(inDrive.Drive) != 1 || inDrive.Drive[0].ID != projFile.ID || len(inDrive.Notes)+len(inDrive.Tasks)+len(inDrive.Mail)+len(inDrive.Calendar)+len(inDrive.Contacts) != 0 {
			t.Fatalf("in:drive #project-x = %+v", inDrive)
		}
		inTasks := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"in:tasks #project-x"}})
		if len(inTasks.Tasks) != 1 || inTasks.Tasks[0].ID != projTask.ID || len(inTasks.Notes)+len(inTasks.Drive)+len(inTasks.Mail)+len(inTasks.Calendar)+len(inTasks.Contacts) != 0 {
			t.Fatalf("in:tasks #project-x = %+v", inTasks)
		}
		inTasksPin := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {fmt.Sprintf("in:tasks %d", projTask.TaskNumber)}})
		if len(inTasksPin.Tasks) == 0 || inTasksPin.Tasks[0].ID != projTask.ID || !inTasksPin.Tasks[0].Pinned {
			t.Fatalf("in:tasks <number> should pin task %s, got %+v", projTask.Ref, inTasksPin.Tasks)
		}
		for _, q := range []string{"in:mail #project-x", "in:email #project-x"} {
			inMail := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {q}})
			if len(inMail.Mail) != 1 || inMail.Mail[0].ID != mailID || len(inMail.Notes)+len(inMail.Drive)+len(inMail.Tasks)+len(inMail.Calendar)+len(inMail.Contacts) != 0 {
				t.Fatalf("%q = %+v, want only mail %s", q, inMail, mailID)
			}
		}
		kindsMail := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"#project-x"}, "kinds": {"email"}})
		if len(kindsMail.Mail) != 1 || kindsMail.Mail[0].ID != mailID {
			t.Fatalf("kinds=email #project-x = %+v, want mail %s", kindsMail, mailID)
		}
		inCal := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"in:calendar #project-x"}})
		if len(inCal.Calendar) != 1 || inCal.Calendar[0].ID != event.ID || len(inCal.Notes)+len(inCal.Drive)+len(inCal.Tasks)+len(inCal.Mail)+len(inCal.Contacts) != 0 {
			t.Fatalf("in:calendar #project-x = %+v, want only event %s", inCal, event.ID)
		}
		inContacts := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"in:contacts #project-x"}})
		if len(inContacts.Contacts) != 1 || inContacts.Contacts[0].ID != contactID || len(inContacts.Notes)+len(inContacts.Drive)+len(inContacts.Tasks)+len(inContacts.Mail)+len(inContacts.Calendar) != 0 {
			t.Fatalf("in:contacts #project-x = %+v, want only contact %s", inContacts, contactID)
		}
		for _, emptyScope := range []string{"in:mail", "in:email ", "in:drive", "in:notes", "in:calendar", "in:contacts", "in:tasks"} {
			got := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {emptyScope}})
			if len(got.Notes)+len(got.Drive)+len(got.Tasks)+len(got.Mail)+len(got.Calendar)+len(got.Contacts) != 0 {
				t.Fatalf("empty scope %q should return empty arrays, got %+v", emptyScope, got)
			}
		}

		// 4. Non-app in: operators (in:trash, in:archive, in:anywhere, Mail in:<account>) keep working untouched.
		inTrash := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"in:trash #trashed-proj"}})
		if len(inTrash.Drive) != 1 || inTrash.Drive[0].ID != trashedFile.ID {
			t.Fatalf("in:trash #trashed-proj drive = %+v, want %s", inTrash.Drive, trashedFile.ID)
		}
		inDriveTrash := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"in:drive in:trash #trashed-proj"}})
		if len(inDriveTrash.Drive) != 1 || inDriveTrash.Drive[0].ID != trashedFile.ID {
			t.Fatalf("in:drive in:trash #trashed-proj drive = %+v, want %s", inDriveTrash.Drive, trashedFile.ID)
		}
		inArchive := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"in:archive #arch-proj"}})
		if len(inArchive.Tasks) != 1 || inArchive.Tasks[0].ID != archTask.ID {
			t.Fatalf("in:archive #arch-proj tasks = %+v, want %s", inArchive.Tasks, archTask.ID)
		}
		inTasksArchive := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"in:tasks in:archive #arch-proj"}})
		if len(inTasksArchive.Tasks) != 1 || inTasksArchive.Tasks[0].ID != archTask.ID {
			t.Fatalf("in:tasks in:archive #arch-proj tasks = %+v, want %s", inTasksArchive.Tasks, archTask.ID)
		}
		inAnywhere := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"in:anywhere kestrel"}})
		if len(inAnywhere.Mail) != 1 || inAnywhere.Mail[0].ID != mailID {
			t.Fatalf("in:anywhere kestrel mail = %+v, want %s", inAnywhere.Mail, mailID)
		}
		for _, acctQ := range []string{"in:workmail@example.test kestrel", "in:mail in:workmail@example.test kestrel"} {
			inAcct := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {acctQ}})
			if len(inAcct.Mail) != 1 || inAcct.Mail[0].ID != mailID {
				t.Fatalf("%q mail = %+v, want %s", acctQ, inAcct.Mail, mailID)
			}
		}

		// 5. Plain-text fallback tokens (#828, #foo!, "#project-x") stay plain text across ALL pillars (no 422).
		for _, plainQ := range []string{"#828", "#foo!"} {
			plain := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {plainQ}})
			if len(plain.Notes) == 0 || len(plain.Drive) == 0 || len(plain.Tasks) == 0 || len(plain.Mail) == 0 || len(plain.Calendar) == 0 || len(plain.Contacts) == 0 {
				t.Fatalf("plain-text fallback %q should fan out to all 6 pillars, got notes=%d drive=%d tasks=%d mail=%d cal=%d contacts=%d",
					plainQ, len(plain.Notes), len(plain.Drive), len(plain.Tasks), len(plain.Mail), len(plain.Calendar), len(plain.Contacts))
			}
		}
		quotedHash := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {`"#project-x"`}})
		if len(quotedHash.Notes) == 0 || len(quotedHash.Drive) == 0 || len(quotedHash.Tasks) == 0 || len(quotedHash.Mail) == 0 {
			t.Fatalf(`quoted "#project-x" should fan out as plain text across pillars, got notes=%d drive=%d tasks=%d mail=%d`,
				len(quotedHash.Notes), len(quotedHash.Drive), len(quotedHash.Tasks), len(quotedHash.Mail))
		}
	})
}

func waitAppItemEmbedded(t *testing.T, ti *testutil.TestInstance, indexID int64, wsID string, kind embeddings.ItemKind, itemID string) {
	t.Helper()
	eventuallyDrive(t, fmt.Sprintf("%s item %s embedded", kind, itemID), func() bool {
		if _, ok, err := ti.Embeddings.Store().GetItemRef(t.Context(), indexID, wsID, kind, itemID); err != nil || !ok {
			return false
		}
		var dirty int
		err := ti.DB.Reader().QueryRowContext(t.Context(),
			`SELECT COUNT(*) FROM embedding_dirty_items WHERE workspace_id = ? AND item_kind = ? AND item_id = ?`,
			wsID, string(kind), itemID).Scan(&dirty)
		return err == nil && dirty == 0
	})
}

func seedUnifiedSearchMailAccountAndMessages(
	t *testing.T,
	ti *testutil.TestInstance,
	workspaceID, emailAddr string,
	msgs []struct {
		subject string
		body    string
	},
) []string {
	t.Helper()
	now := ti.Clock.Now().UTC()
	nowStr := db.FormatTime(now)
	acctID := id.MustNew(id.PrefixMailAccount)
	folderID := id.MustNew(id.PrefixMailFolder)
	msgIDs := make([]string, len(msgs))
	for i := range msgs {
		msgIDs[i] = id.MustNew(id.PrefixMessage)
	}
	if err := ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.DB().ExecContext(ctx, `
INSERT INTO mail_accounts (
    id, workspace_id, name, email, color, provider, protocol, auth_kind,
    imap_host, imap_port, imap_security, imap_username,
    smtp_host, smtp_port, smtp_security, smtp_username,
    state, created_at, updated_at
) VALUES (?, ?, 'Unified Mail', ?, '#2563eb', 'generic', 'imap', 'password',
          'imap.example.test', 993, 'tls', ?,
          'smtp.example.test', 465, 'tls', ?,
          'ready', ?, ?)`,
			acctID, workspaceID, emailAddr, emailAddr, emailAddr, nowStr, nowStr,
		); err != nil {
			return err
		}
		if _, err := q.UpsertMailFolder(ctx, sqlcgen.UpsertMailFolderParams{
			ID:            folderID,
			WorkspaceID:   workspaceID,
			MailAccountID: acctID,
			ImapName:      "INBOX",
			DisplayName:   "Inbox",
			Delimiter:     "/",
			Role:          "inbox",
			Uidvalidity:   1,
			LastSyncedUid: int64(len(msgs)),
			UnreadCount:   int64(len(msgs)),
			TotalCount:    int64(len(msgs)),
			LastSyncedAt:  nowStr,
			CreatedAt:     nowStr,
			UpdatedAt:     nowStr,
		}); err != nil {
			return err
		}
		for i, m := range msgs {
			if _, err := q.UpsertMailMessage(ctx, sqlcgen.UpsertMailMessageParams{
				ID:                msgIDs[i],
				WorkspaceID:       workspaceID,
				MailAccountID:     acctID,
				FolderID:          folderID,
				Uidvalidity:       1,
				Uid:               int64(i + 1),
				MessageIDHeader:   fmt.Sprintf("<%s@example.test>", msgIDs[i]),
				ReferencesJson:    "[]",
				Subject:           m.subject,
				FromName:          "Steve",
				FromAddress:       "steve@example.test",
				FromJson:          `[{"name":"Steve","address":"steve@example.test"}]`,
				ToJson:            fmt.Sprintf(`[{"address":%q}]`, emailAddr),
				CcJson:            "[]",
				BccJson:           "[]",
				ReplyToJson:       "[]",
				SentAt:            now.Format(time.RFC3339),
				ReceivedAt:        nowStr,
				SizeBytes:         int64(len(m.body)),
				FlagsJson:         "[]",
				IsRead:            0,
				BodyStructureJson: "{}",
				AttachmentsJson:   "[]",
				Snippet:           m.body,
				TextBody:          m.body,
				RawBlobSha256:     "",
				BodyFetched:       1,
				CreatedAt:         nowStr,
				UpdatedAt:         nowStr,
			}); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatalf("seed unified search mail messages: %v", err)
	}
	if ti.Embeddings != nil {
		if err := ti.Embeddings.WakeDirtyWorker(t.Context()); err != nil {
			t.Fatalf("WakeDirtyWorker after seeding mail: %v", err)
		}
	}
	return msgIDs
}

// TestUnifiedSearchHybridSingleEmbedFallbackAndIsolation verifies end-to-end
// GET /api/v1/search hybrid behavior across Notes, Drive, and Email:
//   - a 3+ char positive free-text query embeds exactly once across all three Apps,
//   - semantic + FTS hits blend across Notes, Drive, and Email (exact first, below-floor excluded),
//   - <=2 char and operator-only queries skip embedding (0 calls),
//   - HTTP 500 and interactive timeout fail at most once (zero cross-pillar retries) and fall back to FTS5,
//   - strict two-Workspace vector isolation holds for session cookies and OAuth Bearer tokens.
func TestUnifiedSearchHybridSingleEmbedFallbackAndIsolation(t *testing.T) {
	t.Parallel()

	embedHandler := newMailHybridEmbedHandler(
		conceptVectorRule{contains: "tool steve recommended", vector: []float32{1, 0, 0, 0}},
		conceptVectorRule{contains: "ripgrep", vector: []float32{1, 0, 0, 0}},
		conceptVectorRule{contains: "sem-below-floor", vector: []float32{0.15, 0.98869, 0, 0}}, // cos=0.15 < 0.30
	)
	embedSrv := httptest.NewServer(embedHandler)
	t.Cleanup(embedSrv.Close)

	backfillOpt, waitBackfill := waitStartupBackfillOption(t)
	f := newIsolationFixture(t,
		backfillOpt,
		testutil.WithEmbeddingsInteractiveTimeout(30*time.Second),
		testutil.WithEnv(map[string]string{
			"OUTPOST_AI_EMBEDDINGS_URL":   embedSrv.URL,
			"OUTPOST_AI_EMBEDDINGS_MODEL": "unified-hybrid-model",
		}),
	)
	waitBackfill()

	active, ok, err := f.ti.Embeddings.ActiveIndex(t.Context())
	if err != nil || !ok {
		t.Fatalf("ActiveIndex = (%+v, %v, %v), want active index", active, ok, err)
	}

	// Seed Alice across Notes, Drive, and Email: exact + semantic-only + below-floor.
	aliceFiles := driveCreateFolder(t, f, "", "UnifiedDocs", nil)
	exactNote := createNoteHTTP(t, f, map[string]any{
		"name":    "ExactUnifiedNote.md",
		"content": "---\ntitle: Tool Steve Recommended\ntags: [cli]\n---\nExact notes on the tool Steve recommended and ri short token.\n",
	}, nil)
	semNote := createNoteHTTP(t, f, map[string]any{
		"name":    "SemanticUnifiedNote.md",
		"content": "---\ntitle: Fast Terminal Lookup\n---\nRipgrep delivers instant terminal lookup across huge repositories.\n",
	}, nil)
	belowFloorNote := createNoteHTTP(t, f, map[string]any{
		"name":    "WeakUnifiedNote.md",
		"content": "SEM-BELOW-FLOOR unrelated note.\n",
	}, nil)

	exactFile := successfulUpload(t, f, aliceFiles.ID, "exact-steve-tool.txt",
		[]byte("Exact document about the tool Steve recommended and ri short token."), nil)
	semFile := successfulUpload(t, f, aliceFiles.ID, "fast-grep-guide.txt",
		[]byte("Ripgrep scans large source trees rapidly."), nil)
	belowFloorFile := successfulUpload(t, f, aliceFiles.ID, "weak-unified.txt",
		[]byte("SEM-BELOW-FLOOR unrelated drive file."), nil)

	aliceMailIDs := seedUnifiedSearchMailAccountAndMessages(t, f.ti, f.alice.WorkspaceID, "alice@example.test", []struct {
		subject string
		body    string
	}{
		{subject: "Tool Steve recommended", body: "Exact email about the tool Steve recommended and ri short token."},
		{subject: "Fast code lookup", body: "Ripgrep finds patterns in milliseconds."},
		{subject: "Weak email", body: "SEM-BELOW-FLOOR unrelated mail body."},
	})
	exactMailID, semMailID, belowFloorMailID := aliceMailIDs[0], aliceMailIDs[1], aliceMailIDs[2]

	// Seed Bob with semantically identical (same concept vector) Note, Drive file, and Mail.
	bobFixture := isolationFixture{ti: f.ti, aliceCookie: f.bobCookie}
	bobNote := createNoteHTTP(t, bobFixture, map[string]any{
		"name":    "BobRipgrepNote.md",
		"content": "Ripgrep private notes belonging strictly to Bob.\n",
	}, nil)
	bobFolder := driveCreateFolder(t, bobFixture, "", "BobUnifiedDocs", nil)
	bobFile := successfulUpload(t, bobFixture, bobFolder.ID, "bob-ripgrep.txt",
		[]byte("Ripgrep private file belonging strictly to Bob."), nil)
	bobMailIDs := seedUnifiedSearchMailAccountAndMessages(t, f.ti, f.bob.WorkspaceID, "bob@example.test", []struct {
		subject string
		body    string
	}{
		{subject: "Bob private grep", body: "Ripgrep private email belonging strictly to Bob."},
	})
	bobMailID := bobMailIDs[0]

	for _, item := range []struct {
		ws   string
		kind embeddings.ItemKind
		id   string
	}{
		{f.alice.WorkspaceID, embeddings.ItemKindNote, exactNote.ID},
		{f.alice.WorkspaceID, embeddings.ItemKindNote, semNote.ID},
		{f.alice.WorkspaceID, embeddings.ItemKindNote, belowFloorNote.ID},
		{f.alice.WorkspaceID, embeddings.ItemKindDrive, exactFile.ID},
		{f.alice.WorkspaceID, embeddings.ItemKindDrive, semFile.ID},
		{f.alice.WorkspaceID, embeddings.ItemKindDrive, belowFloorFile.ID},
		{f.alice.WorkspaceID, embeddings.ItemKindMail, exactMailID},
		{f.alice.WorkspaceID, embeddings.ItemKindMail, semMailID},
		{f.alice.WorkspaceID, embeddings.ItemKindMail, belowFloorMailID},
		{f.bob.WorkspaceID, embeddings.ItemKindNote, bobNote.ID},
		{f.bob.WorkspaceID, embeddings.ItemKindDrive, bobFile.ID},
		{f.bob.WorkspaceID, embeddings.ItemKindMail, bobMailID},
	} {
		waitAppItemEmbedded(t, f.ti, active.ID, item.ws, item.kind, item.id)
	}

	const query = "the tool Steve recommended"

	// 1. Single query embed + blended exact + semantic hits across Notes, Drive, and Email.
	beforeCalls := embedHandler.callCount()
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, unifiedSearchPath+"?"+url.Values{"q": {query}}.Encode(), nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	if got := embedHandler.callCount() - beforeCalls; got != 1 {
		t.Fatalf("GET /api/v1/search made %d embed calls, want exactly 1 across Notes, Drive, and Email", got)
	}
	got := decodeIsolation[unifiedSearchResponse](t, raw)

	if len(got.Notes) != 2 || got.Notes[0].ID != exactNote.ID || got.Notes[1].ID != semNote.ID {
		t.Fatalf("unified Notes hits = %+v, want [%s, %s]", got.Notes, exactNote.ID, semNote.ID)
	}
	if len(got.Notes[0].TitleHighlight.Spans) == 0 {
		t.Fatalf("exact Note hit missing highlight spans: %+v", got.Notes[0])
	}
	if got.Notes[1].Snippet == nil || !strings.Contains(got.Notes[1].Snippet.Text, "Ripgrep") || len(got.Notes[1].Snippet.Spans) != 0 {
		t.Fatalf("semantic-only Note hit snippet = %+v, want Ripgrep excerpt with empty spans", got.Notes[1].Snippet)
	}

	if len(got.Drive) != 2 || got.Drive[0].ID != exactFile.ID || got.Drive[1].ID != semFile.ID {
		t.Fatalf("unified Drive hits = %+v, want [%s, %s]", got.Drive, exactFile.ID, semFile.ID)
	}
	if got.Drive[1].BodySnippet == nil || !strings.Contains(got.Drive[1].BodySnippet.Text, "Ripgrep") || len(got.Drive[1].BodySnippet.Spans) != 0 {
		t.Fatalf("semantic-only Drive hit body_snippet = %+v, want Ripgrep excerpt with empty spans", got.Drive[1].BodySnippet)
	}

	if len(got.Mail) != 2 || got.Mail[0].ID != exactMailID || got.Mail[1].ID != semMailID {
		t.Fatalf("unified Mail hits = %+v, want [%s, %s]", got.Mail, exactMailID, semMailID)
	}
	if got.Mail[1].Excerpt == nil || !strings.Contains(got.Mail[1].Excerpt.Text, "Ripgrep") || len(got.Mail[1].Excerpt.Spans) != 0 {
		t.Fatalf("semantic-only Mail hit excerpt = %+v, want Ripgrep excerpt with empty spans", got.Mail[1].Excerpt)
	}
	if !strings.Contains(string(raw), `"spans":[]`) {
		t.Fatalf("expected non-null empty spans array in JSON response: %s", string(raw))
	}

	// 2. 3-character threshold & operator-only/pure-#tag queries skip embedding completely (0 calls).
	beforeCalls = embedHandler.callCount()
	shortRes := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"ri"}})
	if len(shortRes.Notes) == 0 || len(shortRes.Drive) == 0 || len(shortRes.Mail) == 0 {
		t.Fatalf("2-char FTS search expected hits across all three Apps, got %+v", shortRes)
	}
	for _, skipQuery := range []string{"a b", "tag:cli", "#cli", "-#archive", "from:steve"} {
		res := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {skipQuery}})
		if skipQuery == "#cli" {
			if len(res.Notes) != 1 || res.Notes[0].ID != exactNote.ID || !slices.Equal(res.Notes[0].Tags, []string{"cli"}) {
				t.Fatalf("pure #cli unified Notes = %+v, want %s with [cli]", res.Notes, exactNote.ID)
			}
			if len(res.Mail) != 0 {
				t.Fatalf("pure #cli unified search should not fan out to Mail: %+v", res.Mail)
			}
		}
	}
	if got := embedHandler.callCount() - beforeCalls; got != 0 {
		t.Fatalf("sub-threshold and operator-only/#tag-only queries made %d embed calls, want 0", got)
	}

	// 2b. Mixed "#cli <free text>" embeds ONLY the free-text words ONCE, filters Notes/Drive hybrid RRF
	//     candidates by #cli, populates structured tags[], and excludes Mail.
	setDriveItemTagsHTTP(t, f, f.aliceCookie, semFile.ID, []string{"cli"}, false)
	beforeCalls = embedHandler.callCount()
	beforeExact := embedHandler.exactInputCount(query)
	mixedTagRes := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"#cli " + query}})
	if got := embedHandler.callCount() - beforeCalls; got != 1 {
		t.Fatalf("mixed #cli unified search embed calls = %d, want 1", got)
	}
	if got := embedHandler.exactInputCount(query) - beforeExact; got != 1 {
		t.Fatalf("mixed #cli unified search should embed only %q (not #cli)", query)
	}
	if len(mixedTagRes.Mail) != 0 {
		t.Fatalf("mixed #cli unified search should not fan out to Mail: %+v", mixedTagRes.Mail)
	}
	if len(mixedTagRes.Notes) != 1 || mixedTagRes.Notes[0].ID != exactNote.ID || !slices.Equal(mixedTagRes.Notes[0].Tags, []string{"cli"}) {
		t.Fatalf("mixed #cli unified Notes = %+v, want only %s with [cli]", mixedTagRes.Notes, exactNote.ID)
	}
	if len(mixedTagRes.Drive) != 1 || mixedTagRes.Drive[0].ID != semFile.ID || !slices.Equal(mixedTagRes.Drive[0].Tags, []string{"cli"}) {
		t.Fatalf("mixed #cli unified Drive = %+v, want only semantic hit %s with [cli]", mixedTagRes.Drive, semFile.ID)
	}

	// 3. HTTP 500 failure dedupe: embeds at most ONCE (zero retries across Notes, Drive, Email)
	// and falls back silently to exact FTS5 results across all three Apps.
	embedHandler.setError(http.StatusInternalServerError, "upstream-500-body")
	beforeCalls = embedHandler.callCount()
	errFallback := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {query}})
	if got := embedHandler.callCount() - beforeCalls; got != 1 {
		t.Fatalf("HTTP 500 unified search made %d embed calls, want exactly 1 (zero cross-pillar retries)", got)
	}
	if len(errFallback.Notes) != 1 || errFallback.Notes[0].ID != exactNote.ID ||
		len(errFallback.Drive) != 1 || errFallback.Drive[0].ID != exactFile.ID ||
		len(errFallback.Mail) != 1 || errFallback.Mail[0].ID != exactMailID {
		t.Fatalf("HTTP 500 FTS fallback = (notes=%+v, drive=%+v, mail=%+v), want only exact hits", errFallback.Notes, errFallback.Drive, errFallback.Mail)
	}
	embedHandler.setError(http.StatusOK, "")

	// 4. Strict two-Workspace vector isolation across Notes, Drive, and Email
	// for session cookies and OAuth Bearer tokens (ignoring any workspace_id query parameter).
	aliceScoped := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {query}, "workspace_id": {f.bob.WorkspaceID}})
	for _, n := range aliceScoped.Notes {
		if n.ID == bobNote.ID {
			t.Fatalf("Alice unified search leaked Bob's Note %s", bobNote.ID)
		}
	}
	for _, d := range aliceScoped.Drive {
		if d.ID == bobFile.ID {
			t.Fatalf("Alice unified search leaked Bob's Drive file %s", bobFile.ID)
		}
	}
	for _, m := range aliceScoped.Mail {
		if m.ID == bobMailID {
			t.Fatalf("Alice unified search leaked Bob's Mail %s", bobMailID)
		}
	}

	status, tokens := apiclient.OAuthPost(t, f.ti, "token", apiclient.OAuthCode(t, f.ti, f.bobCookie, "workspace:read"))
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("OAuth token exchange status = %d", status)
	}
	for _, caller := range []struct {
		name    string
		cookie  *http.Cookie
		headers map[string]string
	}{
		{"Bob session", f.bobCookie, nil},
		{"Bob OAuth Bearer", nil, apiclient.BearerHeader(tokens.Access)},
	} {
		bobGot := searchWorkspace(t, f, caller.cookie, caller.headers, url.Values{"q": {query}, "workspace_id": {f.alice.WorkspaceID}})
		if len(bobGot.Notes) != 1 || bobGot.Notes[0].ID != bobNote.ID {
			t.Fatalf("%s Notes = %+v, want only %s", caller.name, bobGot.Notes, bobNote.ID)
		}
		if len(bobGot.Drive) != 1 || bobGot.Drive[0].ID != bobFile.ID {
			t.Fatalf("%s Drive = %+v, want only %s", caller.name, bobGot.Drive, bobFile.ID)
		}
		if len(bobGot.Mail) != 1 || bobGot.Mail[0].ID != bobMailID {
			t.Fatalf("%s Mail = %+v, want only %s", caller.name, bobGot.Mail, bobMailID)
		}
	}

	// 5. Interactive timeout failure dedupe runs in its own isolated instance with
	// a short interactive timeout so no success-path assertion depends on a tight
	// wall-clock deadline (initial indexing uses BatchTimeout, not InteractiveTimeout).
	t.Run("timeout_failure_dedupe", func(t *testing.T) {
		t.Parallel()
		timeoutHandler := newMailHybridEmbedHandler(
			conceptVectorRule{contains: "tool steve recommended", vector: []float32{1, 0, 0, 0}},
			conceptVectorRule{contains: "ripgrep", vector: []float32{1, 0, 0, 0}},
		)
		timeoutSrv := httptest.NewServer(timeoutHandler)
		t.Cleanup(timeoutSrv.Close)

		bfOpt, waitBF := waitStartupBackfillOption(t)
		tf := newSingleUserFixture(t,
			bfOpt,
			testutil.WithEmbeddingsInteractiveTimeout(80*time.Millisecond),
			testutil.WithEnv(map[string]string{
				"OUTPOST_AI_EMBEDDINGS_URL":   timeoutSrv.URL,
				"OUTPOST_AI_EMBEDDINGS_MODEL": "unified-timeout-model",
			}),
		)
		waitBF()
		tActive, ok, err := tf.ti.Embeddings.ActiveIndex(t.Context())
		if err != nil || !ok {
			t.Fatalf("timeout fixture ActiveIndex = (%+v, %v, %v)", tActive, ok, err)
		}

		tNote := createNoteHTTP(t, tf, map[string]any{
			"name":    "TimeoutExactNote.md",
			"content": "Exact note about the tool Steve recommended.\n",
		}, nil)
		tSemNote := createNoteHTTP(t, tf, map[string]any{
			"name":    "TimeoutSemNote.md",
			"content": "Ripgrep semantic-only note.\n",
		}, nil)
		tFile := successfulUpload(t, tf, "", "timeout-exact.txt",
			[]byte("Exact file about the tool Steve recommended."), nil)
		tSemFile := successfulUpload(t, tf, "", "timeout-sem.txt",
			[]byte("Ripgrep semantic-only file."), nil)
		tMails := seedUnifiedSearchMailAccountAndMessages(t, tf.ti, tf.alice.WorkspaceID, "alice@example.test", []struct {
			subject string
			body    string
		}{
			{subject: "Tool Steve recommended", body: "Exact email about the tool Steve recommended."},
			{subject: "Fast lookup", body: "Ripgrep semantic-only email."},
		})
		for _, item := range []struct {
			kind embeddings.ItemKind
			id   string
		}{
			{embeddings.ItemKindNote, tNote.ID},
			{embeddings.ItemKindNote, tSemNote.ID},
			{embeddings.ItemKindDrive, tFile.ID},
			{embeddings.ItemKindDrive, tSemFile.ID},
			{embeddings.ItemKindMail, tMails[0]},
			{embeddings.ItemKindMail, tMails[1]},
		} {
			waitAppItemEmbedded(t, tf.ti, tActive.ID, tf.alice.WorkspaceID, item.kind, item.id)
		}

		blockCh := make(chan struct{})
		timeoutHandler.setBlock(blockCh)
		before := timeoutHandler.callCount()
		timeoutFallback := searchWorkspace(t, tf, tf.aliceCookie, nil, url.Values{"q": {query}})
		close(blockCh)
		timeoutHandler.setBlock(nil)

		if got := timeoutHandler.callCount() - before; got != 1 {
			t.Fatalf("timeout unified search made %d embed calls, want exactly 1 (zero cross-pillar retries)", got)
		}
		if len(timeoutFallback.Notes) != 1 || timeoutFallback.Notes[0].ID != tNote.ID ||
			len(timeoutFallback.Drive) != 1 || timeoutFallback.Drive[0].ID != tFile.ID ||
			len(timeoutFallback.Mail) != 1 || timeoutFallback.Mail[0].ID != tMails[0] {
			t.Fatalf("timeout FTS fallback = (notes=%+v, drive=%+v, mail=%+v), want only exact hits",
				timeoutFallback.Notes, timeoutFallback.Drive, timeoutFallback.Mail)
		}
	})
}

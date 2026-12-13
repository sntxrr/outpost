package drive_test

import (
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestNotesSearchMatchesMetadataAndBody(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	root := defaultNoteFolder(t, f.TI, f.AliceCookie)
	folder := driveCreateFolder(t, f, root.ID, "Research", nil)
	note := createNoteHTTP(t, f, map[string]any{
		"parent_id": folder.ID,
		"name":      "Observations.md",
		"content":   "---\ntitle: Café Atlas\naliases: [Explorer's Log]\ntags: [terrain/hills]\nprivate: frontmattersecret\n---\n# Summit bearings\n\n🌲 Basalt **outcrop** with `<img src=x>` #field/rocks.\n\n[Chart](https://destinationsecret.example)\n",
	}, nil)

	for _, query := range []string{"cafe", "summit", "terrain", "rocks", "explor", "private", "frontmattersecret", "Observ", "Research", "\"basalt outcrop\""} {
		got := searchNotesHTTP(t, f.TI, f.AliceCookie, nil, url.Values{"q": {query}})
		if got.TotalCount != 1 || len(got.Items) != 1 || got.Items[0].ID != note.ID {
			t.Fatalf("query %q = %+v", query, got)
		}
	}
	for _, query := range []string{"destinationsecret", "\"basalt outcrop\" -summit"} {
		if got := searchNotesHTTP(t, f.TI, f.AliceCookie, nil, url.Values{"q": {query}}); got.TotalCount != 0 || len(got.Items) != 0 {
			t.Fatalf("query %q = %+v", query, got)
		}
	}
	title := searchNotesHTTP(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"cafe"}}).Items[0].TitleHighlight
	if title.Text != "Café Atlas" || len(title.Spans) != 1 || title.Spans[0] != (drive.HighlightSpan{Start: 0, End: 4}) {
		t.Fatalf("title highlight = %+v", title)
	}
	snippet := searchNotesHTTP(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"outcrop"}}).Items[0].Snippet
	if snippet == nil || len(snippet.Spans) != 1 || snippet.Text != "🌲 Basalt outcrop with <img src=x> . Chart" {
		t.Fatalf("plain-text snippet = %+v", snippet)
	}
	match := snippet.Spans[0]
	if got := string([]rune(snippet.Text)[match.Start:match.End]); got != "outcrop" {
		t.Fatalf("span selected %q", got)
	}
}

func TestNotesSearchPropertyFilter(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	note := createNoteHTTP(t, f, map[string]any{
		"name": "Properties.md", "content": "---\nStatus: Draft\nReview: In progress\ntags: [draft, work, {secret: buried}]\ncustom: {secret: buried}\n---\n",
	}, nil)
	createNoteHTTP(t, f, map[string]any{"name": "Body.md", "content": "Status = draft, tags = draft"}, nil)
	if names := notePropertySuggestionsHTTP(t, f, f.AliceCookie, "sTa"); !slices.Equal(names, []string{"Status"}) {
		t.Fatalf("Alice's suggestions = %v", names)
	}
	if names := notePropertySuggestionsHTTP(t, f, f.BobCookie, "sTa"); len(names) != 0 {
		t.Fatalf("Alice's property leaked into Bob's suggestions: %v", names)
	}
	if got := searchNotesHTTP(t, f.TI, f.BobCookie, nil, url.Values{"q": {"status = draft"}}); got.TotalCount != 0 {
		t.Fatalf("Alice's property leaked into Bob's search: %+v", got)
	}
	for _, query := range []string{"status = draft", "tags = draft", `review = "in progress"`, "work", "buried", "custom = buried", "status = dra"} {
		got := searchNotesHTTP(t, f.TI, f.AliceCookie, nil, url.Values{"q": {query}})
		if query == "status = draft" || query == "tags = draft" || query == `review = "in progress"` || query == "work" {
			if got.TotalCount != 1 || got.Items[0].ID != note.ID {
				t.Fatalf("%q = %+v", query, got)
			}
		} else if got.TotalCount != 0 {
			t.Fatalf("%q = %+v", query, got)
		}
	}
}

func TestNotesSearchFiltersRankingAndCursor(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	root := defaultNoteFolder(t, f.TI, f.AliceCookie)
	folder := driveCreateFolder(t, f, root.ID, "Field Work", nil)
	older := createNoteHTTP(t, f, map[string]any{
		"parent_id": folder.ID, "name": "Zebra.md", "content": "---\ntitle: compass\ntags: [survey/east]\n---\nTest.",
	}, nil)
	newer := createNoteHTTP(t, f, map[string]any{
		"parent_id": folder.ID, "name": "Alpha.md", "content": "---\ntags: [survey/west]\n---\nA compass.",
	}, nil)
	outside := createNoteHTTP(t, f, map[string]any{"name": "Outside.md", "content": "A compass #survey/outside."}, nil)
	workspace := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	oldAt, newAt := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC), time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC)
	for path, when := range map[string]time.Time{older.Path: oldAt, newer.Path: newAt, outside.Path: oldAt} {
		if err := os.Chtimes(filepath.Join(workspace, path), when, when); err != nil {
			t.Fatal(err)
		}
	}
	scanDriveDownloads(t, f.TI)

	for _, tt := range []struct {
		query url.Values
		want  string
	}{
		{url.Values{"q": {"compass tag:survey -tag:survey/west folder:\"Field Work\""}}, older.ID},
		{url.Values{"tag": {"#Survey/East"}, "folder_id": {folder.ID}}, older.ID},
		{url.Values{"q": {"compass -folder:\"Field Work\""}}, outside.ID},
	} {
		got := searchNotesHTTP(t, f.TI, f.AliceCookie, nil, tt.query)
		if got.TotalCount != 1 || len(got.Items) != 1 || got.Items[0].ID != tt.want {
			t.Fatalf("%v returned %+v, want %s", tt.query, got, tt.want)
		}
	}

	for _, tt := range []struct {
		sort          string
		first, second string
	}{
		{"relevance", older.ID, newer.ID},
		{"oldest", older.ID, newer.ID},
		{"newest", newer.ID, older.ID},
		{"name", newer.ID, older.ID},
	} {
		query := url.Values{"q": {"compass"}, "tag": {"survey"}, "folder_id": {folder.ID}, "sort": {tt.sort}, "limit": {"1"}}
		page := searchNotesHTTP(t, f.TI, f.AliceCookie, nil, query)
		if page.TotalCount != 2 || len(page.Items) != 1 || page.Items[0].ID != tt.first || page.NextCursor == nil {
			t.Fatalf("%s first page = %+v", tt.sort, page)
		}
		query.Set("cursor", *page.NextCursor)
		page = searchNotesHTTP(t, f.TI, f.AliceCookie, nil, query)
		if page.TotalCount != 2 || len(page.Items) != 1 || page.Items[0].ID != tt.second || page.NextCursor != nil {
			t.Fatalf("%s second page = %+v", tt.sort, page)
		}
		query.Set("tag", "survey/west")
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, notesSearchPath+"?"+query.Encode(), nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, resp, body, http.StatusUnprocessableEntity, "")
	}
}

func TestNotesSearchTracksLocalEditsMovesAndTrash(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	root := defaultNoteFolder(t, f.TI, f.AliceCookie)
	doc := createNoteHTTP(t, f, map[string]any{"name": "First.md", "content": "hazelwood"}, nil)
	match := func(query, want string) {
		t.Helper()
		got := searchNotesHTTP(t, f.TI, f.AliceCookie, nil, url.Values{"q": {query}})
		if want == "" {
			if got.TotalCount != 0 || len(got.Items) != 0 {
				t.Fatalf("%q returned stale or ineligible results: %+v", query, got)
			}
		} else if got.TotalCount != 1 || len(got.Items) != 1 || got.Items[0].ID != want {
			t.Fatalf("%q returned %+v, want %s", query, got, want)
		}
	}
	match("hazelwood", doc.ID)
	if got := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"hazelwood"}}); got.TotalCount != 0 {
		t.Fatalf("a registered Note's body also matched in Drive: %+v", got)
	}
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = doc.ETag
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+doc.ID, map[string]string{"content": "redwood"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	match("hazelwood", "")
	match("redwood", doc.ID)

	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, notesBasePath+"/"+doc.ID, map[string]string{"name": "Renamed.md"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	match("first", "")
	match("renamed redwood", doc.ID)

	storage := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	apiclient.WriteFixtureFile(t, filepath.Join(storage, "Notes", "Renamed.md"), []byte("ironwood"))
	apiclient.WriteFixtureFile(t, filepath.Join(storage, "Notes", "Partner.md"), []byte("birchwood"))
	apiclient.WriteFixtureFile(t, filepath.Join(storage, "Notes", ".hidden.md"), []byte("hiddenwood"))
	apiclient.WriteFixtureFile(t, filepath.Join(storage, "Notes", ".obsidian", "Tool.md"), []byte("toolwood"))
	apiclient.WriteFixtureFile(t, filepath.Join(storage, "Files", "Loose.md"), []byte("loosewood"))
	scanDriveDownloads(t, f.TI)
	match("redwood", "")
	match("ironwood", doc.ID)
	for _, term := range []string{"hiddenwood", "toolwood", "loosewood"} {
		match(term, "")
	}
	partner := searchNotesHTTP(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"birchwood"}})
	if partner.TotalCount != 1 {
		t.Fatalf("external Note was not indexed: %+v", partner)
	}
	partnerID := partner.Items[0].ID
	if err := os.Rename(filepath.Join(storage, "Notes", "Partner.md"), filepath.Join(storage, "Notes", "Moved.md")); err != nil {
		t.Fatal(err)
	}
	scanDriveDownloads(t, f.TI)
	match("partner", "")
	match("moved birchwood", partnerID)

	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/drive/trash", map[string]any{"item_ids": []string{doc.ID}}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
	match("ironwood", "")
	driveTransfer(t, f, "", "move", []string{partnerID})
	match("birchwood", "")
	driveTransfer(t, f, root.ID, "move", []string{partnerID})
	match("birchwood", partnerID)
	if err := os.Remove(filepath.Join(storage, "Notes", "Moved.md")); err != nil {
		t.Fatal(err)
	}
	scanDriveDownloads(t, f.TI)
	match("birchwood", "")
}

func TestNotesSearchDualWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	seed := func(cookie *http.Cookie, name, content string) drive.NoteDocument {
		return createNoteHTTP(t, driveFixture{TI: f.TI, AliceCookie: cookie}, map[string]any{"name": name, "content": content}, nil)
	}
	alice := seed(f.AliceCookie, "Alice.md", "An albatrosssecret #isolation.")
	seed(f.AliceCookie, "Another.md", "Another albatrosssecret #isolation.")
	bob := seed(f.BobCookie, "Bob.md", "A bobolinksecret #isolation.")
	admin := seed(f.AdminCookie, "Admin.md", "An avocetsecret #isolation.")
	status, tokens := apiclient.OAuthPost(t, f.TI, "token", apiclient.OAuthCode(t, f.TI, f.BobCookie, "workspace:read"))
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("OAuth token status = %d", status)
	}
	for _, tt := range []struct {
		cookie   *http.Cookie
		headers  map[string]string
		expected string
	}{
		{f.BobCookie, nil, bob.ID},
		{nil, apiclient.BearerHeader(tokens.Access), bob.ID},
		{f.AdminCookie, nil, admin.ID},
	} {
		for _, term := range []string{"albatrosssecret", `ws_token:* OR "albatrosssecret"`} {
			got := searchNotesHTTP(t, f.TI, tt.cookie, tt.headers, url.Values{"q": {term}})
			if got.TotalCount != 0 || len(got.Items) != 0 {
				t.Fatalf("cross-Workspace term %q returned hits, counts, or snippets: %+v", term, got)
			}
		}
		got := searchNotesHTTP(t, f.TI, tt.cookie, tt.headers, url.Values{"tag": {"isolation"}})
		if got.TotalCount != 1 || len(got.Items) != 1 || got.Items[0].ID != tt.expected {
			t.Fatalf("scoped filter-only search = %+v, want %s", got, tt.expected)
		}
	}

	alicePage := searchNotesHTTP(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"albatrosssecret"}, "limit": {"1"}})
	if alicePage.NextCursor == nil {
		t.Fatalf("expected an Alice cursor: %+v", alicePage)
	}
	query := url.Values{"q": {"albatrosssecret"}, "cursor": {*alicePage.NextCursor}}
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, notesSearchPath+"?"+query.Encode(), nil, f.BobCookie, nil)
	apiclient.AssertStatus(t, resp, raw, http.StatusUnprocessableEntity, "")

	// Keeping Alice's canonical entry while changing its FTS token gives
	// each Workspace exactly one of the two checks; neither may see it.
	if _, err := f.TI.DB.Writer().ExecContext(t.Context(), `
		UPDATE notes_fts SET ws_token = (SELECT ws_token FROM notes_fts WHERE item_id = ?) WHERE item_id = ?
	`, bob.ID, alice.ID); err != nil {
		t.Fatal(err)
	}
	gotBob := searchNotesHTTP(t, f.TI, nil, apiclient.BearerHeader(tokens.Access), url.Values{"q": {"albatrosssecret"}})
	if gotBob.TotalCount != 0 || len(gotBob.Items) != 0 {
		t.Fatalf("canonical Workspace check leaked a mismatched FTS row: %+v", gotBob)
	}
	gotAlice := searchNotesHTTP(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"albatrosssecret"}})
	if gotAlice.TotalCount != 1 || len(gotAlice.Items) != 1 || gotAlice.Items[0].ID == alice.ID {
		t.Fatalf("FTS token check admitted a mismatched row: %+v", gotAlice)
	}
}

// TestNotesUpgradeBackfillsMetadataSearchLinksAndPreviews verifies that
// upgrading an Instance from before note_metadata backfills tags/frontmatter,
// FTS search, note links, and preview_markdown on startup without altering
// existing Markdown bytes.
func TestNotesUpgradeBackfillsMetadataSearchLinksAndPreviews(t *testing.T) {
	t.Parallel()
	migrations := testutil.MigrationsBefore(t, "note_metadata")
	dataDir := t.TempDir()
	f := apiclient.NewSingleUserFixture(t, testutil.WithDataDir(dataDir), testutil.WithMigrationsFS(migrations))
	rootFolder := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Notes")
	if _, err := f.TI.DB.Writer().ExecContext(t.Context(),
		"INSERT INTO note_folders (workspace_id, item_id) VALUES (?, ?)", f.Alice.WorkspaceID, rootFolder.ID); err != nil {
		t.Fatal(err)
	}
	target := createNoteHTTP(t, f, map[string]any{"name": "Notebook.md", "content": "# Notebook\n"}, nil)
	const source = "---\ntitle: Indexed title\nUpgradeCode: quartz\ntags: [migration]\n---\nA heliotropeseed linking [[Notebook]].\n[Label][destination]\n\n[destination]: <Notebook.md> \"Title\"\n"
	doc := createNoteHTTP(t, f, map[string]any{"name": "Existing.md", "content": source}, nil)
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}

	upgraded := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	// Search + tags + properties backfill.
	eventuallyDrive(t, "existing Note search backfill", func() bool {
		resp, raw := apiclient.DoJSON(t, upgraded, http.MethodGet, notesSearchPath+"?q=heliotropeseed+quartz&tag=migration", nil, f.AliceCookie, nil)
		if resp.StatusCode == http.StatusServiceUnavailable {
			return false
		}
		apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
		hits := apiclient.Decode[noteSearchResponse](t, raw)
		return hits.TotalCount == 1 && hits.Items[0].ID == doc.ID
	})
	if got := getNoteHTTP(t, upgraded, f.AliceCookie, doc.ID).Content; got != source {
		t.Fatalf("backfill changed Markdown bytes: %q", got)
	}
	// Backlinks backfill.
	resp, raw := driveGetAfterIndex(t, upgraded, f.AliceCookie, notesBasePath+"/"+target.ID+"/related")
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	linked := apiclient.Decode[drive.RelatedNoteLinks](t, raw).Backlinks
	if len(linked) != 2 || linked[0].Note.ID != doc.ID {
		t.Fatalf("upgrade did not backfill Note links: %+v", linked)
	}
	// preview_markdown backfill.
	eventuallyDrive(t, "upgraded preview_markdown backfill", func() bool {
		var backfilled int
		err := upgraded.DB.Reader().QueryRowContext(t.Context(),
			`SELECT COUNT(*) FROM note_metadata WHERE workspace_id = ? AND preview_markdown IS NOT NULL`,
			f.Alice.WorkspaceID).Scan(&backfilled)
		return err == nil && backfilled == 2
	})
	resp, raw = driveGetAfterIndex(t, upgraded, f.AliceCookie, notesBasePath+"?tag=migration&preview=true")
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	localItems := apiclient.Decode[drive.NoteList](t, raw).Items
	if len(localItems) != 1 || localItems[0].ID != doc.ID || !strings.Contains(localItems[0].PreviewMarkdown, "heliotropeseed") {
		t.Fatalf("upgraded local preview items = %+v", localItems)
	}
}

func TestNotesSearchAndListMultiTagORAndTypedTagAND(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)

	noteA := createNoteHTTP(t, f, map[string]any{
		"name":    "Alpha.md",
		"content": "# Alpha\n\n#work/alpha #urgent\n",
	}, nil)
	noteB := createNoteHTTP(t, f, map[string]any{
		"name":    "Beta.md",
		"content": "# Beta\n\n#personal #urgent\n",
	}, nil)
	noteC := createNoteHTTP(t, f, map[string]any{
		"name":    "Gamma.md",
		"content": "# Gamma\n\n#work/beta\n",
	}, nil)
	createNoteHTTP(t, f, map[string]any{
		"name":    "Delta.md",
		"content": "# Delta\n\n#archive\n",
	}, nil)

	hitIDs := func(res noteSearchResponse) []string {
		ids := make([]string, len(res.Items))
		for i, hit := range res.Items {
			ids[i] = hit.ID
		}
		return ids
	}

	// Repeatable tag params use OR semantics and retain ancestor matching (#work matches #work/alpha and #work/beta).
	orRes := searchNotesHTTP(t, f.TI, f.AliceCookie, nil, url.Values{
		"tag":  {"work", "personal"},
		"sort": {"name"},
	})
	if orRes.TotalCount != 3 || !slices.Equal(hitIDs(orRes), []string{noteA.ID, noteB.ID, noteC.ID}) {
		t.Fatalf("search OR tags = %+v, want [%s %s %s]", orRes, noteA.ID, noteB.ID, noteC.ID)
	}

	// Combining sidebar OR tag params with typed tag: or #tag inside q applies
	// (work OR personal) AND urgent NOT archive identically.
	for _, typedQ := range []string{"tag:urgent", "#Urgent"} {
		comboRes := searchNotesHTTP(t, f.TI, f.AliceCookie, nil, url.Values{
			"tag":  {"work", "personal"},
			"q":    {typedQ},
			"sort": {"name"},
		})
		if comboRes.TotalCount != 2 || !slices.Equal(hitIDs(comboRes), []string{noteA.ID, noteB.ID}) {
			t.Fatalf("search OR tags + typed %q = %+v, want [%s %s]", typedQ, comboRes, noteA.ID, noteB.ID)
		}
		if !slices.Equal(comboRes.Items[0].Tags, []string{"urgent", "work/alpha"}) {
			t.Fatalf("noteA search hit tags = %v, want [urgent work/alpha]", comboRes.Items[0].Tags)
		}
		if !slices.Equal(comboRes.Items[1].Tags, []string{"personal", "urgent"}) {
			t.Fatalf("noteB search hit tags = %v, want [personal urgent]", comboRes.Items[1].Tags)
		}
	}
	comboNot := searchNotesHTTP(t, f.TI, f.AliceCookie, nil, url.Values{
		"tag":  {"work", "personal"},
		"q":    {"#urgent -#personal"},
		"sort": {"name"},
	})
	if comboNot.TotalCount != 1 || !slices.Equal(hitIDs(comboNot), []string{noteA.ID}) {
		t.Fatalf("search OR tags + #urgent -#personal = %+v, want [%s]", comboNot, noteA.ID)
	}

	// Typed #a #b and tag:a tag:b inside q both preserve AND semantics, and -#c excludes.
	for _, andQ := range []string{"tag:work tag:urgent", "#work #urgent", "#Work/Alpha -#personal"} {
		typedAnd := searchNotesHTTP(t, f.TI, f.AliceCookie, nil, url.Values{"q": {andQ}})
		if typedAnd.TotalCount != 1 || len(typedAnd.Items) != 1 || typedAnd.Items[0].ID != noteA.ID {
			t.Fatalf("typed AND %q = %+v, want [%s]", andQ, typedAnd, noteA.ID)
		}
	}
	for _, disjointQ := range []string{"tag:work tag:personal", "#work #personal"} {
		typedDisjoint := searchNotesHTTP(t, f.TI, f.AliceCookie, nil, url.Values{"q": {disjointQ}})
		if typedDisjoint.TotalCount != 0 || len(typedDisjoint.Items) != 0 {
			t.Fatalf("typed AND disjoint %q = %+v, want 0 hits", disjointQ, typedDisjoint)
		}
	}

	// Plain-text fallback: numeric #828, invalid #foo!, and quoted "#tag" stay
	// plain text without triggering 422, while explicit invalid tag:foo! still 422s.
	// Inline code keeps `#foo!` and `"#work"` out of Markdown tag extraction so
	// plainNote carries zero tags and proves quoted "#work" searches plain text.
	plainNote := createNoteHTTP(t, f, map[string]any{
		"name":    "PlainLiteral.md",
		"content": "Tracking issue #828 and syntax `#foo!` plus literal `\"#work\"` text.\n",
	}, nil)
	for _, plainQ := range []string{"#828", "#foo!", `"#work"`} {
		plainRes := searchNotesHTTP(t, f.TI, f.AliceCookie, nil, url.Values{"q": {plainQ}})
		if !slices.Contains(hitIDs(plainRes), plainNote.ID) {
			t.Fatalf("plain-text fallback %q = %+v, want %s", plainQ, plainRes, plainNote.ID)
		}
	}
	plainHit := searchNotesHTTP(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"#828"}})
	if len(plainHit.Items) != 1 || plainHit.Items[0].ID != plainNote.ID || len(plainHit.Items[0].Tags) != 0 {
		t.Fatalf("untagged plainNote hit = %+v, want id %s with empty tags", plainHit.Items, plainNote.ID)
	}
	badExplicitResp, badExplicitBody := apiclient.DoJSON(t, f.TI, http.MethodGet, notesSearchPath+"?"+url.Values{"q": {"tag:foo!"}}.Encode(), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, badExplicitResp, badExplicitBody, http.StatusUnprocessableEntity, "invalid_note_tag")

	// Search pagination cursor fingerprint uses the canonical sorted multi-tag slice:
	// reversed tag order reuses the cursor cleanly, while a different tag set returns 422.
	page1 := searchNotesHTTP(t, f.TI, f.AliceCookie, nil, url.Values{
		"tag":   {"personal", "work"},
		"sort":  {"name"},
		"limit": {"1"},
	})
	if page1.TotalCount != 3 || len(page1.Items) != 1 || page1.Items[0].ID != noteA.ID || page1.NextCursor == nil {
		t.Fatalf("search OR page 1 = %+v", page1)
	}
	page2 := searchNotesHTTP(t, f.TI, f.AliceCookie, nil, url.Values{
		"tag":    {"#WORK", "Personal", "work"},
		"sort":   {"name"},
		"limit":  {"1"},
		"cursor": {*page1.NextCursor},
	})
	if page2.TotalCount != 3 || len(page2.Items) != 1 || page2.Items[0].ID != noteB.ID || page2.NextCursor == nil {
		t.Fatalf("search OR page 2 (reordered/deduped tags) = %+v", page2)
	}
	page3 := searchNotesHTTP(t, f.TI, f.AliceCookie, nil, url.Values{
		"tag":    {"work", "personal"},
		"sort":   {"name"},
		"limit":  {"1"},
		"cursor": {*page2.NextCursor},
	})
	if page3.TotalCount != 3 || len(page3.Items) != 1 || page3.Items[0].ID != noteC.ID || page3.NextCursor != nil {
		t.Fatalf("search OR page 3 = %+v", page3)
	}
	for _, mismatch := range []url.Values{
		{"tag": {"work"}, "sort": {"name"}, "limit": {"1"}, "cursor": {*page1.NextCursor}},
		{"tag": {"work", "archive"}, "sort": {"name"}, "limit": {"1"}, "cursor": {*page1.NextCursor}},
	} {
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, notesSearchPath+"?"+mismatch.Encode(), nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, resp, body, http.StatusUnprocessableEntity, "")
	}

	// GET /api/v1/notes also supports repeatable tag query params with OR semantics and canonical cursor scope.
	listNotes := func(query url.Values) drive.NoteList {
		t.Helper()
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"?"+query.Encode(), nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
		return apiclient.Decode[drive.NoteList](t, body)
	}
	listOR := listNotes(url.Values{"tag": {"work/alpha", "personal"}, "sort": {"name"}})
	if len(listOR.Items) != 2 || listOR.Items[0].ID != noteA.ID || listOR.Items[1].ID != noteB.ID {
		t.Fatalf("listNotes OR tags = %+v, want [%s %s]", listOR, noteA.ID, noteB.ID)
	}
	listPage1 := listNotes(url.Values{"tag": {"personal", "work"}, "sort": {"name"}, "limit": {"2"}})
	if len(listPage1.Items) != 2 || !listPage1.HasMore || listPage1.NextCursor == nil {
		t.Fatalf("listNotes OR page 1 = %+v", listPage1)
	}
	listPage2 := listNotes(url.Values{"tag": {"work", "personal"}, "sort": {"name"}, "limit": {"2"}, "cursor": {*listPage1.NextCursor}})
	if len(listPage2.Items) != 1 || listPage2.Items[0].ID != noteC.ID || listPage2.HasMore || listPage2.NextCursor != nil {
		t.Fatalf("listNotes OR page 2 = %+v", listPage2)
	}
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"?"+url.Values{
		"tag": {"work"}, "sort": {"name"}, "limit": {"2"}, "cursor": {*listPage1.NextCursor},
	}.Encode(), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusUnprocessableEntity, "")

	// Invalid tag value and exceeding maxItems (20) are rejected with 422 on both endpoints.
	tooMany := make([]string, 21)
	for i := range tooMany {
		tooMany[i] = "tag" + strconv.Itoa(i)
	}
	for _, endpoint := range []string{notesSearchPath, notesBasePath} {
		resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, endpoint+"?"+url.Values{"tag": {"work", "12345"}}.Encode(), nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, resp, body, http.StatusUnprocessableEntity, "")
		resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, endpoint+"?"+url.Values{"tag": tooMany}.Encode(), nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, resp, body, http.StatusUnprocessableEntity, "")
	}
}

func TestNoteTagsSortByCountCompositeCursor(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)

	// Create notes with overlapping tags to produce distinct counts AND tie-count groups:
	// zeta: 3; alpha: 2, beta: 2, gamma: 2, work: 2; delta: 1, epsilon: 1, work/one: 1, work/two: 1.
	createNoteHTTP(t, f, map[string]any{"name": "N1.md", "content": "#zeta #alpha #beta #gamma #work/one #delta"}, nil)
	createNoteHTTP(t, f, map[string]any{"name": "N2.md", "content": "#zeta #alpha #beta #gamma #work/two #epsilon"}, nil)
	createNoteHTTP(t, f, map[string]any{"name": "N3.md", "content": "#zeta"}, nil)
	// Bob's workspace note must not affect Alice's counts or accept Alice's cursor.
	createNoteHTTP(t, driveFixture{TI: f.TI, AliceCookie: f.BobCookie}, map[string]any{"name": "Bob.md", "content": "#zeta #bobonly"}, nil)

	want := []drive.NoteTag{
		{Path: "zeta", Count: 3},
		{Path: "alpha", Count: 2},
		{Path: "beta", Count: 2},
		{Path: "gamma", Count: 2},
		{Path: "work", Count: 2},
		{Path: "delta", Count: 1},
		{Path: "epsilon", Count: 1},
		{Path: "work/one", Count: 1},
		{Path: "work/two", Count: 1},
	}

	tagsPath := notesBasePath + "/tags"
	fetchPage := func(cookie *http.Cookie, query url.Values) drive.NoteTagList {
		t.Helper()
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, tagsPath+"?"+query.Encode(), nil, cookie, nil)
		apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
		return apiclient.Decode[drive.NoteTagList](t, body)
	}

	full := fetchPage(f.AliceCookie, url.Values{"sort": {"count"}})
	if !slices.Equal(full.Items, want) || full.HasMore || full.NextCursor != nil {
		t.Fatalf("sort=count full list = %+v, want %+v", full, want)
	}

	// Paginate with limit=2 and limit=1 across identical-count groups (count=2 and count=1).
	var firstCountCursor string
	for _, pageSize := range []int{2, 1} {
		var collected []drive.NoteTag
		var cursor string
		for {
			q := url.Values{"sort": {"count"}, "limit": {strconv.Itoa(pageSize)}}
			if cursor != "" {
				q.Set("cursor", cursor)
			}
			page := fetchPage(f.AliceCookie, q)
			collected = append(collected, page.Items...)
			if pageSize == 2 && firstCountCursor == "" && page.NextCursor != nil {
				firstCountCursor = *page.NextCursor
			}
			if !page.HasMore {
				if page.NextCursor != nil {
					t.Fatalf("limit=%d final page had non-nil next_cursor: %+v", pageSize, page)
				}
				break
			}
			if page.NextCursor == nil {
				t.Fatalf("limit=%d has_more=true without next_cursor: %+v", pageSize, page)
			}
			cursor = *page.NextCursor
		}
		if !slices.Equal(collected, want) {
			t.Fatalf("limit=%d paginated sort=count = %+v, want %+v", pageSize, collected, want)
		}
	}

	// Cursor from sort=count must be rejected on sort=name (and vice versa),
	// invalid sort must 422, and cross-workspace cursor must 422.
	namePage := fetchPage(f.AliceCookie, url.Values{"sort": {"name"}, "limit": {"2"}})
	if namePage.NextCursor == nil || firstCountCursor == "" {
		t.Fatalf("expected cursors for both sort modes")
	}
	for _, tc := range []struct {
		cookie *http.Cookie
		query  url.Values
	}{
		{f.AliceCookie, url.Values{"sort": {"name"}, "cursor": {firstCountCursor}}},
		{f.AliceCookie, url.Values{"cursor": {firstCountCursor}}},
		{f.AliceCookie, url.Values{"sort": {"count"}, "cursor": {*namePage.NextCursor}}},
		{f.AliceCookie, url.Values{"sort": {"bogus"}}},
		{f.BobCookie, url.Values{"sort": {"count"}, "cursor": {firstCountCursor}}},
	} {
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, tagsPath+"?"+tc.query.Encode(), nil, tc.cookie, nil)
		apiclient.AssertStatus(t, resp, body, http.StatusUnprocessableEntity, "")
	}
}

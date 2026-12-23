package drive_test

import (
	"encoding/hex"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestDriveSearchMetadataMatchingFiltersSortingPaginationAndHighlights(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)

	files := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	reports := driveCreateFolder(t, f, files.ID, "Reports", nil)
	archive := driveCreateFolder(t, f, files.ID, "Archive", nil)

	// Create files via interactive Drive mutations (transactional FTS5 updates, no scan needed).
	baseTime := time.Date(2026, 5, 1, 10, 0, 0, 0, time.UTC)
	seedInteractive := func(parentID, name, content string) drive.Item {
		t.Helper()
		item, err := f.TI.Instance.Drive().CreateFile(t.Context(), f.Alice.WorkspaceID, parentID, name, strings.NewReader(content))
		if err != nil {
			t.Fatalf("create %s: %v", name, err)
		}
		return item
	}

	cafePDF := seedInteractive(reports.ID, "Café Annual Budget.pdf", strings.Repeat("a", 400))
	draftBudget := seedInteractive(reports.ID, "Annual Budget Draft.txt", strings.Repeat("b", 100))
	reversedWords := seedInteractive(reports.ID, "Budget Annual Notes.md", strings.Repeat("c", 200))
	photo := seedInteractive(reports.ID, "Banner.png", strings.Repeat("d", 800))
	archivedPDF := seedInteractive(archive.ID, "Old Budget.pdf", strings.Repeat("e", 50))
	draftsmanship := seedInteractive(reports.ID, "Draftsmanship Guide.txt", "guide")
	unicodeFolder := driveCreateFolder(t, f, files.ID, "Ärzte", nil)
	unicodeItem := seedInteractive(unicodeFolder.ID, "Åsa à Работа.txt", "unicode")
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Files", "ärzte", "Åsa à Работа.txt"), []byte("case distinct"))
	// External filename with HTML metacharacters to verify safe plain-text highlight spans.
	htmlFile := filepath.Join(root, "Files", "Reports", "<img src=x> Invoice.txt")
	apiclient.WriteFixtureFile(t, htmlFile, []byte("invoice html safety"))
	// Hidden dotfile and external tool directories.
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Files", "Reports", ".secret-budget.txt"), []byte("dotfile"))
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Files", "Reports", ".hidden-dir", "nested-budget.txt"), []byte("nested dot"))
	apiclient.WriteFixtureFile(t, filepath.Join(root, ".git", "budget-config.txt"), []byte("git tool dir"))
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Notes", ".obsidian", "budget-workspace.json"), []byte("obsidian tool dir"))
	apiclient.WriteFixtureFile(t, filepath.Join(root, ".stfolder", "budget-sync.txt"), []byte("syncthing tool dir"))

	// Deterministic mtimes for newest/oldest sort verification.
	for i, rel := range []string{
		"Files/Reports/Café Annual Budget.pdf",
		"Files/Reports/Annual Budget Draft.txt",
		"Files/Reports/Budget Annual Notes.md",
		"Files/Reports/Banner.png",
		"Files/Archive/Old Budget.pdf",
	} {
		ts := baseTime.Add(time.Duration(i) * time.Hour)
		if err := os.Chtimes(filepath.Join(root, filepath.FromSlash(rel)), ts, ts); err != nil {
			t.Fatal(err)
		}
	}
	scanDriveDownloads(t, f.TI)

	for _, query := range []url.Values{
		{"q": {"Ås à\u2003Раб"}, "folder_id": {unicodeFolder.ID}},
		{"q": {"Ås à Раб folder:files/Ärzte"}},
		{"q": {"Ås à Раб -folder:ärzte"}},
	} {
		got := searchDrive(t, f.TI, f.AliceCookie, nil, query)
		if got.TotalCount != 1 || len(got.Items) != 1 || got.Items[0].ID != unicodeItem.ID {
			t.Fatalf("Unicode search %v returned %+v", query, got)
		}
	}
	exactExclusion := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"drafts -draft"}})
	if exactExclusion.TotalCount != 1 || exactExclusion.Items[0].ID != draftsmanship.ID {
		t.Fatalf("whole-token exclusion returned %+v", exactExclusion)
	}

	// 1. Prefix + accent-insensitive matching + safe Unicode highlight spans.
	accented := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"cafe"}})
	if accented.TotalCount != 1 || len(accented.Items) != 1 || accented.Items[0].ID != cafePDF.ID {
		t.Fatalf("accent-insensitive search for cafe = %+v", accented)
	}
	hit := accented.Items[0]
	if hit.Extension != "pdf" || hit.MediaCategory != "pdf" || hit.MediaType != "application/pdf" {
		t.Fatalf("unexpected media metadata on hit: %+v", hit)
	}
	if hit.NameHighlight.Text != "Café Annual Budget.pdf" || len(hit.NameHighlight.Spans) != 1 {
		t.Fatalf("unexpected name highlight: %+v", hit.NameHighlight)
	}
	runes := []rune(hit.NameHighlight.Text)
	span := hit.NameHighlight.Spans[0]
	if string(runes[span.Start:span.End]) != "Café" {
		t.Fatalf("name highlight sliced %q, want Café", string(runes[span.Start:span.End]))
	}
	if len(hit.PathHighlight.Spans) != 1 {
		t.Fatalf("expected path highlight span, got %+v", hit.PathHighlight)
	}

	// Prefix match.
	prefix := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"invo"}})
	if prefix.TotalCount != 1 || prefix.Items[0].Name != "<img src=x> Invoice.txt" {
		t.Fatalf("prefix search for invo = %+v", prefix)
	}
	if strings.Contains(prefix.Items[0].NameHighlight.Text, "<mark") {
		t.Fatalf("highlight text must never embed HTML markup: %+v", prefix.Items[0].NameHighlight)
	}
	htmlRunes := []rune(prefix.Items[0].NameHighlight.Text)
	if len(prefix.Items[0].NameHighlight.Spans) != 1 ||
		string(htmlRunes[prefix.Items[0].NameHighlight.Spans[0].Start:prefix.Items[0].NameHighlight.Spans[0].End]) != "Invoice" {
		t.Fatalf("unexpected HTML-safe highlight spans: %+v", prefix.Items[0].NameHighlight)
	}

	// 2. Exact phrases vs reversed words & exclusions.
	phrase := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {`"annual budget"`}})
	gotNames := searchHitNames(phrase.Items)
	if phrase.TotalCount != 2 || !slices.Contains(gotNames, cafePDF.Name) || !slices.Contains(gotNames, draftBudget.Name) || slices.Contains(gotNames, reversedWords.Name) {
		t.Fatalf("phrase search returned %v (total=%d)", gotNames, phrase.TotalCount)
	}
	excluded := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {`"annual budget" -draft`}})
	if excluded.TotalCount != 1 || excluded.Items[0].ID != cafePDF.ID {
		t.Fatalf("exclusion search returned %+v", excluded)
	}

	// 3. Typed filters (type, ext, media type, folder path, folder_id, negated filters).
	byMIME := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"type:image/png"}})
	if byMIME.TotalCount != 1 || byMIME.Items[0].ID != photo.ID {
		t.Fatalf("MIME type filter returned %+v", byMIME)
	}
	byExt := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"ext:pdf -folder:Archive"}})
	if byExt.TotalCount != 1 || byExt.Items[0].ID != cafePDF.ID {
		t.Fatalf("ext + -folder filter returned %+v", byExt)
	}
	byFolderID := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"budget"}, "folder_id": {archive.ID}})
	if byFolderID.TotalCount != 1 || byFolderID.Items[0].ID != archivedPDF.ID {
		t.Fatalf("folder_id scoped search returned %+v", byFolderID)
	}
	byPathSearch := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"Files/Archive"}})
	if byPathSearch.TotalCount < 1 || !slices.Contains(searchHitNames(byPathSearch.Items), archivedPDF.Name) {
		t.Fatalf("path search did not match archived PDF: %+v", searchHitNames(byPathSearch.Items))
	}

	// 4. Default excludes dotfiles and tool directories; explicit include_hidden shows dotfiles ONLY, never tool dirs.
	defaultBudget := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"budget"}})
	for _, item := range defaultBudget.Items {
		if item.Hidden || strings.Contains(item.Path, ".git") || strings.Contains(item.Path, ".obsidian") || strings.Contains(item.Path, ".stfolder") {
			t.Fatalf("default search leaked hidden or tool item: %+v", item)
		}
	}
	if defaultBudget.TotalCount != 4 {
		t.Fatalf("default budget search count = %d, want 4 (%v)", defaultBudget.TotalCount, searchHitNames(defaultBudget.Items))
	}
	withHidden := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"budget"}, "include_hidden": {"true"}})
	hiddenNames := searchHitNames(withHidden.Items)
	if withHidden.TotalCount != 7 || !slices.Contains(hiddenNames, ".secret-budget.txt") || !slices.Contains(hiddenNames, "nested-budget.txt") || !slices.Contains(hiddenNames, "budget-workspace.json") {
		t.Fatalf("include_hidden search = %v (total=%d), want 7 including dotfiles and .obsidian", hiddenNames, withHidden.TotalCount)
	}
	for _, item := range withHidden.Items {
		if strings.Contains(item.Path, ".git") || strings.Contains(item.Path, ".stfolder") {
			t.Fatalf("include_hidden leaked external tool item: %+v", item)
		}
	}
	// Verify tool directories have zero rows in drive_fts at all.
	var toolFTSCount int
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM drive_fts WHERE rel_path LIKE '%.git%' OR rel_path LIKE '%.stfolder%'`,
	).Scan(&toolFTSCount); err != nil {
		t.Fatal(err)
	}
	if toolFTSCount != 0 {
		t.Fatalf("expected 0 external tool rows in drive_fts, found %d", toolFTSCount)
	}

	// 5. Sorting (name, newest, oldest, size) + cursor pagination.
	byName := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"budget"}, "sort": {"name"}})
	wantNameOrder := []string{"Annual Budget Draft.txt", "Budget Annual Notes.md", "Café Annual Budget.pdf", "Old Budget.pdf"}
	if !slices.Equal(searchHitNames(byName.Items), wantNameOrder) {
		t.Fatalf("name sort = %v, want %v", searchHitNames(byName.Items), wantNameOrder)
	}
	byNewest := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"budget"}, "sort": {"newest"}})
	if byNewest.Items[0].ID != archivedPDF.ID || byNewest.Items[len(byNewest.Items)-1].ID != cafePDF.ID {
		t.Fatalf("newest sort order unexpected: %v", searchHitNames(byNewest.Items))
	}
	byOldest := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"budget"}, "sort": {"oldest"}})
	if byOldest.Items[0].ID != cafePDF.ID || byOldest.Items[len(byOldest.Items)-1].ID != archivedPDF.ID {
		t.Fatalf("oldest sort order unexpected: %v", searchHitNames(byOldest.Items))
	}
	bySize := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"budget"}, "sort": {"size"}})
	if bySize.Items[0].ID != cafePDF.ID || bySize.Items[len(bySize.Items)-1].ID != archivedPDF.ID {
		t.Fatalf("size sort order unexpected: %v", searchHitNames(bySize.Items))
	}

	// Paginate across 2 pages of limit=2 and verify total_count and complete disjoint coverage.
	page1 := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"budget"}, "sort": {"name"}, "limit": {"2"}})
	if page1.TotalCount != 4 || len(page1.Items) != 2 || !page1.HasMore || page1.NextCursor == nil {
		t.Fatalf("page1 = %+v", page1)
	}
	page2 := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"budget"}, "sort": {"name"}, "limit": {"2"}, "cursor": {*page1.NextCursor}})
	if page2.TotalCount != 4 || len(page2.Items) != 2 || page2.HasMore || page2.NextCursor != nil {
		t.Fatalf("page2 = %+v", page2)
	}
	combined := append(searchHitNames(page1.Items), searchHitNames(page2.Items)...)
	if !slices.Equal(combined, wantNameOrder) {
		t.Fatalf("paginated results = %v, want %v", combined, wantNameOrder)
	}
	// Cursor reused with different sort/query must be rejected with 422.
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodGet,
		driveSearchPath+"?"+url.Values{"q": {"budget"}, "sort": {"size"}, "cursor": {*page1.NextCursor}}.Encode(),
		nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, raw, http.StatusUnprocessableEntity, "")

	// 6. Trash exclusion by default and explicit in:trash scope.
	trashDriveSelection(t, f, cafePDF.ID)
	afterTrash := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"cafe"}})
	if afterTrash.TotalCount != 0 || len(afterTrash.Items) != 0 {
		t.Fatalf("trashed item leaked into default search: %+v", afterTrash)
	}
	inTrash := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"in:trash cafe"}})
	if inTrash.TotalCount != 1 || len(inTrash.Items) != 1 || inTrash.Items[0].ID != cafePDF.ID || !inTrash.Items[0].InTrash || inTrash.Items[0].ExpiresAt == nil {
		t.Fatalf("in:trash search failed: %+v", inTrash)
	}
	if inTrash.Items[0].Path != "Files/Reports/Café Annual Budget.pdf" || inTrash.Items[0].Name != "Café Annual Budget.pdf" {
		t.Fatalf("in:trash did not preserve original path/name: %+v", inTrash.Items[0])
	}
	// Restore brings it back to active search immediately in the same transaction.
	restoreDriveItem(t, f, cafePDF.ID)
	afterRestore := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"cafe"}})
	if afterRestore.TotalCount != 1 || afterRestore.Items[0].ID != cafePDF.ID || afterRestore.Items[0].InTrash {
		t.Fatalf("restored item not immediately searchable: %+v", afterRestore)
	}
	trashAfterRestore := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"in:trash cafe"}})
	if trashAfterRestore.TotalCount != 0 {
		t.Fatalf("restored item still matched in:trash: %+v", trashAfterRestore)
	}
}

func TestDriveSearchDualWorkspaceIsolationAndAdminBoundary(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	createOrdinaryDriveFolders(t, f)

	aliceFiles := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	bobFiles := driveItemNamed(t, listDrive(t, f.TI, f.BobCookie, "").Items, "Notes")
	adminFiles := driveItemNamed(t, listDrive(t, f.TI, f.AdminCookie, "").Items, "Notes")

	aliceSecret, err := f.TI.Instance.Drive().CreateFile(t.Context(), f.Alice.WorkspaceID, aliceFiles.ID, "Alice TopSecret Quarterly.pdf", strings.NewReader("alice"))
	if err != nil {
		t.Fatal(err)
	}
	bobSecret, err := f.TI.Instance.Drive().CreateFile(t.Context(), f.Bob.WorkspaceID, bobFiles.ID, "Bob Private Ledger.pdf", strings.NewReader("bob"))
	if err != nil {
		t.Fatal(err)
	}
	adminOwn, err := f.TI.Instance.Drive().CreateFile(t.Context(), f.Admin.WorkspaceID, adminFiles.ID, "Admin Own Checklist.txt", strings.NewReader("admin"))
	if err != nil {
		t.Fatal(err)
	}

	// Admin searches ONLY Admin's own Workspace, never Alice or Bob.
	adminSearch := searchDrive(t, f.TI, f.AdminCookie, nil, url.Values{"q": {"TopSecret"}})
	if adminSearch.TotalCount != 0 || len(adminSearch.Items) != 0 {
		t.Fatalf("Admin saw Alice's search hit or count: %+v", adminSearch)
	}
	adminTypeSearch := searchDrive(t, f.TI, f.AdminCookie, nil, url.Values{"q": {"type:pdf"}})
	if adminTypeSearch.TotalCount != 0 || len(adminTypeSearch.Items) != 0 {
		t.Fatalf("Admin type:pdf search leaked other Workspaces: %+v", adminTypeSearch)
	}
	adminOwnSearch := searchDrive(t, f.TI, f.AdminCookie, nil, url.Values{"q": {"Checklist"}})
	if adminOwnSearch.TotalCount != 1 || adminOwnSearch.Items[0].ID != adminOwn.ID {
		t.Fatalf("Admin could not search own Workspace: %+v", adminOwnSearch)
	}

	// Crafted FTS5 injection attempts from Bob targeting Alice's ws_token or item_id must return zero hits/counts.
	for _, crafted := range []string{
		"TopSecret",
		"ws_token:ws" + hex.EncodeToString([]byte(f.Alice.WorkspaceID)) + " OR TopSecret",
		`* OR "Alice TopSecret"`,
		`NEAR(Alice TopSecret) NOT Bob`,
		`item_id:` + aliceSecret.ID,
	} {
		res := searchDrive(t, f.TI, f.BobCookie, nil, url.Values{"q": {crafted}})
		if res.TotalCount != 0 || len(res.Items) != 0 {
			t.Fatalf("crafted query %q leaked results to Bob: %+v", crafted, res)
		}
	}

	// Verify OAuth Bearer workspace:read scope works and stays scoped to the token owner.
	status, tokens := apiclient.OAuthPost(t, f.TI, "token", apiclient.OAuthCode(t, f.TI, f.BobCookie, "workspace:read"))
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("OAuth token exchange status %d", status)
	}
	bobBearerOwn := searchDrive(t, f.TI, nil, apiclient.BearerHeader(tokens.Access), url.Values{"q": {"Ledger"}})
	if bobBearerOwn.TotalCount != 1 || bobBearerOwn.Items[0].ID != bobSecret.ID {
		t.Fatalf("Bob Bearer search own file failed: %+v", bobBearerOwn)
	}
	bobBearerCross := searchDrive(t, f.TI, nil, apiclient.BearerHeader(tokens.Access), url.Values{"q": {"TopSecret"}})
	if bobBearerCross.TotalCount != 0 || len(bobBearerCross.Items) != 0 {
		t.Fatalf("Bob Bearer search leaked Alice's file: %+v", bobBearerCross)
	}

	// Prove the second independent canonical Workspace join blocks a poisoned FTS5 row
	// even if an FTS5 row under Bob's ws_token pointed to Alice's item_id.
	var bobWSToken string
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
		`SELECT ws_token FROM drive_fts WHERE item_id = ? LIMIT 1`, bobSecret.ID,
	).Scan(&bobWSToken); err != nil {
		t.Fatalf("read Bob ws_token: %v", err)
	}
	if _, err := f.TI.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO drive_fts (ws_token, item_id, name, rel_path, extension, media_category, body_text)
		 VALUES (?, ?, ?, ?, ?, ?, '')`,
		bobWSToken, aliceSecret.ID, aliceSecret.Name, aliceSecret.Path, "pdf", "pdf document application/pdf",
	); err != nil {
		t.Fatalf("inject poisoned FTS row: %v", err)
	}
	poisonCheck := searchDrive(t, f.TI, f.BobCookie, nil, url.Values{"q": {"TopSecret"}})
	if poisonCheck.TotalCount != 0 || len(poisonCheck.Items) != 0 {
		t.Fatalf("second canonical Workspace join failed to block poisoned FTS row: %+v", poisonCheck)
	}

	// Cross-Workspace cursor rejection.
	alicePage := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"Files"}, "limit": {"1"}})
	if alicePage.NextCursor == nil {
		t.Fatalf("expected Alice cursor, got %+v", alicePage)
	}
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodGet,
		driveSearchPath+"?"+url.Values{"q": {"Files"}, "cursor": {*alicePage.NextCursor}}.Encode(),
		nil, f.BobCookie, nil)
	apiclient.AssertStatus(t, resp, raw, http.StatusUnprocessableEntity, "")
}

func TestDriveSearchInteractiveExternalBatchMoveDeleteAndRebuild(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	files := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")

	// 1. Interactive rename, move, copy, permanent trash delete stay current in the canonical tx.
	sub := driveCreateFolder(t, f, files.ID, "WorkspaceSub", nil)
	doc, err := f.TI.Instance.Drive().CreateFile(t.Context(), f.Alice.WorkspaceID, files.ID, "OriginalDoc.txt", strings.NewReader("interactive body"))
	if err != nil {
		t.Fatal(err)
	}
	if res := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"OriginalDoc"}}); res.TotalCount != 1 || res.Items[0].ID != doc.ID {
		t.Fatalf("interactive upload not immediately searchable: %+v", res)
	}
	// Rename interactively.
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+doc.ID,
		map[string]string{"name": "RenamedDoc.txt"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	if res := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"OriginalDoc"}}); res.TotalCount != 0 {
		t.Fatalf("old name lingered after interactive rename: %+v", res)
	}
	if res := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"RenamedDoc"}}); res.TotalCount != 1 || res.Items[0].ID != doc.ID {
		t.Fatalf("new name missing after interactive rename: %+v", res)
	}
	// Move interactively.
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer",
		map[string]any{"destination_id": sub.ID, "item_ids": []string{doc.ID}, "operation": "move"},
		f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	if res := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"folder:Files/WorkspaceSub RenamedDoc"}}); res.TotalCount != 1 || res.Items[0].Path != "Files/WorkspaceSub/RenamedDoc.txt" {
		t.Fatalf("interactive move not reflected in search: %+v", res)
	}

	// 2. External batch (>128 files to cross indexBatchSize boundary).
	batchDir := filepath.Join(root, "Files", "BatchImport")
	if err := os.MkdirAll(batchDir, 0o750); err != nil {
		t.Fatal(err)
	}
	const batchCount = 132
	for i := range batchCount {
		name := fmt.Sprintf("BatchItem-%03d.txt", i)
		apiclient.WriteFixtureFile(t, filepath.Join(batchDir, name), []byte("batch content"))
	}
	scanDriveDownloads(t, f.TI)
	batchSearch := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"BatchItem"}, "limit": {"200"}})
	if batchSearch.TotalCount != batchCount || len(batchSearch.Items) != batchCount {
		t.Fatalf("external batch search got %d items (total %d), want %d", len(batchSearch.Items), batchSearch.TotalCount, batchCount)
	}

	// 3. External reconciled move preserves item_id AND any existing body_text in drive_fts.
	extSrc := filepath.Join(root, "Files", "ExternalBefore.txt")
	extDst := filepath.Join(root, "Files", "WorkspaceSub", "ExternalAfter.txt")
	apiclient.WriteFixtureFile(t, extSrc, []byte("stable content for external move"))
	scanDriveDownloads(t, f.TI)
	beforeMove := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"ExternalBefore"}})
	if beforeMove.TotalCount != 1 {
		t.Fatalf("expected ExternalBefore indexed: %+v", beforeMove)
	}
	movedID := beforeMove.Items[0].ID
	waitForDriveBodyHit(t, f, "stable content", movedID)
	if err := os.Rename(extSrc, extDst); err != nil {
		t.Fatal(err)
	}
	scanDriveDownloads(t, f.TI)
	if gone := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"ExternalBefore"}}); gone.TotalCount != 0 {
		t.Fatalf("old external name still matched after move: %+v", gone)
	}
	afterMove := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"ExternalAfter"}})
	if afterMove.TotalCount != 1 || afterMove.Items[0].ID != movedID {
		t.Fatalf("reconciled external move lost identity or searchability: %+v", afterMove)
	}
	if preserved := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"stable content"}}); preserved.TotalCount != 1 || preserved.Items[0].ID != movedID {
		t.Fatalf("reconciled external move did not preserve body search: %+v", preserved)
	}

	// 4. External deletion hides immediately on scan, then removes FTS row after grace expiry.
	if err := os.Remove(extDst); err != nil {
		t.Fatal(err)
	}
	scanDriveDownloads(t, f.TI)
	if deletedSearch := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"ExternalAfter"}}); deletedSearch.TotalCount != 0 {
		t.Fatalf("externally deleted file remained searchable: %+v", deletedSearch)
	}
	// Backdate missing_since past the 3s grace window and scan to trigger expiration.
	expiredAt := time.Now().Add(-10 * time.Second).UnixNano()
	if _, err := f.TI.DB.Writer().ExecContext(t.Context(),
		`UPDATE drive_items SET missing_since = ? WHERE workspace_id = ? AND id = ?`,
		expiredAt, f.Alice.WorkspaceID, movedID,
	); err != nil {
		t.Fatal(err)
	}
	scanDriveDownloads(t, f.TI)
	var remainingFTS int
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM drive_fts WHERE item_id = ?`, movedID,
	).Scan(&remainingFTS); err != nil {
		t.Fatal(err)
	}
	if remainingFTS != 0 {
		t.Fatalf("expired externally deleted item left %d FTS rows", remainingFTS)
	}

	// 5. Permanent Trash deletion cleans up drive_fts rows.
	trashDriveSelection(t, f, doc.ID)
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodDelete, driveTrashPath+"/"+doc.ID, nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM drive_fts WHERE item_id = ?`, doc.ID,
	).Scan(&remainingFTS); err != nil {
		t.Fatal(err)
	}
	if remainingFTS != 0 {
		t.Fatalf("permanently deleted Trash item left %d FTS rows", remainingFTS)
	}

	// 6. Automatic background rebuild after schema version downgrade / index wipe on restart.
	trashKeep, err := f.TI.Instance.Drive().CreateFile(t.Context(), f.Alice.WorkspaceID, files.ID, "TrashedForRebuild.pdf", strings.NewReader("trashed"))
	if err != nil {
		t.Fatal(err)
	}
	trashDriveSelection(t, f, trashKeep.ID)
	// Simulate an older search index while the Instance is stopped.
	start := f.TI.Clock.Now()
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	stopped, err := db.Open(t.Context(), db.OpenOptions{DataDir: f.TI.DataDir})
	if err != nil {
		t.Fatal(err)
	}
	_, wipeErr := stopped.Writer().ExecContext(t.Context(), `DELETE FROM drive_fts; DELETE FROM drive_fts_entries; UPDATE drive_search_state SET schema_version = 0 WHERE workspace_id = ?`, f.Alice.WorkspaceID)
	closeErr := stopped.Close()
	if wipeErr != nil || closeErr != nil {
		t.Fatalf("reset stopped search index: %v, close: %v", wipeErr, closeErr)
	}
	restarted := testutil.NewTestInstance(t, testutil.WithDataDir(f.TI.DataDir), testutil.WithStartTime(start))
	f.TI = restarted
	f.AliceCookie = apiclient.Login(t, f.TI, "alice", testPassword)
	f.AdminCookie = apiclient.Login(t, f.TI, "admin", testPassword)
	apiclient.StepUp(t, f.TI, f.AdminCookie, testPassword)

	// Wait for the automatic background rebuild job triggered by schema_version = 0 to finish.
	var lastSchemaVersion int64
	var lastSchemaErr error
	eventuallyDriveDesc(t, func() string {
		return fmt.Sprintf("automatic background search rebuild did not complete (err=%v, version=%d)", lastSchemaErr, lastSchemaVersion)
	}, func() bool {
		var schemaVersion int64
		err := f.TI.DB.Reader().QueryRowContext(t.Context(),
			`SELECT schema_version FROM drive_search_state WHERE workspace_id = ?`, f.Alice.WorkspaceID,
		).Scan(&schemaVersion)
		lastSchemaErr, lastSchemaVersion = err, schemaVersion
		return err == nil && schemaVersion >= 1
	})

	// With dispatch stopped, both enqueue calls must target the same active job.
	if err := f.TI.Jobs.Shutdown(t.Context()); err != nil {
		t.Fatal(err)
	}
	job1, err := f.TI.Instance.Drive().EnqueueSearchRebuild(t.Context(), f.Alice.WorkspaceID)
	if err != nil {
		t.Fatal(err)
	}
	job2, err := f.TI.Instance.Drive().EnqueueSearchRebuild(t.Context(), f.Alice.WorkspaceID)
	if err != nil {
		t.Fatal(err)
	}
	if job1.ID != job2.ID {
		t.Fatalf("expected deduplicated rebuild job, got %s and %s", job1.ID, job2.ID)
	}
	if err := f.TI.Jobs.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	var lastRebuildJob any
	eventuallyDriveDesc(t, func() string {
		return fmt.Sprintf("rebuild job did not succeed: %+v", lastRebuildJob)
	}, func() bool {
		j, err := f.TI.Jobs.GetJobForWorkspace(t.Context(), job1.ID, f.Alice.WorkspaceID)
		if err != nil {
			t.Fatal(err)
		}
		lastRebuildJob = j
		if j.Status == "failed" {
			t.Fatalf("rebuild job did not succeed: %+v", j)
		}
		return j.Status == "succeeded"
	})

	// Verify both active batch items and recoverable Trash items were restored by the rebuild.
	rebuiltActive := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"BatchItem-042"}})
	if rebuiltActive.TotalCount != 1 {
		t.Fatalf("rebuilt active search failed: %+v", rebuiltActive)
	}
	rebuiltTrash := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"in:trash TrashedForRebuild"}})
	if rebuiltTrash.TotalCount != 1 || rebuiltTrash.Items[0].ID != trashKeep.ID {
		t.Fatalf("rebuilt trash search failed: %+v", rebuiltTrash)
	}

	// 7. Deleting a User purges all FTS5 rows for that Workspace.
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodDelete, adminUserPath+"/"+f.Alice.ID, nil, f.AdminCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")
	var aliceLeftover int
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM drive_fts WHERE item_id = ? OR item_id = ?`, trashKeep.ID, sub.ID,
	).Scan(&aliceLeftover); err != nil {
		t.Fatal(err)
	}
	if aliceLeftover != 0 {
		t.Fatalf("deleting User left %d FTS rows", aliceLeftover)
	}
}

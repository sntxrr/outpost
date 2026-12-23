package drive_test

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
	"github.com/tumbleweedlabs/outpost/internal/testutil/fakes3"
)

func openWatcherFreeDriveService(t *testing.T) (*drive.Service, *db.Store, string, string) {
	t.Helper()
	ctx := t.Context()
	dataDir := t.TempDir()
	clk := clock.NewFake(time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC))
	store := dbtest.Open(t, db.OpenOptions{DataDir: dataDir})
	cfg := &config.Config{DataDir: dataDir, StorageBackend: drive.StorageBackendLocal, DriveTrashRetentionDays: 30}
	changes := wsync.NewService(store, clk)
	svc, err := drive.Open(ctx, cfg, store, clk, changes, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("drive.Open: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })

	userID := id.MustNew(id.PrefixUser)
	workspaceID := "ws_" + userID
	now := db.FormatTime(clk.Now())
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "rec@example.test", Username: "recuser",
			DisplayName: "Rec User", PasswordHash: sql.NullString{String: "x", Valid: true}, IsAdmin: 0, Status: "active",
			StorageSlug: "recuser", CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID: workspaceID, UserID: userID, CreatedAt: now,
		}); err != nil {
			return err
		}
		return svc.ProvisionNewTx(ctx, q, workspaceID, "recuser")
	}); err != nil {
		t.Fatalf("provision watcher-free workspace: %v", err)
	}
	return svc, store, workspaceID, filepath.Join(cfg.LocalStorageRoot(), "users", "recuser")
}

func TestDriveRecursiveListQueryPlanUsesWorkspaceIDIndex(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)

	// Extract the exact sqlc-generated query so any query drift that loses the
	// (workspace_id, id) index fails this test immediately.
	src, err := os.ReadFile(filepath.Join("..", "db", "sqlcgen", "drive_views.sql.go"))
	if err != nil {
		t.Fatalf("read generated sqlc file: %v", err)
	}
	const marker = "const listDriveRecursiveItems = `"
	_, after, ok := strings.Cut(string(src), marker)
	if !ok {
		t.Fatalf("missing %q in generated drive_views.sql.go", marker)
	}
	querySQL, _, ok := strings.Cut(after, "`")
	if !ok || strings.TrimSpace(querySQL) == "" {
		t.Fatalf("unterminated listDriveRecursiveItems SQL constant")
	}

	rows, err := f.TI.DB.Reader().QueryContext(t.Context(), "EXPLAIN QUERY PLAN\n"+querySQL,
		f.Alice.WorkspaceID, "", 0, 0, 501,
	)
	if err != nil {
		t.Fatalf("EXPLAIN QUERY PLAN: %v", err)
	}
	defer rows.Close()

	var details []string
	for rows.Next() {
		var id, parent, notused int
		var detail string
		if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
			t.Fatalf("scan query plan: %v", err)
		}
		details = append(details, detail)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("query plan rows err: %v", err)
	}
	plan := strings.Join(details, "\n")
	if strings.Contains(strings.ToUpper(plan), "TEMP B-TREE FOR ORDER BY") {
		t.Fatalf("recursive query plan unexpectedly uses temp B-tree sort:\n%s", plan)
	}
	if !strings.Contains(plan, "workspace_id=? AND id>?") {
		t.Fatalf("recursive query plan did not use (workspace_id, id) keyset index:\n%s", plan)
	}
}

func TestDriveRecursiveListServiceKeysetFilteringLimitsAndZeroDiskStat(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	svc, store, workspaceID, root := openWatcherFreeDriveService(t)
	svc.SetLocalMissingGrace(driveMissingHeld)

	for _, rel := range []string{
		"Files/Alpha.txt",
		"Files/Nested/Beta.md",
		"Notes/Welcome.md",
		"Notes/.obsidian/app.json",
		"Notes/.obsidian/plugins/sample/manifest.json",
		".hidden-dir/inside.txt",
		"Files/.dotfile",
		".trash/ignored.txt",
		"Files/.DS_Store",
	} {
		apiclient.WriteFixtureFile(t, filepath.Join(root, rel), []byte("body:"+rel))
	}
	if err := svc.ScanExisting(ctx); err != nil {
		t.Fatalf("ScanExisting: %v", err)
	}

	// Remove Files/Alpha.txt from disk and mark its indexed row missing_since != 0
	// to confirm recursive listing excludes pending-missing rows.
	if err := os.Remove(filepath.Join(root, "Files", "Alpha.txt")); err != nil {
		t.Fatalf("remove Alpha.txt: %v", err)
	}
	if _, err := store.Writer().ExecContext(ctx,
		`UPDATE drive_items SET missing_since = 12345 WHERE workspace_id = ? AND rel_path = ?`,
		workspaceID, "Files/Alpha.txt",
	); err != nil {
		t.Fatalf("mark missing_since: %v", err)
	}

	// Collect all visible items across pages with limit=2.
	collectAll := func(showHidden bool, limit int) []drive.Item {
		t.Helper()
		var all []drive.Item
		cursor := ""
		for {
			page, err := svc.ListView(ctx, workspaceID, drive.ListOptions{
				Recursive:  true,
				ShowHidden: showHidden,
				Cursor:     cursor,
				Limit:      limit,
			})
			if err != nil {
				t.Fatalf("ListView(recursive, showHidden=%v, cursor=%q): %v", showHidden, cursor, err)
			}
			if page.Breadcrumbs == nil || len(page.Breadcrumbs) != 0 {
				t.Fatalf("expected empty non-nil breadcrumbs, got %#v", page.Breadcrumbs)
			}
			if page.FolderLayout != "" {
				t.Fatalf("expected empty folder_layout, got %q", page.FolderLayout)
			}
			for _, item := range page.Items {
				if item.Kind == "folder" {
					if item.ItemCount != nil || item.HasSubfolders != nil || item.ModifiedAt != nil {
						t.Fatalf("recursive folder %q must omit summary fields: %+v", item.Path, item)
					}
				}
			}
			all = append(all, page.Items...)
			if !page.HasMore {
				if page.NextCursor != nil {
					t.Fatalf("expected nil next_cursor when has_more=false")
				}
				break
			}
			if page.NextCursor == nil || *page.NextCursor == "" {
				t.Fatalf("expected non-empty next_cursor when has_more=true")
			}
			cursor = *page.NextCursor
		}
		// Strictly ascending by stable item ID.
		for i := 1; i < len(all); i++ {
			if !(all[i-1].ID < all[i].ID) {
				t.Fatalf("recursive items not strictly sorted by id ASC at %d: %q >= %q", i, all[i-1].ID, all[i].ID)
			}
		}
		return all
	}

	pathsOf := func(items []drive.Item) []string {
		out := make([]string, len(items))
		for i, item := range items {
			out[i] = item.Path
		}
		slices.Sort(out)
		return out
	}

	visibleItems := collectAll(false, 2)
	visiblePaths := pathsOf(visibleItems)
	for _, excluded := range []string{
		"Files/Alpha.txt",
		"Files/.dotfile",
		".hidden-dir",
		".hidden-dir/inside.txt",
		"Notes/.obsidian",
		"Notes/.obsidian/app.json",
		"Notes/.obsidian/plugins",
		"Notes/.obsidian/plugins/sample",
		"Notes/.obsidian/plugins/sample/manifest.json",
		".trash/ignored.txt",
		"Files/.DS_Store",
	} {
		if slices.Contains(visiblePaths, excluded) {
			t.Fatalf("show_hidden=false unexpectedly included %q in %v", excluded, visiblePaths)
		}
	}
	for _, included := range []string{"Files", "Files/Nested", "Files/Nested/Beta.md", "Notes", "Notes/Welcome.md"} {
		if !slices.Contains(visiblePaths, included) {
			t.Fatalf("show_hidden=false missing %q in %v", included, visiblePaths)
		}
	}

	hiddenItems := collectAll(true, 2)
	hiddenPaths := pathsOf(hiddenItems)
	for _, included := range []string{
		"Files", "Files/Nested", "Files/Nested/Beta.md",
		"Notes", "Notes/Welcome.md",
		"Notes/.obsidian", "Notes/.obsidian/app.json",
		"Notes/.obsidian/plugins", "Notes/.obsidian/plugins/sample", "Notes/.obsidian/plugins/sample/manifest.json",
		".hidden-dir", ".hidden-dir/inside.txt",
		"Files/.dotfile",
	} {
		if !slices.Contains(hiddenPaths, included) {
			t.Fatalf("show_hidden=true missing %q in %v", included, hiddenPaths)
		}
	}
	for _, excluded := range []string{"Files/Alpha.txt", ".trash/ignored.txt", "Files/.DS_Store"} {
		if slices.Contains(hiddenPaths, excluded) {
			t.Fatalf("show_hidden=true unexpectedly included %q in %v", excluded, hiddenPaths)
		}
	}

	// Zero disk stat proof: lock down Files/Nested and remove Notes/Welcome.md on
	// disk without rescanning. Single-item GetBrowsable (which stats disk) clears
	// Welcome.md's write_etag, while recursive listing serves the pure SQLite
	// snapshot with write_etag intact and zero filesystem errors.
	welcomeBefore := driveItemNamed(t, visibleItems, "Welcome.md")
	betaBefore := driveItemNamed(t, visibleItems, "Beta.md")
	if welcomeBefore.WriteETag == "" || betaBefore.WriteETag == "" {
		t.Fatalf("expected non-empty indexed write_etag: welcome=%+v beta=%+v", welcomeBefore, betaBefore)
	}
	if err := os.Remove(filepath.Join(root, "Notes", "Welcome.md")); err != nil {
		t.Fatalf("remove Welcome.md: %v", err)
	}
	nestedDir := filepath.Join(root, "Files", "Nested")
	if err := os.Chmod(nestedDir, 0o000); err != nil {
		t.Fatalf("chmod Files/Nested: %v", err)
	}
	t.Cleanup(func() { _ = os.Chmod(nestedDir, 0o750) })

	singleWelcome, err := svc.GetBrowsable(ctx, workspaceID, welcomeBefore.ID, false)
	if err != nil {
		t.Fatalf("GetBrowsable(Welcome.md): %v", err)
	}
	if singleWelcome.WriteETag != "" {
		t.Fatalf("expected GetBrowsable to stat disk and clear write_etag, got %q", singleWelcome.WriteETag)
	}
	afterDiskLock := collectAll(false, 50)
	welcomeAfter := driveItemNamed(t, afterDiskLock, "Welcome.md")
	betaAfter := driveItemNamed(t, afterDiskLock, "Beta.md")
	if welcomeAfter.WriteETag != welcomeBefore.WriteETag || betaAfter.WriteETag != betaBefore.WriteETag {
		t.Fatalf("recursive list did not serve pure SQLite snapshot: welcome=%q/%q beta=%q/%q",
			welcomeAfter.WriteETag, welcomeBefore.WriteETag, betaAfter.WriteETag, betaBefore.WriteETag)
	}

	// Cursor binding: recursive <-> show_hidden, recursive <-> non-recursive, malformed.
	recVisPage, err := svc.ListView(ctx, workspaceID, drive.ListOptions{Recursive: true, ShowHidden: false, Limit: 1})
	if err != nil || recVisPage.NextCursor == nil {
		t.Fatalf("recursive page1(show_hidden=false) = (%+v, %v)", recVisPage, err)
	}
	recHidPage, err := svc.ListView(ctx, workspaceID, drive.ListOptions{Recursive: true, ShowHidden: true, Limit: 1})
	if err != nil || recHidPage.NextCursor == nil {
		t.Fatalf("recursive page1(show_hidden=true) = (%+v, %v)", recHidPage, err)
	}
	stdPage, err := svc.ListView(ctx, workspaceID, drive.ListOptions{Limit: 1})
	if err != nil || stdPage.NextCursor == nil {
		t.Fatalf("non-recursive page1 = (%+v, %v)", stdPage, err)
	}

	for _, tc := range []struct {
		name string
		opts drive.ListOptions
	}{
		{"show_hidden false->true", drive.ListOptions{Recursive: true, ShowHidden: true, Cursor: *recVisPage.NextCursor}},
		{"show_hidden true->false", drive.ListOptions{Recursive: true, ShowHidden: false, Cursor: *recHidPage.NextCursor}},
		{"non-recursive->recursive", drive.ListOptions{Recursive: true, ShowHidden: false, Cursor: *stdPage.NextCursor}},
		{"recursive->non-recursive", drive.ListOptions{Recursive: false, ShowHidden: false, Cursor: *recVisPage.NextCursor}},
		{"malformed cursor", drive.ListOptions{Recursive: true, Cursor: "not-a-valid-cursor"}},
	} {
		if _, err := svc.ListView(ctx, workspaceID, tc.opts); !errors.Is(err, drive.ErrInvalidRecursiveCursor) {
			t.Fatalf("%s: err = %v, want ErrInvalidRecursiveCursor", tc.name, err)
		}
	}

	// Incompatible query options return ErrInvalidRecursiveOptions.
	for _, tc := range []struct {
		name string
		opts drive.ListOptions
	}{
		{"parent_id", drive.ListOptions{Recursive: true, ParentID: visibleItems[0].ID}},
		{"view=recent", drive.ListOptions{Recursive: true, View: "recent"}},
		{"view=starred", drive.ListOptions{Recursive: true, View: "starred"}},
		{"folders_only", drive.ListOptions{Recursive: true, FoldersOnly: true}},
		{"sort=name", drive.ListOptions{Recursive: true, Sort: "name"}},
		{"sort=modified", drive.ListOptions{Recursive: true, Sort: "modified"}},
		{"order=asc", drive.ListOptions{Recursive: true, Order: "asc"}},
		{"order=desc", drive.ListOptions{Recursive: true, Order: "desc"}},
	} {
		if _, err := svc.ListView(ctx, workspaceID, tc.opts); !errors.Is(err, drive.ErrInvalidRecursiveOptions) {
			t.Fatalf("%s: err = %v, want ErrInvalidRecursiveOptions", tc.name, err)
		}
	}

	// view="folder" is explicitly compatible with recursive=true.
	if _, err := svc.ListView(ctx, workspaceID, drive.ListOptions{Recursive: true, View: "folder", Limit: 10}); err != nil {
		t.Fatalf("recursive with view=folder failed: %v", err)
	}

	// ExcludeNoteFolders works with Recursive: true and binds its own cursor scope.
	noNotesPage1, err := svc.ListView(ctx, workspaceID, drive.ListOptions{Recursive: true, ExcludeNoteFolders: true, Limit: 2})
	if err != nil || noNotesPage1.NextCursor == nil {
		t.Fatalf("recursive ExcludeNoteFolders page1 = (%+v, %v)", noNotesPage1, err)
	}
	noNotesAll, err := svc.ListView(ctx, workspaceID, drive.ListOptions{Recursive: true, ShowHidden: true, ExcludeNoteFolders: true, Limit: 100})
	if err != nil {
		t.Fatalf("recursive ExcludeNoteFolders all: %v", err)
	}
	for _, item := range noNotesAll.Items {
		if item.Path == "Notes" || strings.HasPrefix(item.Path, "Notes/") {
			t.Fatalf("ExcludeNoteFolders leaked Notes item %q: %+v", item.Path, item)
		}
	}
	if !slices.ContainsFunc(noNotesAll.Items, func(i drive.Item) bool { return i.Path == "Files/Nested/Beta.md" }) {
		t.Fatalf("ExcludeNoteFolders missing non-Notes file: %+v", noNotesAll.Items)
	}
	if _, err := svc.ListView(ctx, workspaceID, drive.ListOptions{Recursive: true, ExcludeNoteFolders: false, Cursor: *noNotesPage1.NextCursor}); !errors.Is(err, drive.ErrInvalidRecursiveCursor) {
		t.Fatalf("ExcludeNoteFolders->included cursor mismatch err = %v, want ErrInvalidRecursiveCursor", err)
	}

	// Limit validation: >1000 rejected; default 500 and max 1000 honored.
	if _, err := svc.ListView(ctx, workspaceID, drive.ListOptions{Recursive: true, Limit: 1001}); !errors.Is(err, pagination.ErrInvalidLimit) {
		t.Fatalf("limit=1001 err = %v, want ErrInvalidLimit", err)
	}

	// Seed 1,005 indexed rows directly in SQLite (no watcher running) to prove
	// default=500 and full max=1,000 pagination (not a lower hidden cap).
	const bulkCount = 1005
	tx, err := store.Writer().BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < bulkCount; i++ {
		itemID := fmt.Sprintf("itm_01936800-0000-7000-8000-%012d", i+1)
		name := fmt.Sprintf("bulk-%04d.txt", i)
		if _, err := tx.ExecContext(ctx, `
INSERT INTO drive_items (id, workspace_id, rel_path, parent_id, name, kind, size_bytes, modified_ns, classification, missing_since)
VALUES (?, ?, ?, '', ?, 'file', 1, 1000, 'visible', 0)`,
			itemID, workspaceID, name, name,
		); err != nil {
			_ = tx.Rollback()
			t.Fatalf("insert bulk item %d: %v", i, err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}

	defaultPage, err := svc.ListView(ctx, workspaceID, drive.ListOptions{Recursive: true})
	if err != nil {
		t.Fatalf("default recursive page: %v", err)
	}
	if len(defaultPage.Items) != 500 || !defaultPage.HasMore || defaultPage.NextCursor == nil {
		t.Fatalf("default recursive page = len=%d hasMore=%v cursor=%v, want 500/true/non-nil", len(defaultPage.Items), defaultPage.HasMore, defaultPage.NextCursor)
	}

	maxPage1, err := svc.ListView(ctx, workspaceID, drive.ListOptions{Recursive: true, Limit: 1000})
	if err != nil {
		t.Fatalf("max recursive page 1: %v", err)
	}
	if len(maxPage1.Items) != 1000 || !maxPage1.HasMore || maxPage1.NextCursor == nil {
		t.Fatalf("max recursive page 1 = len=%d hasMore=%v cursor=%v, want 1000/true/non-nil", len(maxPage1.Items), maxPage1.HasMore, maxPage1.NextCursor)
	}
	maxPage2, err := svc.ListView(ctx, workspaceID, drive.ListOptions{Recursive: true, Limit: 1000, Cursor: *maxPage1.NextCursor})
	if err != nil {
		t.Fatalf("max recursive page 2: %v", err)
	}
	wantRemaining := len(visibleItems) + bulkCount - 1000
	if len(maxPage2.Items) != wantRemaining || maxPage2.HasMore || maxPage2.NextCursor != nil {
		t.Fatalf("max recursive page 2 = len=%d hasMore=%v, want %d/false", len(maxPage2.Items), maxPage2.HasMore, wantRemaining)
	}
}

func TestDriveRecursiveListHTTPContractHeadersErrorsAndDefaultLimits(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	ctx := t.Context()
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)

	apiclient.WriteFixtureFile(t, filepath.Join(root, "Files", "Report.txt"), []byte("report-bytes"))
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Files", "Sub", "Doc.md"), []byte("# Doc\n"))
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Notes", ".obsidian", "workspace.json"), []byte(`{"v":1}`))
	apiclient.WriteFixtureFile(t, filepath.Join(root, ".secret", "hidden.txt"), []byte("secret"))
	for i := 0; i < 60; i++ {
		apiclient.WriteFixtureFile(t, filepath.Join(root, fmt.Sprintf("root-file-%03d.txt", i)), []byte("x"))
	}
	if err := f.TI.Instance.Drive().ScanExisting(ctx); err != nil {
		t.Fatalf("ScanExisting: %v", err)
	}

	// Page 1 and 2 emit X-Outpost-Latest-Seq and omit folder summary keys in raw JSON.
	res1, raw1 := driveGetAfterIndex(t, f.TI, f.AliceCookie, driveItemsPath+"?recursive=true&limit=2")
	apiclient.AssertStatus(t, res1, raw1, http.StatusOK, "")
	seq1, err := strconv.ParseInt(res1.Header.Get("X-Outpost-Latest-Seq"), 10, 64)
	if err != nil || seq1 <= 0 {
		t.Fatalf("page 1 X-Outpost-Latest-Seq = %q: %v", res1.Header.Get("X-Outpost-Latest-Seq"), err)
	}
	if strings.Contains(string(raw1), `"item_count"`) || strings.Contains(string(raw1), `"has_subfolders"`) {
		t.Fatalf("recursive JSON unexpectedly included folder summary keys: %s", raw1)
	}
	page1 := apiclient.Decode[drive.Listing](t, raw1)
	if !page1.HasMore || page1.NextCursor == nil {
		t.Fatalf("expected page 1 to have more items: %+v", page1)
	}

	res2, raw2 := apiclient.DoJSON(t, f.TI, http.MethodGet, driveItemsPath+"?recursive=true&limit=2&cursor="+url.QueryEscape(*page1.NextCursor), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res2, raw2, http.StatusOK, "")
	seq2, err := strconv.ParseInt(res2.Header.Get("X-Outpost-Latest-Seq"), 10, 64)
	if err != nil || seq2 != seq1 {
		t.Fatalf("page 2 X-Outpost-Latest-Seq = %q (want %d): %v", res2.Header.Get("X-Outpost-Latest-Seq"), seq1, err)
	}

	// Cursor mismatch & malformed cursor -> 400 invalid_cursor.
	stdPage := listDrive(t, f.TI, f.AliceCookie, "?limit=1")
	if stdPage.NextCursor == nil {
		t.Fatalf("expected non-recursive cursor: %+v", stdPage)
	}
	for _, badQuery := range []string{
		"?recursive=true&show_hidden=true&cursor=" + url.QueryEscape(*page1.NextCursor),
		"?recursive=true&cursor=" + url.QueryEscape(*stdPage.NextCursor),
		"?cursor=" + url.QueryEscape(*page1.NextCursor),
		"?recursive=true&cursor=not-a-valid-cursor",
	} {
		res, body := apiclient.DoJSON(t, f.TI, http.MethodGet, driveItemsPath+badQuery, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, res, body, http.StatusBadRequest, "invalid_cursor")
	}

	// Incompatible query combinations -> 422.
	filesFolder := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	for _, badQuery := range []string{
		"?recursive=true&parent_id=" + url.QueryEscape(filesFolder.ID),
		"?recursive=true&view=recent",
		"?recursive=true&view=starred",
		"?recursive=true&folders_only=true",
		"?recursive=true&sort=name",
		"?recursive=true&sort=modified",
		"?recursive=true&order=asc",
		"?recursive=true&order=desc",
		"?recursive=true&limit=0",
		"?recursive=true&limit=1001",
		"?limit=201",
	} {
		res, body := apiclient.DoJSON(t, f.TI, http.MethodGet, driveItemsPath+badQuery, nil, f.AliceCookie, nil)
		if res.StatusCode != http.StatusUnprocessableEntity {
			t.Fatalf("GET %s status = %d, want 422 (body=%s)", badQuery, res.StatusCode, body)
		}
	}

	// Compatible view=folder and limit=1000 succeed.
	resOK, rawOK := apiclient.DoJSON(t, f.TI, http.MethodGet, driveItemsPath+"?recursive=true&view=folder&limit=1000", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resOK, rawOK, http.StatusOK, "")

	// Prove HTTP omitted limit defaults to 50 for non-recursive and 500 for recursive.
	stdDefault := listDrive(t, f.TI, f.AliceCookie, "")
	if len(stdDefault.Items) != 50 || !stdDefault.HasMore {
		t.Fatalf("non-recursive HTTP default limit = len=%d hasMore=%v, want 50/true", len(stdDefault.Items), stdDefault.HasMore)
	}
	recDefault := listDrive(t, f.TI, f.AliceCookie, "?recursive=true")
	if len(recDefault.Items) < 60 || recDefault.HasMore {
		t.Fatalf("recursive HTTP default limit = len=%d hasMore=%v, want >=60/false (default 500)", len(recDefault.Items), recDefault.HasMore)
	}
}

func waitDriveMutationSettled(t *testing.T, f driveFixture, res *http.Response, raw []byte, syncStatus int) {
	t.Helper()
	if res.StatusCode == syncStatus {
		return
	}
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	accepted := apiclient.Decode[struct {
		JobID string `json:"job_id"`
	}](t, raw)
	if accepted.JobID == "" {
		t.Fatalf("202 Accepted missing job_id: %s", raw)
	}
	eventuallyDrive(t, "Drive S3 mutation job "+accepted.JobID+" succeeded", func() bool {
		jRes, jRaw := apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/jobs/"+url.PathEscape(accepted.JobID), nil, f.AliceCookie, nil)
		if jRes.StatusCode != http.StatusOK {
			return false
		}
		job := apiclient.Decode[struct {
			Status    string `json:"status"`
			LastError string `json:"last_error"`
		}](t, jRaw)
		switch job.Status {
		case "succeeded":
			return true
		case "failed", "cancelled":
			t.Fatalf("Drive mutation job %s %s: %s", accepted.JobID, job.Status, job.LastError)
		}
		return false
	})
}

func paginateRecursiveHTTP(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, showHidden bool, limit int) ([]drive.Item, int64) {
	t.Helper()
	var (
		all      []drive.Item
		page1Seq int64
		cursor   string
	)
	for pageNum := 1; ; pageNum++ {
		q := fmt.Sprintf("?recursive=true&limit=%d", limit)
		if showHidden {
			q += "&show_hidden=true"
		}
		if cursor != "" {
			q += "&cursor=" + url.QueryEscape(cursor)
		}
		res, raw := driveGetAfterIndex(t, ti, cookie, driveItemsPath+q)
		apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
		seq, err := strconv.ParseInt(res.Header.Get("X-Outpost-Latest-Seq"), 10, 64)
		if err != nil || seq < 0 {
			t.Fatalf("page %d invalid X-Outpost-Latest-Seq %q: %v", pageNum, res.Header.Get("X-Outpost-Latest-Seq"), err)
		}
		if pageNum == 1 {
			page1Seq = seq
		}
		if strings.Contains(string(raw), `"item_count"`) || strings.Contains(string(raw), `"has_subfolders"`) {
			t.Fatalf("page %d included folder summary fields: %s", pageNum, raw)
		}
		listing := apiclient.Decode[drive.Listing](t, raw)
		for _, item := range listing.Items {
			if item.Kind == "folder" && (item.ItemCount != nil || item.HasSubfolders != nil || item.ModifiedAt != nil) {
				t.Fatalf("page %d folder %q unexpectedly populated summary fields: %+v", pageNum, item.Path, item)
			}
		}
		all = append(all, listing.Items...)
		if !listing.HasMore {
			if listing.NextCursor != nil {
				t.Fatalf("page %d expected nil next_cursor when has_more=false", pageNum)
			}
			break
		}
		if listing.NextCursor == nil || *listing.NextCursor == "" {
			t.Fatalf("page %d expected next_cursor when has_more=true", pageNum)
		}
		cursor = *listing.NextCursor
	}
	for i := 1; i < len(all); i++ {
		if !(all[i-1].ID < all[i].ID) {
			t.Fatalf("recursive pagination not sorted strictly by id ASC at %d: %q >= %q", i, all[i-1].ID, all[i].ID)
		}
	}
	return all, page1Seq
}

func TestDriveRecursiveListLocalAndS3ParityWithZeroS3Calls(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	mod := time.Date(2026, 5, 10, 12, 0, 0, 0, time.UTC)

	seedFiles := []struct {
		rel  string
		body string
	}{
		{"Notes/Welcome.md", "# Welcome\n"},
		{"Notes/.obsidian/app.json", `{"livePreview":true}`},
		{"Files/Alpha.txt", "alpha-content"},
		{"Files/Nested/Beta.md", "# Beta\n"},
		{"Files/Trashed.txt", "delete-me"},
		{"Files/.dotfile", "hidden-file"},
		{".hidden-dir/inside.txt", "hidden-child"},
		{".trash/external.txt", "ignored-trash"},
	}

	// 1. Local Disk fixture.
	localF := newSingleUserDriveFixture(t)
	localRoot := localF.TI.WorkspaceStoragePath(t, localF.Alice.WorkspaceID)
	for _, sf := range seedFiles {
		p := filepath.Join(localRoot, sf.rel)
		apiclient.WriteFixtureFile(t, p, []byte(sf.body))
		if err := os.Chtimes(p, mod, mod); err != nil {
			t.Fatal(err)
		}
	}
	if err := localF.TI.Instance.Drive().ScanExisting(ctx); err != nil {
		t.Fatalf("local ScanExisting: %v", err)
	}

	// 2. S3 fixture with identical tree.
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, "rec-parity-bucket")
	s3F := newSingleUserDriveFixture(t, testutil.WithEnv(map[string]string{
		"OUTPOST_STORAGE_BACKEND":              "s3",
		"OUTPOST_STORAGE_S3_ENDPOINT":          s3.URL(),
		"OUTPOST_STORAGE_S3_BUCKET":            "rec-parity-bucket",
		"OUTPOST_STORAGE_S3_PREFIX":            "ws",
		"OUTPOST_STORAGE_S3_ACCESS_KEY_ID":     fakes3.TestAccessKey,
		"OUTPOST_STORAGE_S3_SECRET_ACCESS_KEY": fakes3.TestSecretKey,
	}), testutil.WithS3HTTPClient(s3.Client()))
	waitS3SeedSucceeded(t, s3F.TI, s3F.Alice.WorkspaceID)

	slug, err := s3F.TI.DB.Queries().GetDriveStorageSlug(ctx, s3F.Alice.WorkspaceID)
	if err != nil {
		t.Fatalf("GetDriveStorageSlug: %v", err)
	}
	for _, sf := range seedFiles {
		s3.Put("rec-parity-bucket", "ws/users/"+slug+"/"+sf.rel, []byte(sf.body), mod)
	}
	if err := s3F.TI.Instance.Drive().ScanExisting(ctx); err != nil {
		t.Fatalf("S3 ScanExisting: %v", err)
	}

	// Apply identical star, tag, and soft-trash mutations on both backends.
	applyMutations := func(f driveFixture) {
		t.Helper()
		headers := apiclient.SameOriginHeaders(f.TI)
		initial, _ := paginateRecursiveHTTP(t, f.TI, f.AliceCookie, false, 100)
		alpha := driveItemNamed(t, initial, "Alpha.txt")
		beta := driveItemNamed(t, initial, "Beta.md")
		trashed := driveItemNamed(t, initial, "Trashed.txt")

		res, raw := apiclient.DoJSON(t, f.TI, http.MethodPut, driveItemsPath+"/stars", map[string]any{
			"item_ids": []string{alpha.ID}, "starred": true,
		}, f.AliceCookie, headers)
		apiclient.AssertStatus(t, res, raw, http.StatusNoContent, "")

		res, raw = apiclient.DoJSON(t, f.TI, http.MethodPut, driveItemsPath+"/"+beta.ID+"/tags", map[string]any{
			"tags": []string{"project/wave1"},
		}, f.AliceCookie, headers)
		apiclient.AssertStatus(t, res, raw, http.StatusOK, "")

		res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath, map[string]any{
			"item_ids": []string{trashed.ID},
		}, f.AliceCookie, headers)
		waitDriveMutationSettled(t, f, res, raw, http.StatusNoContent)
	}
	applyMutations(localF)
	applyMutations(s3F)

	// Wait for all background S3 body-extraction jobs to finish so S3 stats reflect
	// strictly the recursive listing calls below.
	s3Initial, _ := paginateRecursiveHTTP(t, s3F.TI, s3F.AliceCookie, false, 100)
	s3Alpha := driveItemNamed(t, s3Initial, "Alpha.txt")
	waitForDriveBodyHit(t, s3F, "alpha-content", s3Alpha.ID)
	eventuallyDrive(t, "all S3 background jobs settled", func() bool {
		var pending int
		if err := s3F.TI.DB.Reader().QueryRowContext(ctx,
			`SELECT COUNT(*) FROM jobs WHERE workspace_id = ? AND status IN ('queued', 'running')`,
			s3F.Alice.WorkspaceID,
		).Scan(&pending); err != nil {
			t.Fatal(err)
		}
		return pending == 0
	})

	type parityShape struct {
		Path         string
		Name         string
		Kind         string
		SizeBytes    int64
		MIMEType     string
		Starred      bool
		Hidden       bool
		Tags         string
		HasWriteETag bool
		HasParent    bool
	}
	shapeOf := func(items []drive.Item) []parityShape {
		out := make([]parityShape, 0, len(items))
		for _, item := range items {
			out = append(out, parityShape{
				Path:         item.Path,
				Name:         item.Name,
				Kind:         item.Kind,
				SizeBytes:    item.SizeBytes,
				MIMEType:     item.MIMEType,
				Starred:      item.Starred,
				Hidden:       item.Hidden,
				Tags:         strings.Join(item.Tags, ","),
				HasWriteETag: item.WriteETag != "",
				HasParent:    item.ParentID != "",
			})
		}
		slices.SortFunc(out, func(a, b parityShape) int { return strings.Compare(a.Path, b.Path) })
		return out
	}

	// Reset S3 request counters right before recursive listing and prove ZERO S3 requests.
	s3.ResetStats()
	for _, showHidden := range []bool{false, true} {
		localItems, _ := paginateRecursiveHTTP(t, localF.TI, localF.AliceCookie, showHidden, 2)
		s3Items, _ := paginateRecursiveHTTP(t, s3F.TI, s3F.AliceCookie, showHidden, 2)

		localShapes := shapeOf(localItems)
		s3Shapes := shapeOf(s3Items)
		if !slices.Equal(localShapes, s3Shapes) {
			t.Fatalf("Local vs S3 recursive parity mismatch (show_hidden=%v):\nlocal=%+v\ns3   =%+v", showHidden, localShapes, s3Shapes)
		}
		for _, item := range localItems {
			if item.Name == "Trashed.txt" || strings.HasPrefix(item.Path, ".trash/") {
				t.Fatalf("trashed item leaked into recursive listing (show_hidden=%v): %+v", showHidden, item)
			}
			if item.Kind == "file" && item.WriteETag == "" {
				t.Fatalf("expected non-empty write_etag on file %q: %+v", item.Path, item)
			}
			if item.Kind == "folder" && item.WriteETag != "" {
				t.Fatalf("expected empty write_etag on folder %q: %+v", item.Path, item)
			}
		}
		hasObsidian := slices.ContainsFunc(localItems, func(i drive.Item) bool { return i.Path == "Notes/.obsidian/app.json" })
		hasHiddenChild := slices.ContainsFunc(localItems, func(i drive.Item) bool { return i.Path == ".hidden-dir/inside.txt" })
		if hasObsidian != showHidden || hasHiddenChild != showHidden {
			t.Fatalf("hidden visibility mismatch for show_hidden=%v: obsidian=%v hiddenChild=%v", showHidden, hasObsidian, hasHiddenChild)
		}
	}

	if heads, lists, gets := s3.HeadCount(), s3.ListCount(), s3.GetCount(); heads != 0 || lists != 0 || gets != 0 {
		t.Fatalf("S3 recursive listing triggered storage calls: HEAD=%d LIST=%d GET=%d, want 0/0/0", heads, lists, gets)
	}
}

func TestDriveRecursiveListMidPaginationRenameMoveAndSyncCatchUp(t *testing.T) {
	t.Parallel()

	for _, backend := range []string{"local", "s3"} {
		t.Run(backend, func(t *testing.T) {
			t.Parallel()
			var f driveFixture
			if backend == "local" {
				f = newSingleUserDriveFixture(t)
			} else {
				s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, "rec-midpage-bucket")
				f = newSingleUserDriveFixture(t, testutil.WithEnv(map[string]string{
					"OUTPOST_STORAGE_BACKEND":              "s3",
					"OUTPOST_STORAGE_S3_ENDPOINT":          s3.URL(),
					"OUTPOST_STORAGE_S3_BUCKET":            "rec-midpage-bucket",
					"OUTPOST_STORAGE_S3_PREFIX":            "ws",
					"OUTPOST_STORAGE_S3_ACCESS_KEY_ID":     fakes3.TestAccessKey,
					"OUTPOST_STORAGE_S3_SECRET_ACCESS_KEY": fakes3.TestSecretKey,
				}), testutil.WithS3HTTPClient(s3.Client()))
				waitS3SeedSucceeded(t, f.TI, f.Alice.WorkspaceID)
			}

			headers := apiclient.SameOriginHeaders(f.TI)
			folderA := driveCreateFolder(t, f, "", "FolderA", nil)
			folderB := driveCreateFolder(t, f, "", "FolderB", nil)

			// Upload 6 files into FolderA so recursive pagination at limit=2 spans
			// multiple pages, letting us return FolderA + a child before renaming
			// FolderA while additional items still remain on later pages.
			uploaded := make([]drive.Item, 0, 6)
			for _, name := range []string{"File1.txt", "File2.txt", "File3.txt", "File4.txt", "File5.txt", "File6.txt"} {
				res, raw := uploadBytes(t, f.TI, uploadURL(folderA.ID, name, ""), []byte("payload-"+name), f.AliceCookie, headers)
				apiclient.AssertStatus(t, res, raw, http.StatusCreated, "")
				up := apiclient.Decode[drive.UploadResult](t, raw)
				uploaded = append(uploaded, getDriveItem(t, f.TI, f.AliceCookie, up.ID))
			}

			// Snapshot initial pages until both FolderA and at least one child of
			// FolderA have been returned, capturing page 1's X-Outpost-Latest-Seq
			// as the delta baseline while several items remain unread.
			snapshot := make(map[string]drive.Item)
			seenIDs := make(map[string]bool)
			var (
				page1Seq     int64
				cursor       string
				lastSeenID   string
				seenChildOfA drive.Item
			)
			for pageNum := 1; ; pageNum++ {
				q := "?recursive=true&limit=2"
				if cursor != "" {
					q += "&cursor=" + url.QueryEscape(cursor)
				}
				res, raw := driveGetAfterIndex(t, f.TI, f.AliceCookie, driveItemsPath+q)
				apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
				seq, err := strconv.ParseInt(res.Header.Get("X-Outpost-Latest-Seq"), 10, 64)
				if err != nil || seq <= 0 {
					t.Fatalf("invalid page %d X-Outpost-Latest-Seq %q: %v", pageNum, res.Header.Get("X-Outpost-Latest-Seq"), err)
				}
				if pageNum == 1 {
					page1Seq = seq
				}
				page := apiclient.Decode[drive.Listing](t, raw)
				if len(page.Items) != 2 || !page.HasMore || page.NextCursor == nil {
					t.Fatalf("unexpected early page %d: %+v", pageNum, page)
				}
				for _, item := range page.Items {
					if seenIDs[item.ID] {
						t.Fatalf("duplicate item ID %q returned on early page %d", item.ID, pageNum)
					}
					seenIDs[item.ID] = true
					snapshot[item.ID] = item
					lastSeenID = item.ID
					if item.ParentID == folderA.ID && seenChildOfA.ID == "" {
						seenChildOfA = item
					}
				}
				cursor = *page.NextCursor
				if seenIDs[folderA.ID] && seenChildOfA.ID != "" {
					break
				}
			}

			// Pick items AFTER lastSeenID to rename, move, and trash mid-pagination.
			var (
				laterRename drive.Item
				laterMove   drive.Item
				laterTrash  drive.Item
			)
			for _, item := range uploaded {
				if item.ID <= lastSeenID {
					continue
				}
				switch {
				case laterRename.ID == "":
					laterRename = item
				case laterMove.ID == "":
					laterMove = item
				case laterTrash.ID == "":
					laterTrash = item
				}
			}
			if laterRename.ID == "" || laterMove.ID == "" || laterTrash.ID == "" || seenChildOfA.ID == "" {
				t.Fatalf("failed to select mid-pagination targets: lastSeenID=%s seenChildOfA=%+v uploaded=%+v", lastSeenID, seenChildOfA, uploaded)
			}

			// Mid-pagination mutations:
			// 1. Rename a later-page item to "000-RenamedFirst.txt" (would jump before cursor in name-sort!).
			res, raw := apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+laterRename.ID,
				map[string]string{"name": "000-RenamedFirst.txt"}, f.AliceCookie, headers)
			waitDriveMutationSettled(t, f, res, raw, http.StatusOK)

			// 2. Move another later-page item from FolderA to FolderB.
			res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
				"destination_id": folderB.ID,
				"item_ids":       []string{laterMove.ID},
				"operation":      "move",
			}, f.AliceCookie, headers)
			waitDriveMutationSettled(t, f, res, raw, http.StatusOK)

			// 3. Rename FolderA itself after FolderA AND seenChildOfA were already
			// returned on earlier pages, making seenChildOfA's cached path stale until
			// delta replay reconciles descendant upserts.
			res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+folderA.ID,
				map[string]string{"name": "FolderARenamed"}, f.AliceCookie, headers)
			waitDriveMutationSettled(t, f, res, raw, http.StatusOK)

			// 4. Soft-trash one file mid-pagination.
			res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath, map[string]any{
				"item_ids": []string{laterTrash.ID},
			}, f.AliceCookie, headers)
			waitDriveMutationSettled(t, f, res, raw, http.StatusNoContent)

			// 5. Upload a brand-new file mid-pagination.
			res, raw = uploadBytes(t, f.TI, uploadURL(folderB.ID, "AddedMidPage.txt", ""), []byte("new-midpage"), f.AliceCookie, headers)
			apiclient.AssertStatus(t, res, raw, http.StatusCreated, "")
			added := apiclient.Decode[drive.UploadResult](t, raw)

			// Finish draining the remaining pages starting from the saved cursor.
			for {
				res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet,
					driveItemsPath+"?recursive=true&limit=2&cursor="+url.QueryEscape(cursor), nil, f.AliceCookie, nil)
				apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
				if res.Header.Get("X-Outpost-Latest-Seq") == "" {
					t.Fatalf("missing X-Outpost-Latest-Seq on subsequent recursive page")
				}
				page := apiclient.Decode[drive.Listing](t, raw)
				for _, item := range page.Items {
					if seenIDs[item.ID] {
						t.Fatalf("duplicate item ID %q returned across recursive pages", item.ID)
					}
					seenIDs[item.ID] = true
					snapshot[item.ID] = item
				}
				if !page.HasMore {
					break
				}
				cursor = *page.NextCursor
			}

			// Neither the mid-pagination renamed item nor the moved item was skipped!
			if _, ok := snapshot[laterRename.ID]; !ok {
				t.Fatalf("mid-pagination renamed item %q was skipped during recursive pagination", laterRename.ID)
			}
			if _, ok := snapshot[laterMove.ID]; !ok {
				t.Fatalf("mid-pagination moved item %q was skipped during recursive pagination", laterMove.ID)
			}
			// Before delta replay, the already-returned child still has the stale FolderA/ prefix.
			if got := snapshot[seenChildOfA.ID].Path; got != "FolderA/"+seenChildOfA.Name {
				t.Fatalf("expected stale pre-replay path FolderA/%s, got %q", seenChildOfA.Name, got)
			}

			// Replay /api/v1/sync/changes?since=<page1_seq>&pillars=drive to reconcile
			// all concurrent mutations (including renamed ancestor paths, moves, adds, and deletes).
			since := page1Seq
			for {
				res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet,
					fmt.Sprintf("/api/v1/sync/changes?since=%d&pillars=drive&limit=200", since), nil, f.AliceCookie, nil)
				apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
				delta := apiclient.Decode[wsync.ListResult](t, raw)
				for _, ch := range delta.Items {
					if ch.Pillar != wsync.PillarDrive || ch.ResourceType != "item" {
						continue
					}
					switch ch.Op {
					case wsync.OpDelete:
						delete(snapshot, ch.ResourceID)
					case wsync.OpUpsert:
						gRes, gRaw := apiclient.DoJSON(t, f.TI, http.MethodGet,
							driveItemsPath+"/"+url.PathEscape(ch.ResourceID)+"?show_hidden=true", nil, f.AliceCookie, nil)
						if gRes.StatusCode == http.StatusNotFound {
							delete(snapshot, ch.ResourceID)
							continue
						}
						apiclient.AssertStatus(t, gRes, gRaw, http.StatusOK, "")
						snapshot[ch.ResourceID] = apiclient.Decode[drive.Item](t, gRaw)
					}
					if ch.Seq > since {
						since = ch.Seq
					}
				}
				if !delta.HasMore {
					break
				}
			}

			// Verify reconciled snapshot matches the final live server tree 100%.
			liveItems, _ := paginateRecursiveHTTP(t, f.TI, f.AliceCookie, false, 1000)
			if len(snapshot) != len(liveItems) {
				t.Fatalf("reconciled snapshot count = %d, want live count %d", len(snapshot), len(liveItems))
			}
			for _, live := range liveItems {
				got, ok := snapshot[live.ID]
				if !ok {
					t.Fatalf("reconciled snapshot missing live item %q (%s)", live.ID, live.Path)
				}
				if got.Name != live.Name || got.ParentID != live.ParentID || got.Path != live.Path {
					t.Fatalf("reconciled item %q mismatch: got (name=%q parent=%q path=%q), want (%q %q %q)",
						live.ID, got.Name, got.ParentID, got.Path, live.Name, live.ParentID, live.Path)
				}
			}
			if _, ok := snapshot[laterTrash.ID]; ok {
				t.Fatalf("reconciled snapshot still contains trashed item %q", laterTrash.ID)
			}
			if got, ok := snapshot[added.ID]; !ok || got.Name != "AddedMidPage.txt" || got.ParentID != folderB.ID {
				t.Fatalf("reconciled snapshot missing mid-pagination upload: %+v", got)
			}
			if got := snapshot[seenChildOfA.ID]; got.Path != "FolderARenamed/"+seenChildOfA.Name {
				t.Fatalf("reconciled seenChildOfA path = %q, want FolderARenamed/%s", got.Path, seenChildOfA.Name)
			}
			if got := snapshot[laterRename.ID]; got.Name != "000-RenamedFirst.txt" || got.Path != "FolderARenamed/000-RenamedFirst.txt" {
				t.Fatalf("reconciled laterRename = %+v, want FolderARenamed/000-RenamedFirst.txt", got)
			}
			if got := snapshot[laterMove.ID]; got.ParentID != folderB.ID || got.Path != "FolderB/"+laterMove.Name {
				t.Fatalf("reconciled laterMove = %+v, want FolderB/%s", got, laterMove.Name)
			}
		})
	}
}

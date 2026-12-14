package drive

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func insertTestShareLinkErr(ctx context.Context, store *db.Store, clk clock.Clock, workspaceID, userID, itemID string, expiresAt, revokedAt *time.Time) (string, error) {
	shareID := id.MustNew(id.PrefixShareLink)
	sum := sha256.Sum256([]byte(shareID))
	tokenHash := hex.EncodeToString(sum[:])
	nowStr := db.FormatTime(clk.Now().UTC())
	var exp, rev sql.NullString
	if expiresAt != nil {
		exp = sql.NullString{String: db.FormatTime(expiresAt.UTC()), Valid: true}
	}
	if revokedAt != nil {
		rev = sql.NullString{String: db.FormatTime(revokedAt.UTC()), Valid: true}
	}
	err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.InsertShareLink(ctx, sqlcgen.InsertShareLinkParams{
			ID:          shareID,
			WorkspaceID: workspaceID,
			UserID:      userID,
			ItemID:      itemID,
			TokenHash:   tokenHash,
			Label:       "test-share",
			ExpiresAt:   exp,
			CreatedAt:   nowStr,
			UpdatedAt:   nowStr,
		})
		if err != nil {
			return err
		}
		if rev.Valid {
			_, err = q.RevokeShareLinkForWorkspace(ctx, sqlcgen.RevokeShareLinkForWorkspaceParams{
				RevokedAt:     rev,
				RevokedReason: "user_revoked",
				UpdatedAt:     nowStr,
				WorkspaceID:   workspaceID,
				ID:            shareID,
			})
		}
		return err
	})
	return shareID, err
}

func insertTestShareLink(t *testing.T, store *db.Store, clk clock.Clock, workspaceID, userID, itemID string, expiresAt, revokedAt *time.Time) string {
	t.Helper()
	shareID, err := insertTestShareLinkErr(t.Context(), store, clk, workspaceID, userID, itemID, expiresAt, revokedAt)
	if err != nil {
		t.Fatalf("insert test share link: %v", err)
	}
	return shareID
}

func workspaceOwnerUserID(t *testing.T, store *db.Store, workspaceID string) string {
	t.Helper()
	var userID string
	if err := store.Reader().QueryRowContext(t.Context(),
		`SELECT user_id FROM workspaces WHERE id = ?`, workspaceID,
	).Scan(&userID); err != nil {
		t.Fatalf("lookup user_id for workspace %s: %v", workspaceID, err)
	}
	return userID
}

func createFolderHelper(t *testing.T, ctx context.Context, svc *Service, workspaceID, parentID, name string, reuse bool) (Item, error) {
	t.Helper()
	var item Item
	err := svc.WriteFolderCreation(ctx, workspaceID, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		item, _, err = svc.CreateFolderTx(ctx, q, workspaceID, parentID, name, reuse)
		return err
	})
	return item, err
}

func setDriveFTSBodyForTest(t *testing.T, store *db.Store, workspaceID, itemID string, body sql.NullString) {
	t.Helper()
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		var rowID int64
		err := q.DB().QueryRowContext(ctx,
			`SELECT fts_rowid FROM drive_fts_entries WHERE workspace_id = ? AND item_id = ?`,
			workspaceID, itemID,
		).Scan(&rowID)
		if err != nil {
			return err
		}
		_, err = q.DB().ExecContext(ctx, `UPDATE drive_fts SET body_text = ? WHERE rowid = ?`, body, rowID)
		return err
	}); err != nil {
		t.Fatalf("set drive_fts body for %s: %v", itemID, err)
	}
}

func mustItemByPath(t *testing.T, store *db.Store, workspaceID, relPath string) sqlcgen.DriveItem {
	t.Helper()
	row, err := store.Queries().GetDriveItemByPath(t.Context(), sqlcgen.GetDriveItemByPathParams{
		WorkspaceID: workspaceID,
		RelPath:     relPath,
	})
	if err != nil {
		t.Fatalf("GetDriveItemByPath(%q): %v", relPath, err)
	}
	return row
}

func TestDriveListExcludeNoteFolders(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	h := newDispatchHarness(t, false, nil)

	notesFolder := mustItemByPath(t, h.store, h.workspaceID, "Notes")
	notesSub, err := createFolderHelper(t, ctx, h.svc, h.workspaceID, notesFolder.ID, "Sub", false)
	if err != nil {
		t.Fatalf("create Notes/Sub: %v", err)
	}
	noteA, err := h.svc.CreateNote(ctx, h.workspaceID, notesFolder.ID, "Alpha.md", []byte("inside notes"), NoteCreateOptions{})
	if err != nil {
		t.Fatalf("create Notes/Alpha.md: %v", err)
	}
	noteB, err := h.svc.CreateNote(ctx, h.workspaceID, notesSub.ID, "Beta.md", []byte("nested note"), NoteCreateOptions{})
	if err != nil {
		t.Fatalf("create Notes/Sub/Beta.md: %v", err)
	}
	noteRaw, err := h.svc.CreateFile(ctx, h.workspaceID, notesFolder.ID, "raw.txt", strings.NewReader("non-md inside notes"))
	if err != nil {
		t.Fatalf("create Notes/raw.txt: %v", err)
	}

	// Sibling names around "Notes" in ASCII order must NOT be excluded:
	// '-' (45) < '/' (47) < '0' (48) < '2' (50) < '_' (95).
	notesDash, err := createFolderHelper(t, ctx, h.svc, h.workspaceID, "", "Notes-archive", false)
	if err != nil {
		t.Fatalf("create Notes-archive: %v", err)
	}
	notes2, err := createFolderHelper(t, ctx, h.svc, h.workspaceID, "", "Notes2", false)
	if err != nil {
		t.Fatalf("create Notes2: %v", err)
	}
	workFolder, err := createFolderHelper(t, ctx, h.svc, h.workspaceID, "", "Work", false)
	if err != nil {
		t.Fatalf("create Work: %v", err)
	}
	rootFileA, err := h.svc.CreateFile(ctx, h.workspaceID, "", "Notes_backup.txt", strings.NewReader("backup"))
	if err != nil {
		t.Fatalf("create Notes_backup.txt: %v", err)
	}
	rootFileB, err := h.svc.CreateFile(ctx, h.workspaceID, "", "zebra.txt", strings.NewReader("zebra"))
	if err != nil {
		t.Fatalf("create zebra.txt: %v", err)
	}
	workFile, err := h.svc.CreateFile(ctx, h.workspaceID, workFolder.ID, "plan.txt", strings.NewReader("plan"))
	if err != nil {
		t.Fatalf("create Work/plan.txt: %v", err)
	}

	// Star both Notes items and Drive items to verify starred view exclusion.
	if err := h.svc.SetStars(ctx, h.workspaceID, []string{notesFolder.ID, noteA.ID, notes2.ID, rootFileA.ID}, true, false, func(context.Context, *sqlcgen.Queries) error { return nil }); err != nil {
		t.Fatalf("SetStars: %v", err)
	}

	collectAllPages := func(opts ListOptions) ([]Item, []string) {
		var all []Item
		var cursors []string
		cursor := ""
		for {
			o := opts
			o.Cursor = cursor
			page, err := h.svc.ListView(ctx, h.workspaceID, o)
			if err != nil {
				t.Fatalf("ListView(%+v): %v", o, err)
			}
			all = append(all, page.Items...)
			if !page.HasMore {
				if page.NextCursor != nil && *page.NextCursor != "" {
					t.Fatalf("expected empty NextCursor when HasMore=false, got %q", *page.NextCursor)
				}
				break
			}
			if len(page.Items) != opts.Limit {
				t.Fatalf("short page before end: got %d items, want %d (opts=%+v)", len(page.Items), opts.Limit, opts)
			}
			if page.NextCursor == nil || *page.NextCursor == "" {
				t.Fatalf("expected NextCursor when HasMore=true")
			}
			cursors = append(cursors, *page.NextCursor)
			cursor = *page.NextCursor
		}
		return all, cursors
	}

	// 1. Default folder listing (name index fast path) with Limit=2 pagination.
	rootItems, rootCursors := collectAllPages(ListOptions{ExcludeNoteFolders: true, Limit: 2})
	wantRootNames := []string{notesDash.Name, notes2.Name, workFolder.Name, rootFileA.Name, rootFileB.Name}
	gotRootNames := make([]string, len(rootItems))
	for i, it := range rootItems {
		gotRootNames[i] = it.Name
	}
	if !slices.Equal(gotRootNames, wantRootNames) {
		t.Fatalf("root ExcludeNoteFolders names = %v, want %v", gotRootNames, wantRootNames)
	}
	// Verify unfiltered root listing still includes Notes.
	unfilteredRoot, _ := collectAllPages(ListOptions{ExcludeNoteFolders: false, Limit: 2})
	if len(unfilteredRoot) != len(wantRootNames)+1 {
		t.Fatalf("unfiltered root count = %d, want %d", len(unfilteredRoot), len(wantRootNames)+1)
	}

	// Cross-mode cursor rejection (filtered cursor must fail on unfiltered listing and vice versa).
	if len(rootCursors) == 0 {
		t.Fatal("expected at least one cursor from paginated root listing")
	}
	if _, err := h.svc.ListView(ctx, h.workspaceID, ListOptions{ExcludeNoteFolders: false, Cursor: rootCursors[0], Limit: 2}); !errors.Is(err, pagination.ErrInvalidCursor) {
		t.Fatalf("cross-mode unfiltered ListView error = %v, want ErrInvalidCursor", err)
	}
	unfilteredPage1, err := h.svc.ListView(ctx, h.workspaceID, ListOptions{ExcludeNoteFolders: false, Limit: 2})
	if err != nil {
		t.Fatalf("unfiltered page 1: %v", err)
	}
	if unfilteredPage1.NextCursor == nil {
		t.Fatal("expected NextCursor on unfiltered page 1")
	}
	if _, err := h.svc.ListView(ctx, h.workspaceID, ListOptions{ExcludeNoteFolders: true, Cursor: *unfilteredPage1.NextCursor, Limit: 2}); !errors.Is(err, pagination.ErrInvalidCursor) {
		t.Fatalf("cross-mode filtered ListView error = %v, want ErrInvalidCursor", err)
	}

	// 2. Descending / non-name sort (ListDriveViewItems SQL path) with Limit=1.
	descItems, _ := collectAllPages(ListOptions{Sort: "name", Order: "desc", ExcludeNoteFolders: true, Limit: 1})
	wantDesc := []string{workFolder.Name, notes2.Name, notesDash.Name, rootFileB.Name, rootFileA.Name}
	gotDesc := make([]string, len(descItems))
	for i, it := range descItems {
		gotDesc[i] = it.Name
	}
	if !slices.Equal(gotDesc, wantDesc) {
		t.Fatalf("desc ExcludeNoteFolders names = %v, want %v", gotDesc, wantDesc)
	}

	// 3. Recent view excludes Notes/Alpha.md, Notes/Sub/Beta.md, and Notes/raw.txt.
	recentItems, _ := collectAllPages(ListOptions{View: "recent", ExcludeNoteFolders: true, Limit: 2})
	gotRecentIDs := make([]string, len(recentItems))
	for i, it := range recentItems {
		gotRecentIDs[i] = it.ID
		if IsNoteFolderPath(it.Path) {
			t.Fatalf("recent listing leaked Notes path: %s", it.Path)
		}
	}
	for _, excludedID := range []string{noteA.ID, noteB.ID, noteRaw.ID} {
		if slices.Contains(gotRecentIDs, excludedID) {
			t.Fatalf("recent listing leaked excluded Note item %s", excludedID)
		}
	}
	for _, wantID := range []string{rootFileA.ID, rootFileB.ID, workFile.ID} {
		if !slices.Contains(gotRecentIDs, wantID) {
			t.Fatalf("recent listing missing Drive item %s (got %v)", wantID, gotRecentIDs)
		}
	}

	// 4. Starred view excludes starred Notes folder and Note file.
	starredItems, _ := collectAllPages(ListOptions{View: "starred", ExcludeNoteFolders: true, Limit: 1})
	gotStarredIDs := make([]string, len(starredItems))
	for i, it := range starredItems {
		gotStarredIDs[i] = it.ID
	}
	wantStarredIDs := []string{notes2.ID, rootFileA.ID}
	if !slices.Equal(gotStarredIDs, wantStarredIDs) {
		t.Fatalf("starred ExcludeNoteFolders IDs = %v, want %v", gotStarredIDs, wantStarredIDs)
	}

	// 5. Direct ParentID pointing to Notes or Notes/Sub returns ErrNotFound.
	for _, blockedParent := range []string{notesFolder.ID, notesSub.ID} {
		if _, err := h.svc.ListView(ctx, h.workspaceID, ListOptions{ParentID: blockedParent, ExcludeNoteFolders: true, Limit: 10}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("ListView(ParentID=%s, ExcludeNoteFolders=true) err = %v, want ErrNotFound", blockedParent, err)
		}
	}

	// 6. Parity between sqlc ListView and ExcludeNoteFolders SQL inside a non-Notes folder.
	if _, err := createFolderHelper(t, ctx, h.svc, h.workspaceID, workFolder.ID, "SubWork", false); err != nil {
		t.Fatalf("create Work/SubWork: %v", err)
	}
	for _, opts := range []ListOptions{
		{ParentID: workFolder.ID, Limit: 20},
		{ParentID: workFolder.ID, Sort: "modified", Order: "desc", Limit: 20},
		{ParentID: workFolder.ID, Sort: "size", Order: "asc", Limit: 20},
		{ParentID: workFolder.ID, Sort: "type", Order: "asc", Limit: 20},
		{ParentID: workFolder.ID, ShowHidden: true, Limit: 20},
	} {
		unfiltOpts := opts
		unfiltOpts.ExcludeNoteFolders = false
		filtOpts := opts
		filtOpts.ExcludeNoteFolders = true
		want, err := h.svc.ListView(ctx, h.workspaceID, unfiltOpts)
		if err != nil {
			t.Fatalf("parity unfiltered ListView(%+v): %v", unfiltOpts, err)
		}
		got, err := h.svc.ListView(ctx, h.workspaceID, filtOpts)
		if err != nil {
			t.Fatalf("parity filtered ListView(%+v): %v", filtOpts, err)
		}
		if len(got.Items) != len(want.Items) {
			t.Fatalf("parity len(%+v) = %d, want %d", opts, len(got.Items), len(want.Items))
		}
		for i := range want.Items {
			a, b := got.Items[i], want.Items[i]
			if a.ID != b.ID || a.Name != b.Name || a.Path != b.Path || a.Kind != b.Kind ||
				a.SizeBytes != b.SizeBytes || a.Starred != b.Starred || a.Hidden != b.Hidden {
				t.Fatalf("parity item[%d] mismatch (%+v): got=%+v want=%+v", i, opts, a, b)
			}
			if (a.ItemCount == nil) != (b.ItemCount == nil) || (a.ItemCount != nil && *a.ItemCount != *b.ItemCount) {
				t.Fatalf("parity item[%d] ItemCount mismatch (%+v): got=%v want=%v", i, opts, a.ItemCount, b.ItemCount)
			}
			if (a.HasSubfolders == nil) != (b.HasSubfolders == nil) || (a.HasSubfolders != nil && *a.HasSubfolders != *b.HasSubfolders) {
				t.Fatalf("parity item[%d] HasSubfolders mismatch (%+v): got=%v want=%v", i, opts, a.HasSubfolders, b.HasSubfolders)
			}
		}
	}
}

func TestDriveSearchExcludeNoteFolders(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	h := newDispatchHarness(t, false, nil)

	notesFolder := mustItemByPath(t, h.store, h.workspaceID, "Notes")
	notesSub, err := createFolderHelper(t, ctx, h.svc, h.workspaceID, notesFolder.ID, "Sub", false)
	if err != nil {
		t.Fatalf("create Notes/Sub: %v", err)
	}
	notesDash, err := createFolderHelper(t, ctx, h.svc, h.workspaceID, "", "Notes-archive", false)
	if err != nil {
		t.Fatalf("create Notes-archive: %v", err)
	}
	workFolder, err := createFolderHelper(t, ctx, h.svc, h.workspaceID, "", "Work", false)
	if err != nil {
		t.Fatalf("create Work: %v", err)
	}

	// Seed Notes items that match the search term "zephyr" strongly (in filename + body)
	// so any post-filter bug would corrupt BM25 ranking, TotalCount, LIMIT, and cursors.
	noteStrong, err := h.svc.CreateNote(ctx, h.workspaceID, notesFolder.ID, "zephyr-top.md", []byte("zephyr zephyr zephyr"), NoteCreateOptions{})
	if err != nil {
		t.Fatalf("create Notes/zephyr-top.md: %v", err)
	}
	noteNested, err := h.svc.CreateNote(ctx, h.workspaceID, notesSub.ID, "zephyr-nested.md", []byte("zephyr nested"), NoteCreateOptions{})
	if err != nil {
		t.Fatalf("create Notes/Sub/zephyr-nested.md: %v", err)
	}
	noteNonMD, err := h.svc.CreateFile(ctx, h.workspaceID, notesFolder.ID, "zephyr-raw.txt", strings.NewReader("zephyr raw text"))
	if err != nil {
		t.Fatalf("create Notes/zephyr-raw.txt: %v", err)
	}
	setDriveFTSBodyForTest(t, h.store, h.workspaceID, noteStrong.ID, sql.NullString{String: "zephyr zephyr zephyr", Valid: true})
	setDriveFTSBodyForTest(t, h.store, h.workspaceID, noteNested.ID, sql.NullString{String: "zephyr nested", Valid: true})
	setDriveFTSBodyForTest(t, h.store, h.workspaceID, noteNonMD.ID, sql.NullString{String: "zephyr raw text", Valid: true})

	// Seed Drive items (including sibling Notes-archive/ folder) that MUST appear.
	drive1, err := h.svc.CreateFile(ctx, h.workspaceID, workFolder.ID, "zephyr-alpha.txt", strings.NewReader("zephyr zephyr alpha"))
	if err != nil {
		t.Fatalf("create Work/zephyr-alpha.txt: %v", err)
	}
	drive2, err := h.svc.CreateFile(ctx, h.workspaceID, notesDash.ID, "zephyr-sibling.txt", strings.NewReader("zephyr sibling"))
	if err != nil {
		t.Fatalf("create Notes-archive/zephyr-sibling.txt: %v", err)
	}
	drive3, err := h.svc.CreateFile(ctx, h.workspaceID, "", "beta.txt", strings.NewReader("zephyr body only"))
	if err != nil {
		t.Fatalf("create beta.txt: %v", err)
	}
	setDriveFTSBodyForTest(t, h.store, h.workspaceID, drive1.ID, sql.NullString{String: "zephyr zephyr alpha", Valid: true})
	setDriveFTSBodyForTest(t, h.store, h.workspaceID, drive2.ID, sql.NullString{String: "zephyr sibling", Valid: true})
	setDriveFTSBodyForTest(t, h.store, h.workspaceID, drive3.ID, sql.NullString{String: "zephyr body only", Valid: true})

	// Also test a trashed Notes item vs trashed Drive item for in:trash.
	trashedNote, err := h.svc.CreateNote(ctx, h.workspaceID, notesFolder.ID, "zephyr-trashed-note.md", []byte("zephyr trashed"), NoteCreateOptions{})
	if err != nil {
		t.Fatalf("create trashed note: %v", err)
	}
	trashedDrive, err := h.svc.CreateFile(ctx, h.workspaceID, workFolder.ID, "zephyr-trashed-drive.txt", strings.NewReader("zephyr trashed"))
	if err != nil {
		t.Fatalf("create trashed drive file: %v", err)
	}
	if _, err := h.svc.Trash(ctx, h.workspaceID, []string{trashedNote.ID, trashedDrive.ID}); err != nil {
		t.Fatalf("Trash: %v", err)
	}

	// 1. Unfiltered search sees all 6 live items (3 in Notes/, 3 in Drive).
	unfiltered, err := h.svc.Search(ctx, h.workspaceID, SearchOptions{Query: "zephyr", Limit: 10})
	if err != nil {
		t.Fatalf("unfiltered Search: %v", err)
	}
	if unfiltered.TotalCount != 6 || len(unfiltered.Items) != 6 {
		t.Fatalf("unfiltered TotalCount=%d len=%d, want 6", unfiltered.TotalCount, len(unfiltered.Items))
	}

	// 2. ExcludeNoteFolders=true keeps TotalCount=3, preserves exact ranking, and paginates with Limit=1.
	for _, sortBy := range []string{"relevance", "name"} {
		var collected []SearchHit
		cursor := ""
		var firstCursor string
		for {
			res, err := h.svc.Search(ctx, h.workspaceID, SearchOptions{
				Query:              "zephyr",
				Sort:               sortBy,
				ExcludeNoteFolders: true,
				Cursor:             cursor,
				Limit:              1,
			})
			if err != nil {
				t.Fatalf("Search(sort=%s, ExcludeNoteFolders=true): %v", sortBy, err)
			}
			if res.TotalCount != 3 {
				t.Fatalf("sort=%s TotalCount = %d, want 3", sortBy, res.TotalCount)
			}
			if len(res.Items) != 1 {
				t.Fatalf("sort=%s page len = %d, want 1", sortBy, len(res.Items))
			}
			if IsNoteFolderPath(res.Items[0].Path) {
				t.Fatalf("sort=%s leaked Notes path: %s", sortBy, res.Items[0].Path)
			}
			collected = append(collected, res.Items...)
			if !res.HasMore {
				break
			}
			if res.NextCursor == nil || *res.NextCursor == "" {
				t.Fatalf("sort=%s expected NextCursor when HasMore=true", sortBy)
			}
			if firstCursor == "" {
				firstCursor = *res.NextCursor
			}
			cursor = *res.NextCursor
		}
		if len(collected) != 3 {
			t.Fatalf("sort=%s collected %d hits, want 3", sortBy, len(collected))
		}
		gotIDs := []string{collected[0].ID, collected[1].ID, collected[2].ID}
		if sortBy == "name" {
			wantByName := []string{drive3.ID, drive1.ID, drive2.ID} // beta.txt, zephyr-alpha.txt, zephyr-sibling.txt
			if !slices.Equal(gotIDs, wantByName) {
				t.Fatalf("sort=name IDs = %v, want %v", gotIDs, wantByName)
			}
		} else {
			// Every Drive item must appear once and match single-page ranking order.
			fullPage, err := h.svc.Search(ctx, h.workspaceID, SearchOptions{
				Query:              "zephyr",
				Sort:               sortBy,
				ExcludeNoteFolders: true,
				Limit:              10,
			})
			if err != nil {
				t.Fatalf("single-page Search(sort=%s): %v", sortBy, err)
			}
			wantIDs := []string{fullPage.Items[0].ID, fullPage.Items[1].ID, fullPage.Items[2].ID}
			if !slices.Equal(gotIDs, wantIDs) {
				t.Fatalf("paginated relevance order %v != single-page %v", gotIDs, wantIDs)
			}
		}

		// Cross-mode cursor must be rejected.
		if _, err := h.svc.Search(ctx, h.workspaceID, SearchOptions{
			Query:              "zephyr",
			Sort:               sortBy,
			ExcludeNoteFolders: false,
			Cursor:             firstCursor,
			Limit:              1,
		}); !errors.Is(err, pagination.ErrInvalidCursor) {
			t.Fatalf("cross-mode Search(sort=%s) error = %v, want ErrInvalidCursor", sortBy, err)
		}
	}

	// 3. Trash search with ExcludeNoteFolders excludes trashed Notes/ items.
	trashRes, err := h.svc.Search(ctx, h.workspaceID, SearchOptions{
		Query:              "zephyr",
		InTrash:            true,
		ExcludeNoteFolders: true,
		Limit:              10,
	})
	if err != nil {
		t.Fatalf("trash Search: %v", err)
	}
	if trashRes.TotalCount != 1 || len(trashRes.Items) != 1 || trashRes.Items[0].ID != trashedDrive.ID {
		t.Fatalf("trash Search(ExcludeNoteFolders=true) = (total=%d, items=%+v), want only %s", trashRes.TotalCount, trashRes.Items, trashedDrive.ID)
	}

	// 4. FolderID scoping rejects Notes and Notes/Sub with ErrNotFound.
	for _, blockedFolderID := range []string{notesFolder.ID, notesSub.ID} {
		if _, err := h.svc.Search(ctx, h.workspaceID, SearchOptions{
			Query:              "zephyr",
			FolderID:           blockedFolderID,
			ExcludeNoteFolders: true,
		}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("Search(FolderID=%s, ExcludeNoteFolders=true) err = %v, want ErrNotFound", blockedFolderID, err)
		}
	}

	// 5. Hybrid semantic search excludes non-.md files inside Notes/ before RRF fusion and TotalCount.
	embSvc, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:     h.store,
		Clock:  h.clock,
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		Config: config.AIEmbeddingsSettings{
			URL:   "http://127.0.0.1:1",
			Model: "unit-vec",
		},
	})
	if err != nil {
		t.Fatalf("embeddings.NewService: %v", err)
	}
	t.Cleanup(func() { _ = embSvc.Close(context.Background()) })
	if err := embSvc.SyncRuntimeState(ctx); err != nil {
		t.Fatalf("embSvc.SyncRuntimeState: %v", err)
	}
	idx, _, err := embSvc.Store().EnsureBuildingIndex(ctx, embeddings.IndexSpec{
		Model:           "unit-vec",
		Dimensions:      4,
		SimilarityFloor: embeddings.DefaultSimilarityFloor,
	})
	if err != nil {
		t.Fatalf("EnsureBuildingIndex: %v", err)
	}
	// Insert vectors for Notes/zephyr-raw.txt (non-Markdown inside Notes/) and Work/zephyr-alpha.txt.
	for _, pair := range []struct {
		itemID string
		text   string
	}{
		{noteNonMD.ID, "secret note folder attachment"},
		{drive1.ID, "work drive semantic document"},
	} {
		if err := embSvc.Store().UpsertItemChunks(ctx, idx.ID, h.workspaceID, embeddings.ItemKindDrive, pair.itemID, pair.itemID, []embeddings.ChunkInput{{
			ChunkIndex:  0,
			ChunkHash:   pair.itemID,
			ExcerptText: pair.text,
			Vector:      []float32{1, 0, 0, 0},
		}}); err != nil {
			t.Fatalf("UpsertItemChunks(%s): %v", pair.itemID, err)
		}
	}
	if _, err := embSvc.Store().PromoteIndex(ctx, idx.ID); err != nil {
		t.Fatalf("PromoteIndex: %v", err)
	}
	if !embSvc.Enabled() {
		t.Fatal("expected embeddings service to be enabled")
	}
	if _, ok, err := embSvc.ActiveIndex(ctx); err != nil || !ok {
		t.Fatalf("ActiveIndex = (%v, %v), want active", ok, err)
	}
	h.svc.SetEmbeddings(embSvc)

	queryVec := []float32{1, 0, 0, 0}
	unfilteredHybrid, err := h.svc.Search(ctx, h.workspaceID, SearchOptions{
		Query:              "unmatchedsemanticquery",
		ExcludeNoteFolders: false,
		QueryVector:        queryVec,
		QueryVectorIndexID: idx.ID,
		QueryVectorModel:   "unit-vec",
		Limit:              10,
	})
	if err != nil {
		t.Fatalf("unfiltered hybrid Search: %v", err)
	}
	if unfilteredHybrid.TotalCount != 2 || len(unfilteredHybrid.Items) != 2 {
		t.Fatalf("unfiltered hybrid Search = (total=%d, len=%d), want 2", unfilteredHybrid.TotalCount, len(unfilteredHybrid.Items))
	}

	hybridRes, err := h.svc.Search(ctx, h.workspaceID, SearchOptions{
		Query:              "unmatchedsemanticquery",
		ExcludeNoteFolders: true,
		QueryVector:        queryVec,
		QueryVectorIndexID: idx.ID,
		QueryVectorModel:   "unit-vec",
		Limit:              10,
	})
	if err != nil {
		t.Fatalf("hybrid Search: %v", err)
	}
	if hybridRes.TotalCount != 1 || len(hybridRes.Items) != 1 || hybridRes.Items[0].ID != drive1.ID {
		t.Fatalf("hybrid Search(ExcludeNoteFolders=true) = (total=%d, items=%+v), want only %s", hybridRes.TotalCount, hybridRes.Items, drive1.ID)
	}
}

func TestActiveShareLinkWriteWallLocal(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	wallCtx := WithShareLinkWriteWall(ctx)
	h := newDispatchHarness(t, false, nil)
	userID := workspaceOwnerUserID(t, h.store, h.workspaceID)

	notesFolder := mustItemByPath(t, h.store, h.workspaceID, "Notes")

	// Set up shared and unshared trees.
	sharedFolder, err := createFolderHelper(t, ctx, h.svc, h.workspaceID, "", "Shared", false)
	if err != nil {
		t.Fatalf("create Shared: %v", err)
	}
	sharedChildFolder, err := createFolderHelper(t, ctx, h.svc, h.workspaceID, sharedFolder.ID, "Nested", false)
	if err != nil {
		t.Fatalf("create Shared/Nested: %v", err)
	}
	sharedDescendantFile, err := h.svc.CreateFile(ctx, h.workspaceID, sharedChildFolder.ID, "deep.txt", strings.NewReader("v1"))
	if err != nil {
		t.Fatalf("create Shared/Nested/deep.txt: %v", err)
	}
	siblingPrefixFolder, err := createFolderHelper(t, ctx, h.svc, h.workspaceID, "", "Shared2", false)
	if err != nil {
		t.Fatalf("create Shared2: %v", err)
	}
	unsharedFolder, err := createFolderHelper(t, ctx, h.svc, h.workspaceID, "", "Private", false)
	if err != nil {
		t.Fatalf("create Private: %v", err)
	}
	unsharedFile, err := h.svc.CreateFile(ctx, h.workspaceID, unsharedFolder.ID, "private.txt", strings.NewReader("private"))
	if err != nil {
		t.Fatalf("create Private/private.txt: %v", err)
	}
	directSharedFile, err := h.svc.CreateFile(ctx, h.workspaceID, "", "direct.txt", strings.NewReader("direct-v1"))
	if err != nil {
		t.Fatalf("create direct.txt: %v", err)
	}

	// Folder with an actively shared child inside it (unshared parent, shared child).
	parentOfSharedChild, err := createFolderHelper(t, ctx, h.svc, h.workspaceID, "", "Container", false)
	if err != nil {
		t.Fatalf("create Container: %v", err)
	}
	sharedChildInContainer, err := h.svc.CreateFile(ctx, h.workspaceID, parentOfSharedChild.ID, "pub.txt", strings.NewReader("pub"))
	if err != nil {
		t.Fatalf("create Container/pub.txt: %v", err)
	}

	// Notes tree: directly shared note, shared notes subfolder, and linking note test.
	sharedNotesSub, err := createFolderHelper(t, ctx, h.svc, h.workspaceID, notesFolder.ID, "SharedNotes", false)
	if err != nil {
		t.Fatalf("create Notes/SharedNotes: %v", err)
	}
	sharedNoteDirect, err := h.svc.CreateNote(ctx, h.workspaceID, notesFolder.ID, "PublicNote.md", []byte("hello"), NoteCreateOptions{})
	if err != nil {
		t.Fatalf("create PublicNote.md: %v", err)
	}
	sharedNoteDesc, err := h.svc.CreateNote(ctx, h.workspaceID, sharedNotesSub.ID, "ChildNote.md", []byte("child"), NoteCreateOptions{})
	if err != nil {
		t.Fatalf("create ChildNote.md: %v", err)
	}
	unsharedTargetNote, err := h.svc.CreateNote(ctx, h.workspaceID, notesFolder.ID, "Target.md", []byte("target"), NoteCreateOptions{})
	if err != nil {
		t.Fatalf("create Target.md: %v", err)
	}
	sharedLinkingNote, err := h.svc.CreateNote(ctx, h.workspaceID, notesFolder.ID, "SharedLinker.md", []byte("See [[Target]]"), NoteCreateOptions{})
	if err != nil {
		t.Fatalf("create SharedLinker.md: %v", err)
	}
	unsharedLinkingNote, err := h.svc.CreateNote(ctx, h.workspaceID, notesFolder.ID, "UnsharedLinker.md", []byte("See [[Target]]"), NoteCreateOptions{})
	if err != nil {
		t.Fatalf("create UnsharedLinker.md: %v", err)
	}

	// Revoked and expired Share Link targets.
	revokedFile, err := h.svc.CreateFile(ctx, h.workspaceID, "", "revoked.txt", strings.NewReader("revoked"))
	if err != nil {
		t.Fatalf("create revoked.txt: %v", err)
	}
	expiredFile, err := h.svc.CreateFile(ctx, h.workspaceID, "", "expired.txt", strings.NewReader("expired"))
	if err != nil {
		t.Fatalf("create expired.txt: %v", err)
	}

	futureExp := h.clock.Now().Add(24 * time.Hour)
	pastExp := h.clock.Now().Add(-1 * time.Second)
	revokedAt := h.clock.Now().Add(-5 * time.Minute)
	insertTestShareLink(t, h.store, h.clock, h.workspaceID, userID, sharedFolder.ID, &futureExp, nil)
	insertTestShareLink(t, h.store, h.clock, h.workspaceID, userID, directSharedFile.ID, nil, nil)
	insertTestShareLink(t, h.store, h.clock, h.workspaceID, userID, sharedChildInContainer.ID, nil, nil)
	insertTestShareLink(t, h.store, h.clock, h.workspaceID, userID, sharedNotesSub.ID, nil, nil)
	insertTestShareLink(t, h.store, h.clock, h.workspaceID, userID, sharedNoteDirect.ID, nil, nil)
	insertTestShareLink(t, h.store, h.clock, h.workspaceID, userID, sharedLinkingNote.ID, nil, nil)
	insertTestShareLink(t, h.store, h.clock, h.workspaceID, userID, revokedFile.ID, nil, &revokedAt)
	insertTestShareLink(t, h.store, h.clock, h.workspaceID, userID, expiredFile.ID, &pastExp, nil)

	assertBlocked := func(name string, err error) {
		t.Helper()
		if !errors.Is(err, ErrActiveShareLinkBlocked) {
			t.Fatalf("%s: err = %v, want ErrActiveShareLinkBlocked", name, err)
		}
	}

	// --- Blocked under WithShareLinkWriteWall ---
	_, err = createFolderHelper(t, wallCtx, h.svc, h.workspaceID, sharedFolder.ID, "NewSub", false)
	assertBlocked("CreateFolder inside shared folder", err)
	_, err = createFolderHelper(t, wallCtx, h.svc, h.workspaceID, sharedChildFolder.ID, "DeepSub", false)
	assertBlocked("CreateFolder inside descendant of shared folder", err)
	_, err = createFolderHelper(t, wallCtx, h.svc, h.workspaceID, "", "Shared", true)
	assertBlocked("CreateFolder reuseExisting on shared folder", err)

	_, err = h.svc.CreateFile(wallCtx, h.workspaceID, sharedFolder.ID, "new.txt", strings.NewReader("nope"))
	assertBlocked("CreateFile inside shared folder", err)
	_, err = h.svc.CreateFile(wallCtx, h.workspaceID, sharedChildFolder.ID, "new2.txt", strings.NewReader("nope"))
	assertBlocked("CreateFile inside nested descendant of shared folder", err)

	liveDirect, err := h.svc.InspectLiveFile(ctx, h.workspaceID, directSharedFile.ID)
	if err != nil {
		t.Fatalf("InspectLiveFile(direct): %v", err)
	}
	_, err = h.svc.CommitFile(wallCtx, h.workspaceID, "", "direct.txt", strings.NewReader("overwrite"), FileCommitOptions{IfMatch: liveDirect.ETag})
	assertBlocked("CommitFile overwrite directly shared file", err)

	liveDeep, err := h.svc.InspectLiveFile(ctx, h.workspaceID, sharedDescendantFile.ID)
	if err != nil {
		t.Fatalf("InspectLiveFile(deep): %v", err)
	}
	_, err = h.svc.CommitFile(wallCtx, h.workspaceID, sharedChildFolder.ID, "deep.txt", strings.NewReader("overwrite"), FileCommitOptions{IfMatch: liveDeep.ETag})
	assertBlocked("CommitFile overwrite descendant of shared folder", err)

	_, _, err = h.svc.CreateTUSUpload(wallCtx, CreateTUSUploadInput{
		WorkspaceID: h.workspaceID, ParentID: sharedChildFolder.ID, Name: "tus.txt", TotalBytes: 4,
	})
	assertBlocked("CreateTUSUpload inside descendant of shared folder", err)

	// Notes create, write/append, wikilink create, rename.
	_, err = h.svc.CreateNote(wallCtx, h.workspaceID, sharedNotesSub.ID, "New.md", []byte("nope"), NoteCreateOptions{})
	assertBlocked("CreateNote inside shared notes folder", err)
	_, err = h.svc.SaveNoteContent(wallCtx, h.workspaceID, sharedNoteDirect.ID, sharedNoteDirect.ETag, []byte("hello\nappended"), nil)
	assertBlocked("SaveNoteContent/append on directly shared note", err)
	_, err = h.svc.SaveNoteContent(wallCtx, h.workspaceID, sharedNoteDesc.ID, sharedNoteDesc.ETag, []byte("child\nappended"), nil)
	assertBlocked("SaveNoteContent/append on descendant of shared notes folder", err)
	_, err = h.svc.RenameNote(wallCtx, h.workspaceID, sharedNoteDirect.ID, "Renamed.md", sharedNoteDirect.ETag, nil)
	assertBlocked("RenameNote on directly shared note", err)
	_, err = h.svc.RenameNote(wallCtx, h.workspaceID, sharedNoteDesc.ID, "RenamedChild.md", sharedNoteDesc.ETag, nil)
	assertBlocked("RenameNote on descendant of shared notes folder", err)
	_, err = h.svc.CreateWikilinkNote(wallCtx, h.workspaceID, sharedNoteDesc.ID, "NewWiki", func(context.Context, *sqlcgen.Queries) error { return nil })
	assertBlocked("CreateWikilinkNote inside shared notes folder", err)

	// Tag edits (single + atomic bulk).
	_, err = h.svc.SetItemTags(wallCtx, h.workspaceID, directSharedFile.ID, []string{"blocked"}, false, nil)
	assertBlocked("SetItemTags on directly shared item", err)
	_, err = h.svc.SetItemTags(wallCtx, h.workspaceID, sharedDescendantFile.ID, []string{"blocked"}, false, nil)
	assertBlocked("SetItemTags on descendant of shared folder", err)
	_, err = h.svc.BulkUpdateItemTags(wallCtx, h.workspaceID, BulkTagInput{
		ItemIDs: []string{unsharedFile.ID, sharedDescendantFile.ID},
		Add:     []string{"bulk-blocked"},
	}, nil)
	assertBlocked("BulkUpdateItemTags mixed with shared descendant", err)
	gotUnshared, err := h.svc.Get(ctx, h.workspaceID, unsharedFile.ID)
	if err != nil {
		t.Fatalf("Get(unsharedFile): %v", err)
	}
	if len(gotUnshared.Tags) != 0 {
		t.Fatalf("BulkUpdateItemTags partially mutated unshared item: tags=%v", gotUnshared.Tags)
	}

	// Rename & Transfer (move/copy).
	_, err = h.svc.Rename(wallCtx, h.workspaceID, directSharedFile.ID, "direct-renamed.txt")
	assertBlocked("Rename directly shared file", err)
	_, err = h.svc.Rename(wallCtx, h.workspaceID, sharedDescendantFile.ID, "deep-renamed.txt")
	assertBlocked("Rename descendant of shared folder", err)
	_, err = h.svc.Rename(wallCtx, h.workspaceID, parentOfSharedChild.ID, "ContainerRenamed")
	assertBlocked("Rename unshared parent containing shared child", err)
	_, err = h.svc.Transfer(wallCtx, h.workspaceID, sharedFolder.ID, []string{unsharedFile.ID}, false)
	assertBlocked("Move unshared file INTO shared folder", err)
	_, err = h.svc.Transfer(wallCtx, h.workspaceID, sharedChildFolder.ID, []string{unsharedFile.ID}, false)
	assertBlocked("Move unshared file INTO descendant of shared folder", err)
	_, err = h.svc.Transfer(wallCtx, h.workspaceID, unsharedFolder.ID, []string{sharedDescendantFile.ID}, false)
	assertBlocked("Move descendant OUT of shared folder", err)
	_, err = h.svc.Transfer(wallCtx, h.workspaceID, unsharedFolder.ID, []string{parentOfSharedChild.ID}, false)
	assertBlocked("Move unshared parent containing shared child", err)
	_, err = h.svc.Transfer(wallCtx, h.workspaceID, sharedChildFolder.ID, []string{unsharedFile.ID}, true)
	assertBlocked("Copy unshared file INTO descendant of shared folder", err)

	// Incoming link rewrite on Rename of unshared Note must NOT write to SharedLinker.md,
	// while still updating UnsharedLinker.md.
	if _, err := h.svc.RenameNote(wallCtx, h.workspaceID, unsharedTargetNote.ID, "TargetRenamed.md", unsharedTargetNote.ETag, nil); err != nil {
		t.Fatalf("RenameNote(unshared target): %v", err)
	}
	sharedLinkerAfter, err := h.svc.GetNote(ctx, h.workspaceID, sharedLinkingNote.ID)
	if err != nil {
		t.Fatalf("GetNote(SharedLinker): %v", err)
	}
	if sharedLinkerAfter.Content != "See [[Target]]" {
		t.Fatalf("SharedLinker.md was mutated under write wall: got %q", sharedLinkerAfter.Content)
	}
	unsharedLinkerAfter, err := h.svc.GetNote(ctx, h.workspaceID, unsharedLinkingNote.ID)
	if err != nil {
		t.Fatalf("GetNote(UnsharedLinker): %v", err)
	}
	if unsharedLinkerAfter.Content != "See [[TargetRenamed]]" {
		t.Fatalf("UnsharedLinker.md was not updated: got %q", unsharedLinkerAfter.Content)
	}

	// --- Allowed cases ---
	// 1. Sibling prefix folder ("Shared2") is NOT covered by "Shared" link.
	if _, err := h.svc.CreateFile(wallCtx, h.workspaceID, siblingPrefixFolder.ID, "ok.txt", strings.NewReader("ok")); err != nil {
		t.Fatalf("CreateFile inside sibling Shared2 failed: %v", err)
	}
	// 2. Copy FROM shared item INTO unshared folder is read-only on source, so allowed.
	if _, err := h.svc.Transfer(wallCtx, h.workspaceID, unsharedFolder.ID, []string{directSharedFile.ID}, true); err != nil {
		t.Fatalf("Copy FROM shared item into unshared folder failed: %v", err)
	}
	// 3. Revoked and expired Share Links do NOT block writes.
	if _, err := h.svc.SetItemTags(wallCtx, h.workspaceID, revokedFile.ID, []string{"ok-revoked"}, false, nil); err != nil {
		t.Fatalf("SetItemTags on revoked share item failed: %v", err)
	}
	if _, err := h.svc.SetItemTags(wallCtx, h.workspaceID, expiredFile.ID, []string{"ok-expired"}, false, nil); err != nil {
		t.Fatalf("SetItemTags on expired share item failed: %v", err)
	}
	// 4. Without WithShareLinkWriteWall (normal non-MCP caller), shared items remain writable.
	if _, err := h.svc.SetItemTags(ctx, h.workspaceID, directSharedFile.ID, []string{"normal-user"}, false, nil); err != nil {
		t.Fatalf("SetItemTags without write wall failed: %v", err)
	}
	// 5. Trash of a shared item is allowed under the wall, and Restore back into a shared folder is blocked.
	fileToTrashAndRestore, err := h.svc.CreateFile(ctx, h.workspaceID, sharedFolder.ID, "trashme.txt", strings.NewReader("bye"))
	if err != nil {
		t.Fatalf("create Shared/trashme.txt: %v", err)
	}
	if _, err := h.svc.Trash(wallCtx, h.workspaceID, []string{fileToTrashAndRestore.ID}); err != nil {
		t.Fatalf("Trash under write wall failed: %v", err)
	}
	_, err = h.svc.Restore(wallCtx, h.workspaceID, fileToTrashAndRestore.ID)
	assertBlocked("Restore back into shared folder", err)
}

func TestActiveShareLinkWriteWallS3BackgroundWorkers(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	wallCtx := WithShareLinkWriteWall(ctx)

	// Subtest 1: Enqueue-time rejection for S3 Rename, Move, and Copy.
	t.Run("enqueue rejects shared items, descendants, and shared destinations", func(t *testing.T) {
		t.Parallel()
		h := newDispatchHarness(t, true, nil)
		userID := workspaceOwnerUserID(t, h.store, h.workspaceID)

		sharedFolder, err := createFolderHelper(t, ctx, h.svc, h.workspaceID, "", "SharedS3", false)
		if err != nil {
			t.Fatalf("create SharedS3: %v", err)
		}
		nestedFolder, err := createFolderHelper(t, ctx, h.svc, h.workspaceID, sharedFolder.ID, "Deep", false)
		if err != nil {
			t.Fatalf("create SharedS3/Deep: %v", err)
		}
		sharedFile, err := h.svc.CreateFile(ctx, h.workspaceID, nestedFolder.ID, "item.txt", strings.NewReader("hello"))
		if err != nil {
			t.Fatalf("create SharedS3/Deep/item.txt: %v", err)
		}
		privateFolder, err := createFolderHelper(t, ctx, h.svc, h.workspaceID, "", "PrivateS3", false)
		if err != nil {
			t.Fatalf("create PrivateS3: %v", err)
		}
		privateFile, err := h.svc.CreateFile(ctx, h.workspaceID, privateFolder.ID, "priv.txt", strings.NewReader("priv"))
		if err != nil {
			t.Fatalf("create PrivateS3/priv.txt: %v", err)
		}
		insertTestShareLink(t, h.store, h.clock, h.workspaceID, userID, sharedFolder.ID, nil, nil)

		if _, err := h.svc.Rename(wallCtx, h.workspaceID, sharedFile.ID, "renamed.txt"); !errors.Is(err, ErrActiveShareLinkBlocked) {
			t.Fatalf("S3 Rename descendant err = %v, want ErrActiveShareLinkBlocked", err)
		}
		if _, err := h.svc.Transfer(wallCtx, h.workspaceID, nestedFolder.ID, []string{privateFile.ID}, false); !errors.Is(err, ErrActiveShareLinkBlocked) {
			t.Fatalf("S3 Move into shared descendant err = %v, want ErrActiveShareLinkBlocked", err)
		}
		if _, err := h.svc.Transfer(wallCtx, h.workspaceID, nestedFolder.ID, []string{privateFile.ID}, true); !errors.Is(err, ErrActiveShareLinkBlocked) {
			t.Fatalf("S3 Copy into shared descendant err = %v, want ErrActiveShareLinkBlocked", err)
		}
		if _, err := h.svc.Transfer(wallCtx, h.workspaceID, privateFolder.ID, []string{sharedFile.ID}, false); !errors.Is(err, ErrActiveShareLinkBlocked) {
			t.Fatalf("S3 Move out of shared folder err = %v, want ErrActiveShareLinkBlocked", err)
		}
	})

	// Subtest 2: Worker rejects queued S3 job permanently when a Share Link is created
	// AFTER enqueue and BEFORE the background worker executes.
	t.Run("worker rejects queued job when share link appears before execution", func(t *testing.T) {
		t.Parallel()
		dataDir := t.TempDir()
		fc := clock.NewFake(time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC))
		logger := slog.New(slog.NewTextHandler(io.Discard, nil))
		store := openDispatchTestDB(t, dataDir, fc, logger)
		syncSvc := wsync.NewService(store, fc)
		stubS3 := newDispatchStubS3(t, "test-bucket", fc.Now)

		cfg, err := config.Resolve(config.Input{Env: map[string]string{
			"OUTPOST_DATA_DIR":                   dataDir,
			"OUTPOST_STORAGE_BACKEND":            StorageBackendS3,
			"OUTPOST_STORAGE_S3_ENDPOINT":        stubS3.server.URL,
			"OUTPOST_STORAGE_S3_REGION":          "us-east-1",
			"OUTPOST_STORAGE_S3_BUCKET":          "test-bucket",
			"OUTPOST_STORAGE_S3_PREFIX":          "outpost",
			"OUTPOST_STORAGE_S3_PATH_STYLE":      "true",
			"OUTPOST_STORAGE_S3_ACCESS_KEY_ID":   "AKIAUNITTEST1234",
			"OUTPOST_STORAGE_S3_SECRET_ACCESS_KEY": "unit-test-secret-key-5678",
		}})
		if err != nil {
			t.Fatalf("config.Resolve: %v", err)
		}
		svc, err := OpenWithOptions(ctx, Options{
			Config: cfg, Store: store, Clock: fc, Sync: syncSvc, Logger: logger, S3HTTPClient: stubS3.server.Client(),
		})
		if err != nil {
			t.Fatalf("OpenWithOptions: %v", err)
		}
		t.Cleanup(func() { _ = svc.Close() })

		// Run the initial S3 seed job cleanly, then stop the manager so the next
		// queued mutation stays parked until we inject the active Share Link.
		seedDone := make(chan jobs.Job, 4)
		seedMgr, err := jobs.NewManager(jobs.Options{
			Store: store, Clock: fc, Logger: logger, LeaseDuration: 30 * time.Second, BaseBackoff: 5 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("seed jobs.NewManager: %v", err)
		}
		if err := svc.RegisterS3Jobs(seedMgr); err != nil {
			t.Fatalf("seed RegisterS3Jobs: %v", err)
		}
		seedMgr.SetOnJobUpdated(func(job jobs.Job) {
			if job.Kind == s3SeedJobKind && (job.Status == jobs.StatusSucceeded || job.Status == jobs.StatusFailed) {
				select {
				case seedDone <- job:
				default:
				}
			}
		})
		if err := seedMgr.Start(context.Background()); err != nil {
			t.Fatalf("seedMgr.Start: %v", err)
		}

		userID := id.MustNew(id.PrefixUser)
		workspaceID := "ws_" + strings.TrimPrefix(userID, "usr_")
		now := fc.Now().UTC().Format(time.RFC3339Nano)
		if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			slug, err := svc.AllocateSlug(ctx, q, "bob")
			if err != nil {
				return err
			}
			if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
				ID: userID, Email: "bob@example.test", Username: "bob", DisplayName: "Bob",
				PasswordHash: sql.NullString{String: "x", Valid: true}, Status: "active", StorageSlug: slug, CreatedAt: now, UpdatedAt: now,
			}); err != nil {
				return err
			}
			if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
				ID: workspaceID, UserID: userID, CreatedAt: now,
			}); err != nil {
				return err
			}
			return svc.ProvisionNewTx(ctx, q, workspaceID, slug)
		}); err != nil {
			t.Fatalf("provision: %v", err)
		}

		select {
		case j := <-seedDone:
			if j.Status != jobs.StatusSucceeded {
				t.Fatalf("seed job failed: %+v", j)
			}
		case <-ctx.Done():
			t.Fatalf("timed out waiting for seed job: %v", ctx.Err())
		}
		seedShutdownCtx, seedCancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = seedMgr.Shutdown(seedShutdownCtx)
		seedCancel()

		// Re-register with a paused manager so the queued S3 Move does not execute
		// until after we insert the active Share Link on Inbox.
		jobDone := make(chan jobs.Job, 8)
		mgr, err := jobs.NewManager(jobs.Options{
			Store: store, Clock: fc, Logger: logger, LeaseDuration: 30 * time.Second, BaseBackoff: 5 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("jobs.NewManager: %v", err)
		}
		if err := svc.RegisterS3Jobs(mgr); err != nil {
			t.Fatalf("RegisterS3Jobs: %v", err)
		}
		mgr.SetOnJobUpdated(func(job jobs.Job) {
			if job.Status == jobs.StatusSucceeded || job.Status == jobs.StatusFailed || job.Status == jobs.StatusCancelled {
				select {
				case jobDone <- job:
				default:
				}
			}
		})

		// Create folders/files while worker is paused.
		destFolder, err := createFolderHelper(t, ctx, svc, workspaceID, "", "Inbox", false)
		if err != nil {
			t.Fatalf("create Inbox: %v", err)
		}
		srcFile, err := svc.CreateFile(ctx, workspaceID, "", "draft.txt", strings.NewReader("secret draft"))
		if err != nil {
			t.Fatalf("create draft.txt: %v", err)
		}

		// Enqueue S3 Move under WithShareLinkWriteWall BEFORE any Share Link exists.
		outcome, err := svc.Transfer(wallCtx, workspaceID, destFolder.ID, []string{srcFile.ID}, false)
		if err != nil || !outcome.Queued() {
			t.Fatalf("Transfer enqueue = (%+v, %v), want queued job", outcome, err)
		}

		// Now create an active Share Link on destination folder Inbox BEFORE worker runs!
		insertTestShareLink(t, store, fc, workspaceID, userID, destFolder.ID, nil, nil)

		if err := mgr.Start(context.Background()); err != nil {
			t.Fatalf("mgr.Start: %v", err)
		}
		t.Cleanup(func() {
			shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = mgr.Shutdown(shutdownCtx)
		})

		var finished jobs.Job
		for finished.ID != outcome.JobID {
			select {
			case j := <-jobDone:
				finished = j
			case <-ctx.Done():
				t.Fatalf("timed out waiting for S3 job %s: %v", outcome.JobID, ctx.Err())
			}
		}
		if finished.Status != jobs.StatusFailed {
			t.Fatalf("job status = %s, want failed", finished.Status)
		}
		if finished.Attempts != 1 {
			t.Fatalf("job attempts = %d, want 1 (permanent failure, no retries)", finished.Attempts)
		}
		if finished.LastError == nil || !strings.Contains(*finished.LastError, ErrActiveShareLinkBlocked.Error()) {
			t.Fatalf("job last_error = %v, want %q", finished.LastError, ErrActiveShareLinkBlocked.Error())
		}

		// Verify original file stays untouched in DB and destination has no object in S3.
		got, err := svc.Get(ctx, workspaceID, srcFile.ID)
		if err != nil || got.Path != "draft.txt" {
			t.Fatalf("source item after blocked S3 move = (%+v, %v), want draft.txt", got, err)
		}
		stubS3.mu.Lock()
		for k := range stubS3.objects {
			if strings.HasSuffix(k, "/Inbox/draft.txt") {
				stubS3.mu.Unlock()
				t.Fatalf("blocked S3 move leaked object into shared folder: %s", k)
			}
		}
		stubS3.mu.Unlock()
	})

	// Subtest 3: Commit-time race inside indexS3Plan — Share Link is created AFTER
	// copyS3Plan writes the destination object to S3 and BEFORE indexS3Plan commits!
	t.Run("worker indexS3Plan rejects commit-time race and rolls back copied S3 object", func(t *testing.T) {
		t.Parallel()
		dataDir := t.TempDir()
		fc := clock.NewFake(time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC))
		logger := slog.New(slog.NewTextHandler(io.Discard, nil))
		store := openDispatchTestDB(t, dataDir, fc, logger)
		syncSvc := wsync.NewService(store, fc)

		inner := &dispatchStubS3{bucket: "test-bucket", objects: make(map[string]dispatchStubS3Object), now: fc.Now}
		var (
			hookMu      sync.Mutex
			onPutTarget func(key string)
		)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			inner.serveHTTP(w, r)
			if r.Method == http.MethodPut {
				hookMu.Lock()
				fn := onPutTarget
				hookMu.Unlock()
				if fn != nil {
					fn(r.URL.Path)
				}
			}
		}))
		t.Cleanup(srv.Close)

		cfg, err := config.Resolve(config.Input{Env: map[string]string{
			"OUTPOST_DATA_DIR":                   dataDir,
			"OUTPOST_STORAGE_BACKEND":            StorageBackendS3,
			"OUTPOST_STORAGE_S3_ENDPOINT":        srv.URL,
			"OUTPOST_STORAGE_S3_REGION":          "us-east-1",
			"OUTPOST_STORAGE_S3_BUCKET":          "test-bucket",
			"OUTPOST_STORAGE_S3_PREFIX":          "outpost",
			"OUTPOST_STORAGE_S3_PATH_STYLE":      "true",
			"OUTPOST_STORAGE_S3_ACCESS_KEY_ID":   "AKIAUNITTEST1234",
			"OUTPOST_STORAGE_S3_SECRET_ACCESS_KEY": "unit-test-secret-key-5678",
		}})
		if err != nil {
			t.Fatalf("config.Resolve: %v", err)
		}
		svc, err := OpenWithOptions(ctx, Options{
			Config: cfg, Store: store, Clock: fc, Sync: syncSvc, Logger: logger, S3HTTPClient: srv.Client(),
		})
		if err != nil {
			t.Fatalf("OpenWithOptions: %v", err)
		}
		t.Cleanup(func() { _ = svc.Close() })

		jobDone := make(chan jobs.Job, 8)
		mgr, err := jobs.NewManager(jobs.Options{
			Store: store, Clock: fc, Logger: logger, LeaseDuration: 30 * time.Second, BaseBackoff: 5 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("jobs.NewManager: %v", err)
		}
		if err := svc.RegisterS3Jobs(mgr); err != nil {
			t.Fatalf("RegisterS3Jobs: %v", err)
		}
		mgr.SetOnJobUpdated(func(job jobs.Job) {
			if job.Status == jobs.StatusSucceeded || job.Status == jobs.StatusFailed || job.Status == jobs.StatusCancelled {
				select {
				case jobDone <- job:
				default:
				}
			}
		})
		if err := mgr.Start(context.Background()); err != nil {
			t.Fatalf("mgr.Start: %v", err)
		}
		t.Cleanup(func() {
			shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = mgr.Shutdown(shutdownCtx)
		})

		userID := id.MustNew(id.PrefixUser)
		workspaceID := "ws_" + strings.TrimPrefix(userID, "usr_")
		now := fc.Now().UTC().Format(time.RFC3339Nano)
		if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			slug, err := svc.AllocateSlug(ctx, q, "carol")
			if err != nil {
				return err
			}
			if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
				ID: userID, Email: "carol@example.test", Username: "carol", DisplayName: "Carol",
				PasswordHash: sql.NullString{String: "x", Valid: true}, Status: "active", StorageSlug: slug, CreatedAt: now, UpdatedAt: now,
			}); err != nil {
				return err
			}
			if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
				ID: workspaceID, UserID: userID, CreatedAt: now,
			}); err != nil {
				return err
			}
			return svc.ProvisionNewTx(ctx, q, workspaceID, slug)
		}); err != nil {
			t.Fatalf("provision: %v", err)
		}

		// Wait for initial seed job to finish.
		for {
			select {
			case j := <-jobDone:
				if j.Kind == s3SeedJobKind {
					goto seeded
				}
			case <-ctx.Done():
				t.Fatalf("timed out waiting for seed job: %v", ctx.Err())
			}
		}
	seeded:
		destFolder, err := createFolderHelper(t, ctx, svc, workspaceID, "", "RaceInbox", false)
		if err != nil {
			t.Fatalf("create RaceInbox: %v", err)
		}
		srcFile, err := svc.CreateFile(ctx, workspaceID, "", "race.txt", strings.NewReader("race payload"))
		if err != nil {
			t.Fatalf("create race.txt: %v", err)
		}

		// Inject an active Share Link on RaceInbox the instant the worker PUTs RaceInbox/race.txt,
		// simulating a User sharing RaceInbox mid-flight right before indexS3Plan commits!
		var (
			once    sync.Once
			hookErr error
		)
		hookMu.Lock()
		onPutTarget = func(reqPath string) {
			if strings.HasSuffix(reqPath, "/RaceInbox/race.txt") {
				once.Do(func() {
					_, err := insertTestShareLinkErr(ctx, store, fc, workspaceID, userID, destFolder.ID, nil, nil)
					hookMu.Lock()
					hookErr = err
					hookMu.Unlock()
				})
			}
		}
		hookMu.Unlock()

		outcome, err := svc.Transfer(wallCtx, workspaceID, destFolder.ID, []string{srcFile.ID}, false)
		if err != nil || !outcome.Queued() {
			t.Fatalf("Transfer enqueue = (%+v, %v), want queued job", outcome, err)
		}

		var finished jobs.Job
		for finished.ID != outcome.JobID {
			select {
			case j := <-jobDone:
				finished = j
			case <-ctx.Done():
				t.Fatalf("timed out waiting for race S3 job %s: %v", outcome.JobID, ctx.Err())
			}
		}
		hookMu.Lock()
		gotHookErr := hookErr
		hookMu.Unlock()
		if gotHookErr != nil {
			t.Fatalf("PUT hook insertTestShareLinkErr: %v", gotHookErr)
		}
		if finished.Status != jobs.StatusFailed {
			t.Fatalf("race job status = %s, want failed", finished.Status)
		}
		if finished.Attempts != 1 {
			t.Fatalf("race job attempts = %d, want 1", finished.Attempts)
		}
		if finished.LastError == nil || !strings.Contains(*finished.LastError, ErrActiveShareLinkBlocked.Error()) {
			t.Fatalf("race job last_error = %v, want %q", finished.LastError, ErrActiveShareLinkBlocked.Error())
		}

		// Original item must remain at race.txt, and the copied S3 object must have been rolled back.
		got, err := svc.Get(ctx, workspaceID, srcFile.ID)
		if err != nil || got.Path != "race.txt" {
			t.Fatalf("source item after commit-time race = (%+v, %v), want race.txt", got, err)
		}
		inner.mu.Lock()
		var hasSource, hasDest bool
		for k := range inner.objects {
			if strings.HasSuffix(k, "/race.txt") && !strings.Contains(k, "/RaceInbox/") {
				hasSource = true
			}
			if strings.HasSuffix(k, "/RaceInbox/race.txt") {
				hasDest = true
			}
		}
		inner.mu.Unlock()
		if !hasSource {
			t.Fatal("original S3 object was deleted despite blocked commit")
		}
		if hasDest {
			t.Fatal("uncommitted copied S3 object was not rolled back from shared destination")
		}
	})

	// Subtest 4: Retried S3 job that already published plan 0 finishes cleaning up
	// plan 0's source before blocking unpublished plan 1 when a Share Link appears.
	t.Run("retried worker finishes published plan cleanup before blocking next unpublished plan", func(t *testing.T) {
		t.Parallel()
		h := newDispatchHarness(t, true, nil)
		userID := workspaceOwnerUserID(t, h.store, h.workspaceID)

		destFolder, err := createFolderHelper(t, ctx, h.svc, h.workspaceID, "", "BatchDest", false)
		if err != nil {
			t.Fatalf("create BatchDest: %v", err)
		}
		fileA, err := h.svc.CreateFile(ctx, h.workspaceID, "", "a.txt", strings.NewReader("alpha"))
		if err != nil {
			t.Fatalf("create a.txt: %v", err)
		}
		fileB, err := h.svc.CreateFile(ctx, h.workspaceID, "", "b.txt", strings.NewReader("bravo"))
		if err != nil {
			t.Fatalf("create b.txt: %v", err)
		}

		// Simulate a job that published plan 0 (a.txt -> BatchDest/a.txt) and
		// crashed before deleting the original a.txt or starting plan 1 (b.txt).
		target, remote, err := h.svc.resolveS3WorkspaceForRead(ctx, h.workspaceID)
		if err != nil || !remote {
			t.Fatalf("resolveS3WorkspaceForRead = (%v, %v)", remote, err)
		}
		h.s3.mu.Lock()
		srcAKey := target.objectKey("a.txt")
		dstAKey := target.objectKey("BatchDest/a.txt")
		srcBKey := target.objectKey("b.txt")
		srcAObj := h.s3.objects[srcAKey]
		srcBObj := h.s3.objects[srcBKey]
		h.s3.mu.Unlock()

		jobID := id.MustNew(id.PrefixJob)
		h.s3.mu.Lock()
		h.s3.objects[dstAKey] = dispatchStubS3Object{
			data:     append([]byte(nil), srcAObj.data...),
			etag:     srcAObj.etag,
			modTime:  srcAObj.modTime,
			mutation: jobID,
		}
		h.s3.mu.Unlock()

		// Now share BatchDest BEFORE the retry runs.
		insertTestShareLink(t, h.store, h.clock, h.workspaceID, userID, destFolder.ID, nil, nil)

		payload := s3MutationPayload{
			Binding:              target.bindingKey(),
			Action:               S3Move,
			Prepared:             true,
			Next:                 0,
			EnforceShareLinkWall: true,
			Plans: []s3MutationPlan{
				{
					ItemID:    fileA.ID,
					Source:    "a.txt",
					Target:    "BatchDest/a.txt",
					Name:      "a.txt",
					Published: true,
					Objects: []s3MutationObject{{
						Source:        "a.txt",
						Target:        "BatchDest/a.txt",
						ETag:          srcAObj.etag,
						PublishedETag: srcAObj.etag,
						Size:          int64(len(srcAObj.data)),
					}},
				},
				{
					ItemID:    fileB.ID,
					Source:    "b.txt",
					Target:    "BatchDest/b.txt",
					Name:      "b.txt",
					Published: false,
					Objects: []s3MutationObject{{
						Source: "b.txt",
						Target: "BatchDest/b.txt",
						ETag:   srcBObj.etag,
						Size:   int64(len(srcBObj.data)),
					}},
				},
			},
		}
		rawPayload, err := json.Marshal(payload)
		if err != nil {
			t.Fatalf("marshal payload: %v", err)
		}
		nowStr := db.FormatTime(h.clock.Now().UTC())
		if _, err := h.store.Writer().ExecContext(ctx, `
			INSERT INTO jobs (id, workspace_id, pool, kind, dedupe_key, payload_json, status, attempts, max_attempts, run_at, lease_owner, created_at, updated_at)
			VALUES (?, ?, 'io', ?, ?, ?, 'running', 1, 3, ?, 'unit-worker', ?, ?)`,
			jobID, h.workspaceID, s3MutationJobKind, s3MutationJobKind, string(rawPayload), nowStr, nowStr, nowStr,
		); err != nil {
			t.Fatalf("insert resumed job: %v", err)
		}

		rc := jobs.RunContext{
			Job: jobs.Job{
				ID:          jobID,
				WorkspaceID: h.workspaceID,
				Kind:        s3MutationJobKind,
				Payload:     rawPayload,
				Attempts:    1,
				MaxAttempts: 3,
				LeaseOwner:  "unit-worker",
			},
			UpdateProgress: func(context.Context, json.RawMessage) error { return nil },
		}
		runErr := h.svc.runS3Mutation(ctx, rc)
		if !errors.Is(runErr, ErrActiveShareLinkBlocked) {
			t.Fatalf("resumed runS3Mutation err = %v, want ErrActiveShareLinkBlocked", runErr)
		}

		// Plan 0 (already published) must have completed deleting its original source a.txt,
		// while plan 1 (unpublished b.txt) must NOT have been copied into shared BatchDest.
		h.s3.mu.Lock()
		_, hasSrcA := h.s3.objects[srcAKey]
		_, hasDstA := h.s3.objects[dstAKey]
		_, hasSrcB := h.s3.objects[srcBKey]
		_, hasDstB := h.s3.objects[target.objectKey("BatchDest/b.txt")]
		h.s3.mu.Unlock()
		if hasSrcA {
			t.Fatal("published plan 0 source a.txt was left behind on retry")
		}
		if !hasDstA {
			t.Fatal("published plan 0 destination BatchDest/a.txt disappeared")
		}
		if !hasSrcB || hasDstB {
			t.Fatalf("unpublished plan 1 state = (hasSrcB=%v, hasDstB=%v), want (true, false)", hasSrcB, hasDstB)
		}
	})
}

func TestActiveShareLinkWriteWallLocalCommitRaceRollback(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	wallCtx := WithShareLinkWriteWall(ctx)
	h := newDispatchHarness(t, false, nil)
	userID := workspaceOwnerUserID(t, h.store, h.workspaceID)

	slug, err := h.store.Queries().GetDriveStorageSlug(ctx, h.workspaceID)
	if err != nil {
		t.Fatalf("GetDriveStorageSlug: %v", err)
	}
	wsRoot := filepath.Join(h.svc.users.Name(), slug)

	// 1. Newly created local file inside a folder shared between apply and commitMutation's WriteTx
	// must be rejected with ErrActiveShareLinkBlocked and cleanly removed from disk.
	raceDir, err := createFolderHelper(t, ctx, h.svc, h.workspaceID, "", "RaceCreate", false)
	if err != nil {
		t.Fatalf("create RaceCreate: %v", err)
	}
	_, err = h.svc.mutate(wallCtx, h.workspaceID, func(m *storageMutation) error {
		staging, err := h.svc.openUploadStaging()
		if err != nil {
			return err
		}
		defer staging.Close()
		stage := h.svc.uploadStagePrefix() + "race-create.tmp"
		if err := stageBytes(staging, stage, strings.NewReader("must-rollback")); err != nil {
			return err
		}
		defer staging.Remove(stage)
		if _, err := m.commitStagedAt(wallCtx, staging, stage, stage, raceDir.Path, "leaked.txt", FileCommitOptions{}); err != nil {
			return err
		}
		// Share RaceCreate AFTER WriteStaged succeeded and BEFORE commitMutation runs WriteTx!
		insertTestShareLink(t, h.store, h.clock, h.workspaceID, userID, raceDir.ID, nil, nil)
		return nil
	})
	if !errors.Is(err, ErrActiveShareLinkBlocked) {
		t.Fatalf("commit-race create err = %v, want ErrActiveShareLinkBlocked", err)
	}
	if _, statErr := os.Stat(filepath.Join(wsRoot, "RaceCreate", "leaked.txt")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("rolled-back created file still exists on disk: statErr=%v", statErr)
	}

	// 2. Local move into a folder shared between moveItem and commitMutation's WriteTx
	// must be rejected with ErrActiveShareLinkBlocked and rolled back to its original path.
	raceMoveDir, err := createFolderHelper(t, ctx, h.svc, h.workspaceID, "", "RaceMove", false)
	if err != nil {
		t.Fatalf("create RaceMove: %v", err)
	}
	movableFile, err := h.svc.CreateFile(ctx, h.workspaceID, "", "stay.txt", strings.NewReader("stay-put"))
	if err != nil {
		t.Fatalf("create stay.txt: %v", err)
	}
	_, err = h.svc.mutate(wallCtx, h.workspaceID, func(m *storageMutation) error {
		row, err := findVisibleItem(wallCtx, m.queries, h.workspaceID, movableFile.ID)
		if err != nil {
			return err
		}
		src, err := m.openFolder(".")
		if err != nil {
			return err
		}
		defer src.Close()
		dst, err := m.openFolder(raceMoveDir.Path)
		if err != nil {
			return err
		}
		defer dst.Close()
		if err := m.moveItem(wallCtx, src, dst, raceMoveDir.Path, row, row.Name, false); err != nil {
			return err
		}
		// Share RaceMove AFTER moveItem moved the file on disk and BEFORE commitMutation runs WriteTx!
		insertTestShareLink(t, h.store, h.clock, h.workspaceID, userID, raceMoveDir.ID, nil, nil)
		return nil
	})
	if !errors.Is(err, ErrActiveShareLinkBlocked) {
		t.Fatalf("commit-race move err = %v, want ErrActiveShareLinkBlocked", err)
	}
	if _, statErr := os.Stat(filepath.Join(wsRoot, "stay.txt")); statErr != nil {
		t.Fatalf("rolled-back move source stay.txt missing from disk: %v", statErr)
	}
	if _, statErr := os.Stat(filepath.Join(wsRoot, "RaceMove", "stay.txt")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("rolled-back move destination still exists on disk: statErr=%v", statErr)
	}
}

func TestReadIndexedPDFText(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	h := newDispatchHarness(t, false, nil)

	notesFolder := mustItemByPath(t, h.store, h.workspaceID, "Notes")
	workFolder, err := createFolderHelper(t, ctx, h.svc, h.workspaceID, "", "Docs", false)
	if err != nil {
		t.Fatalf("create Docs: %v", err)
	}

	// Create PDF files with dummy non-PDF bytes on disk so any inline pdftotext
	// execution would fail; ReadIndexedPDFText must read strictly from drive_fts.
	readyPDF, err := h.svc.CreateFile(ctx, h.workspaceID, workFolder.ID, "ready.pdf", bytes.NewReader([]byte("not-a-real-pdf-bytes")))
	if err != nil {
		t.Fatalf("create ready.pdf: %v", err)
	}
	pendingPDF, err := h.svc.CreateFile(ctx, h.workspaceID, workFolder.ID, "pending.pdf", bytes.NewReader([]byte("pending-bytes")))
	if err != nil {
		t.Fatalf("create pending.pdf: %v", err)
	}
	legacyEmptyPDF, err := h.svc.CreateFile(ctx, h.workspaceID, workFolder.ID, "legacy.pdf", bytes.NewReader([]byte("legacy-bytes")))
	if err != nil {
		t.Fatalf("create legacy.pdf: %v", err)
	}
	nullBodyPDF, err := h.svc.CreateFile(ctx, h.workspaceID, workFolder.ID, "null.pdf", bytes.NewReader([]byte("null-bytes")))
	if err != nil {
		t.Fatalf("create null.pdf: %v", err)
	}
	scannedPDF, err := h.svc.CreateFile(ctx, h.workspaceID, workFolder.ID, "scanned.pdf", bytes.NewReader([]byte("scanned-bytes")))
	if err != nil {
		t.Fatalf("create scanned.pdf: %v", err)
	}
	unindexedPDF, err := h.svc.CreateFile(ctx, h.workspaceID, workFolder.ID, "unindexed.pdf", bytes.NewReader([]byte("unindexed-bytes")))
	if err != nil {
		t.Fatalf("create unindexed.pdf: %v", err)
	}
	zeroBytePDF, err := h.svc.CreateFile(ctx, h.workspaceID, workFolder.ID, "empty.pdf", bytes.NewReader(nil))
	if err != nil {
		t.Fatalf("create empty.pdf: %v", err)
	}
	notePDF, err := h.svc.CreateFile(ctx, h.workspaceID, notesFolder.ID, "in-notes.pdf", bytes.NewReader([]byte("note-pdf")))
	if err != nil {
		t.Fatalf("create Notes/in-notes.pdf: %v", err)
	}
	textFile, err := h.svc.CreateFile(ctx, h.workspaceID, workFolder.ID, "plain.txt", strings.NewReader("plain text"))
	if err != nil {
		t.Fatalf("create plain.txt: %v", err)
	}
	trashedPDF, err := h.svc.CreateFile(ctx, h.workspaceID, workFolder.ID, "trashed.pdf", bytes.NewReader([]byte("trashed")))
	if err != nil {
		t.Fatalf("create trashed.pdf: %v", err)
	}
	if _, err := h.svc.Trash(ctx, h.workspaceID, []string{trashedPDF.ID}); err != nil {
		t.Fatalf("Trash(trashed.pdf): %v", err)
	}

	// Remove the underlying local file for ready.pdf to prove ReadIndexedPDFText
	// never touches the Storage Backend or spawns pdftotext.
	slug, err := h.store.Queries().GetDriveStorageSlug(ctx, h.workspaceID)
	if err != nil {
		t.Fatalf("GetDriveStorageSlug: %v", err)
	}
	if err := os.Remove(filepath.Join(h.svc.users.Name(), slug, "Docs", "ready.pdf")); err != nil {
		t.Fatalf("remove ready.pdf on disk: %v", err)
	}

	// Configure drive_fts states directly.
	setDriveFTSBodyForTest(t, h.store, h.workspaceID, readyPDF.ID, sql.NullString{String: "Quarterly earnings summary 2026", Valid: true})
	setDriveFTSBodyForTest(t, h.store, h.workspaceID, pendingPDF.ID, sql.NullString{String: pendingDriveBody, Valid: true})
	setDriveFTSBodyForTest(t, h.store, h.workspaceID, legacyEmptyPDF.ID, sql.NullString{String: "", Valid: true})
	setDriveFTSBodyForTest(t, h.store, h.workspaceID, nullBodyPDF.ID, sql.NullString{Valid: false})
	setDriveFTSBodyForTest(t, h.store, h.workspaceID, scannedPDF.ID, sql.NullString{String: emptyDriveBody, Valid: true})
	setDriveFTSBodyForTest(t, h.store, h.workspaceID, notePDF.ID, sql.NullString{String: "Note folder PDF text", Valid: true})

	// Delete the drive_fts_entries row for unindexed.pdf and empty.pdf to test missing FTS rows.
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := h.svc.deleteDriveFTSTx(ctx, q, h.workspaceID, unindexedPDF.ID); err != nil {
			return err
		}
		return h.svc.deleteDriveFTSTx(ctx, q, h.workspaceID, zeroBytePDF.ID)
	}); err != nil {
		t.Fatalf("delete FTS rows: %v", err)
	}

	// 1. Indexed PDF -> PDFTextReady with exact text.
	readyRes, err := h.svc.ReadIndexedPDFText(ctx, h.workspaceID, readyPDF.ID, PDFTextOptions{ExcludeNoteFolders: true})
	if err != nil {
		t.Fatalf("ReadIndexedPDFText(ready): %v", err)
	}
	if readyRes.Status != PDFTextReady || readyRes.Text != "Quarterly earnings summary 2026" || readyRes.Message != "" {
		t.Fatalf("readyRes = %+v, want ready with indexed text", readyRes)
	}
	if readyRes.Item.ID != readyPDF.ID {
		t.Fatalf("readyRes.Item.ID = %q, want %q", readyRes.Item.ID, readyPDF.ID)
	}

	// 2. Pending states -> PDFTextPending with clear unavailable/pending message.
	for _, tc := range []struct {
		name string
		id   string
	}{
		{"pending_marker", pendingPDF.ID},
		{"legacy_empty", legacyEmptyPDF.ID},
		{"unindexed_eligible", unindexedPDF.ID},
	} {
		res, err := h.svc.ReadIndexedPDFText(ctx, h.workspaceID, tc.id, PDFTextOptions{ExcludeNoteFolders: true})
		if err != nil {
			t.Fatalf("ReadIndexedPDFText(%s): %v", tc.name, err)
		}
		if res.Status != PDFTextPending || res.Text != "" || !strings.Contains(res.Message, "text unavailable/pending") {
			t.Fatalf("%s res = %+v, want pending with text unavailable/pending message", tc.name, res)
		}
	}

	// 3. Unavailable states -> PDFTextUnavailable with clear unavailable/pending message.
	for _, tc := range []struct {
		name string
		id   string
	}{
		{"null_body", nullBodyPDF.ID},
		{"scanned_empty_marker", scannedPDF.ID},
		{"zero_byte_unindexed", zeroBytePDF.ID},
	} {
		res, err := h.svc.ReadIndexedPDFText(ctx, h.workspaceID, tc.id, PDFTextOptions{ExcludeNoteFolders: true})
		if err != nil {
			t.Fatalf("ReadIndexedPDFText(%s): %v", tc.name, err)
		}
		if res.Status != PDFTextUnavailable || res.Text != "" || !strings.Contains(res.Message, "text unavailable/pending") {
			t.Fatalf("%s res = %+v, want unavailable with text unavailable/pending message", tc.name, res)
		}
	}

	// 4. Non-PDF file -> ErrNotPDF.
	if _, err := h.svc.ReadIndexedPDFText(ctx, h.workspaceID, textFile.ID, PDFTextOptions{}); !errors.Is(err, ErrNotPDF) {
		t.Fatalf("ReadIndexedPDFText(plain.txt) err = %v, want ErrNotPDF", err)
	}

	// 5. Folder, trashed PDF, foreign workspace, and Notes/ PDF (when ExcludeNoteFolders=true) -> ErrNotFound.
	for _, tc := range []struct {
		name string
		ws   string
		id   string
		opts PDFTextOptions
	}{
		{"folder", h.workspaceID, workFolder.ID, PDFTextOptions{}},
		{"trashed", h.workspaceID, trashedPDF.ID, PDFTextOptions{}},
		{"missing", h.workspaceID, id.MustNew(id.PrefixItem), PDFTextOptions{}},
		{"foreign_workspace", "ws_other", readyPDF.ID, PDFTextOptions{}},
		{"notes_pdf_excluded", h.workspaceID, notePDF.ID, PDFTextOptions{ExcludeNoteFolders: true}},
	} {
		if _, err := h.svc.ReadIndexedPDFText(ctx, tc.ws, tc.id, tc.opts); !errors.Is(err, ErrNotFound) {
			t.Fatalf("ReadIndexedPDFText(%s) err = %v, want ErrNotFound", tc.name, err)
		}
	}

	// Notes/ PDF succeeds when ExcludeNoteFolders=false.
	notePDFRes, err := h.svc.ReadIndexedPDFText(ctx, h.workspaceID, notePDF.ID, PDFTextOptions{ExcludeNoteFolders: false})
	if err != nil || notePDFRes.Status != PDFTextReady || notePDFRes.Text != "Note folder PDF text" {
		t.Fatalf("ReadIndexedPDFText(Notes/in-notes.pdf, unfiltered) = (%+v, %v), want ready", notePDFRes, err)
	}

	// External-tool PDF (never indexed into drive_fts) reports PDFTextUnavailable, not PDFTextPending.
	gitDir := filepath.Join(h.svc.users.Name(), slug, ".git")
	if err := os.MkdirAll(gitDir, 0o700); err != nil {
		t.Fatalf("mkdir .git: %v", err)
	}
	if err := os.WriteFile(filepath.Join(gitDir, "internal.pdf"), []byte("git-pdf-bytes"), 0o600); err != nil {
		t.Fatalf("write .git/internal.pdf: %v", err)
	}
	if err := h.svc.ScanExisting(ctx); err != nil {
		t.Fatalf("ScanExisting(.git): %v", err)
	}
	extPDF := mustItemByPath(t, h.store, h.workspaceID, ".git/internal.pdf")
	extRes, err := h.svc.ReadIndexedPDFText(ctx, h.workspaceID, extPDF.ID, PDFTextOptions{ShowHidden: true})
	if err != nil || extRes.Status != PDFTextUnavailable || extRes.Text != "" || !strings.Contains(extRes.Message, "text unavailable/pending") {
		t.Fatalf("ReadIndexedPDFText(.git/internal.pdf) = (%+v, %v), want unavailable", extRes, err)
	}
}

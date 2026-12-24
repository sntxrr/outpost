package drive

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	// RecursiveDefaultLimit is the default page size for recursive flat Drive snapshots.
	RecursiveDefaultLimit = 500
	// RecursiveMaxLimit is the maximum page size for recursive flat Drive snapshots.
	RecursiveMaxLimit = 1000
)

type ListOptions struct {
	ParentID           string
	View               string
	Sort               string
	Order              string
	ShowHidden         bool
	FoldersOnly        bool
	Recursive          bool
	ExcludeNoteFolders bool
	Cursor             string
	Limit              int
}

var (
	ErrInvalidView             = errors.New("drive: invalid listing options")
	ErrInvalidRecursiveOptions = fmt.Errorf("drive: recursive listing does not support parent_id, non-folder views, folders_only, or custom sort/order: %w", ErrInvalidView)
	ErrInvalidRecursiveCursor  = fmt.Errorf("drive: invalid recursive cursor: %w", pagination.ErrInvalidCursor)
)

func (s *Service) List(ctx context.Context, workspaceID, parentID string, foldersOnly bool, rawCursor string, limit int) (Listing, error) {
	return s.ListView(ctx, workspaceID, ListOptions{ParentID: parentID, FoldersOnly: foldersOnly, Cursor: rawCursor, Limit: limit})
}

func (s *Service) ListView(ctx context.Context, workspaceID string, options ListOptions) (Listing, error) {
	var listing Listing
	if err := s.workspaceStatus(workspaceID); err != nil {
		return listing, err
	}
	s.TouchWorkspace(workspaceID)
	if options.Recursive {
		return s.listRecursive(ctx, workspaceID, options)
	}
	params, err := options.query(workspaceID)
	if err != nil {
		return listing, err
	}

	err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if options.ExcludeNoteFolders && options.ParentID != "" {
			parent, err := findBrowsableItem(ctx, q, workspaceID, options.ParentID, options.ShowHidden)
			if err != nil {
				return err
			}
			if parent.Kind != "folder" || IsNoteFolderPath(parent.RelPath) {
				return ErrNotFound
			}
		}
		listing.Breadcrumbs, err = breadcrumbs(ctx, q, workspaceID, options.ParentID, options.ShowHidden)
		if err != nil {
			return err
		}
		if options.ParentID != "" {
			listing.FolderLayout, err = q.GetDriveFolderLayout(ctx, sqlcgen.GetDriveFolderLayoutParams{
				WorkspaceID: workspaceID, ItemID: options.ParentID,
			})
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return err
			}
		}

		rows, err := queryDriveView(ctx, q, params, options.ExcludeNoteFolders)
		if err != nil {
			return err
		}
		scope := options.scope(params)
		page, err := pagination.BuildPage(rows, int(params.PageSize)-1, func(row drivePageRow) pagination.Cursor {
			return pagination.Cursor{Timestamp: scope + row.key, ID: row.item.ID}
		})
		if err != nil {
			return err
		}
		listing.Items = make([]Item, 0, len(page.Items))
		for _, row := range page.Items {
			listing.Items = append(listing.Items, row.item)
		}
		if err := s.attachDriveItemTagsTx(ctx, q, workspaceID, listing.Items); err != nil {
			return err
		}
		listing.NextCursor, listing.HasMore = page.NextCursor, page.HasMore
		listing.LatestSeq, err = wsync.LatestSeqTx(ctx, q, workspaceID)
		return err
	})
	return listing, err
}

type drivePageRow struct {
	item Item
	key  string
}

func useNameIndex(params sqlcgen.ListDriveViewItemsParams) bool {
	return params.ViewName == "folder" && params.SortBy == "name" && params.Descending == 0 && params.ShowHidden == 0
}

func queryDriveView(ctx context.Context, q *sqlcgen.Queries, params sqlcgen.ListDriveViewItemsParams, excludeNoteFolders bool) ([]drivePageRow, error) {
	if excludeNoteFolders {
		return queryDriveViewExcludingNoteFolders(ctx, q, params)
	}
	if useNameIndex(params) {
		// Preserve the indexed keyset scan for ordinary folder and tree listings.
		var afterKey string
		if params.AfterRank >= 0 {
			afterKey = strconv.FormatInt(params.AfterRank, 10) + params.AfterValue
		}
		rows, err := q.ListVisibleDriveViewChildren(ctx, sqlcgen.ListVisibleDriveViewChildrenParams{
			WorkspaceID: params.Workspace, ParentID: params.Parent, FoldersOnly: params.FoldersOnly,
			AfterSortKey: sql.NullString{String: afterKey, Valid: true},
			AfterItemID:  sql.NullString{String: params.AfterID, Valid: true}, PageSize: params.PageSize,
		})
		if err != nil {
			return nil, err
		}
		result := make([]drivePageRow, 0, len(rows))
		for _, row := range rows {
			item := itemView(row.DriveItem)
			item.Starred = row.Starred
			withFolderSummary(&item, row.ChildCount, row.HasSubfolders, row.ChildModifiedNs)
			result = append(result, drivePageRow{item: item, key: row.DriveItem.SortKey.String})
		}
		return result, nil
	}

	rows, err := q.ListDriveViewItems(ctx, params)
	if err != nil {
		return nil, err
	}
	result := make([]drivePageRow, 0, len(rows))
	for _, row := range rows {
		item := itemView(row.DriveItem)
		item.Starred = row.Starred
		withFolderSummary(&item, row.ChildCount, row.HasSubfolders != 0, row.ChildModifiedNs)
		result = append(result, drivePageRow{item: item, key: strconv.FormatInt(row.FolderRank, 10) + row.SortValue + "\x00" + row.SortName})
	}
	return result, nil
}

const listVisibleDriveViewChildrenExcludeNotesSQL = `
SELECT di.id, di.workspace_id, di.rel_path, di.parent_id, di.name, di.kind, di.size_bytes, di.modified_ns, di.classification, di.sort_key, di.local_version, di.self_write, di.content_sha256, di.last_modified_device_name, di.last_modified_source,
    EXISTS (SELECT 1 FROM drive_stars WHERE workspace_id = di.workspace_id AND item_id = di.id) AS starred,
    CAST(CASE di.kind WHEN 'folder' THEN (
        SELECT COUNT(*) FROM drive_items AS child
        WHERE child.workspace_id = di.workspace_id AND child.parent_id = di.id
        AND child.classification = 'visible' AND child.missing_since = 0
    ) ELSE 0 END AS INTEGER) AS child_count,
    EXISTS (
        SELECT 1 FROM drive_items AS child
        WHERE di.kind = 'folder'
        AND child.workspace_id = di.workspace_id AND child.parent_id = di.id
        AND child.sort_key < '1' AND child.classification = 'visible' AND child.missing_since = 0
    ) AS has_subfolders,
    CAST(CASE di.kind WHEN 'folder' THEN COALESCE((
        SELECT MAX(inner_item.modified_ns) FROM drive_items AS inner_item
        WHERE inner_item.workspace_id = di.workspace_id
        AND inner_item.rel_path > di.rel_path || '/' AND inner_item.rel_path < di.rel_path || '0'
        AND inner_item.kind = 'file' AND inner_item.classification = 'visible' AND inner_item.missing_since = 0
    ), 0) ELSE 0 END AS INTEGER) AS child_modified_ns
FROM drive_items AS di
WHERE di.workspace_id = ? AND di.parent_id = ? AND di.classification = 'visible' AND di.missing_since = 0
AND di.rel_path <> 'Notes' AND (di.rel_path < 'Notes/' OR di.rel_path >= 'Notes0')
AND (? = 0 OR di.sort_key < '1')
AND (di.sort_key, di.id) > (?, ?)
ORDER BY di.sort_key, di.id LIMIT ?`

const listDriveViewItemsExcludeNotesSQL = `
WITH candidates AS (
    SELECT id FROM drive_items AS di
    WHERE di.workspace_id = ?1 AND di.parent_id = ?2 AND CAST(?3 AS TEXT) = 'folder'
    AND di.rel_path <> 'Notes' AND (di.rel_path < 'Notes/' OR di.rel_path >= 'Notes0')
    UNION ALL
    SELECT id FROM drive_items AS di
    WHERE di.workspace_id = ?1 AND di.kind = 'file'
    AND di.classification IN ('visible', 'hidden') AND CAST(?3 AS TEXT) = 'recent'
    AND di.rel_path <> 'Notes' AND (di.rel_path < 'Notes/' OR di.rel_path >= 'Notes0')
    UNION ALL
    SELECT item_id FROM drive_stars
    WHERE drive_stars.workspace_id = ?1 AND CAST(?3 AS TEXT) = 'starred'
), child_summary AS (
    SELECT child.parent_id,
        COUNT(*) AS child_count,
        MAX(CASE child.kind WHEN 'folder' THEN 1 ELSE 0 END) AS has_subfolders
    FROM candidates JOIN drive_items AS child
        ON child.workspace_id = ?1 AND child.parent_id = candidates.id
    WHERE child.missing_since = 0 AND (child.classification = 'visible' OR
        (CAST(?4 AS INTEGER) = 1 AND child.classification IN ('hidden', 'external_tool')))
    GROUP BY child.parent_id
), newest_inside AS (
    SELECT folder.id AS folder_id, MAX(inner_item.modified_ns) AS newest_ns
    FROM candidates JOIN drive_items AS folder
        ON folder.id = candidates.id AND folder.workspace_id = ?1 AND folder.kind = 'folder'
    JOIN drive_items AS inner_item
        ON inner_item.workspace_id = ?1
        AND inner_item.rel_path > folder.rel_path || '/' AND inner_item.rel_path < folder.rel_path || '0'
    WHERE inner_item.kind = 'file' AND inner_item.missing_since = 0 AND (inner_item.classification = 'visible' OR
        (CAST(?4 AS INTEGER) = 1 AND inner_item.classification IN ('hidden', 'external_tool')))
    GROUP BY folder.id
), summarized AS (
    SELECT di.id, di.kind, di.name, di.sort_key, di.size_bytes, di.modified_ns,
        CAST(CASE di.kind WHEN 'folder' THEN COALESCE(cs.child_count, 0) ELSE 0 END AS INTEGER) AS child_count,
        CAST(CASE di.kind WHEN 'folder' THEN COALESCE(cs.has_subfolders, 0) ELSE 0 END AS INTEGER) AS has_subfolders,
        CAST(CASE di.kind WHEN 'folder' THEN COALESCE(ni.newest_ns, 0) ELSE 0 END AS INTEGER) AS child_modified_ns
    FROM drive_items AS di JOIN candidates ON candidates.id = di.id
    LEFT JOIN child_summary AS cs ON cs.parent_id = di.id
    LEFT JOIN newest_inside AS ni ON ni.folder_id = di.id
    WHERE di.missing_since = 0 AND (di.rel_path < '.trash/' OR di.rel_path >= '.trash0')
    AND di.rel_path <> 'Notes' AND (di.rel_path < 'Notes/' OR di.rel_path >= 'Notes0')
    AND (di.classification = 'visible' OR
        (CAST(?4 AS INTEGER) = 1 AND di.classification IN ('hidden', 'external_tool')))
    AND (CAST(?5 AS INTEGER) = 0 OR di.kind = 'folder')
), ranked AS (
    SELECT s.id, CAST(?6 AS INTEGER) AS sort_desc,
        CASE s.kind WHEN 'folder' THEN 0 ELSE 1 END AS folder_rank,
        CAST(substr(s.sort_key, 2) AS TEXT) AS sort_name,
        s.child_count, s.has_subfolders, s.child_modified_ns,
        CAST(CASE CAST(?7 AS TEXT)
            WHEN 'modified' THEN printf('%d%019d',
                (CASE s.kind WHEN 'folder' THEN s.child_modified_ns ELSE s.modified_ns END) >= 0,
                (CASE s.kind WHEN 'folder' THEN s.child_modified_ns ELSE s.modified_ns END) & 9223372036854775807)
            WHEN 'size' THEN printf('%019d', CASE s.kind WHEN 'folder' THEN s.child_count ELSE s.size_bytes END)
            WHEN 'type' THEN CASE
                WHEN s.kind = 'file' AND length(rtrim(s.name, replace(s.name, '.', ''))) > 1
                THEN lower(substr(s.name, length(rtrim(s.name, replace(s.name, '.', ''))) + 1))
                ELSE '' END
            ELSE substr(s.sort_key, 2)
        END AS TEXT) AS sort_value
    FROM summarized AS s
)
SELECT di.id, di.workspace_id, di.rel_path, di.parent_id, di.name, di.kind, di.size_bytes, di.modified_ns, di.classification, di.sort_key, di.local_version, di.self_write, di.content_sha256, di.last_modified_device_name, di.last_modified_source,
    ranked.folder_rank, ranked.sort_value, ranked.sort_name,
    EXISTS (SELECT 1 FROM drive_stars WHERE workspace_id = di.workspace_id AND item_id = di.id) AS starred,
    CAST(ranked.child_count AS INTEGER) AS child_count,
    CAST(ranked.has_subfolders AS INTEGER) AS has_subfolders,
    CAST(ranked.child_modified_ns AS INTEGER) AS child_modified_ns
FROM ranked JOIN drive_items AS di ON di.id = ranked.id
WHERE ranked.folder_rank > CAST(?8 AS INTEGER)
OR (ranked.folder_rank = CAST(?8 AS INTEGER) AND (
    (ranked.sort_desc = 0 AND ranked.sort_value > CAST(?9 AS TEXT))
    OR (ranked.sort_desc = 1 AND ranked.sort_value < CAST(?9 AS TEXT))
    OR (ranked.sort_value = CAST(?9 AS TEXT)
        AND (ranked.sort_name, ranked.id) > (CAST(?10 AS TEXT), CAST(?11 AS TEXT)))
))
ORDER BY ranked.folder_rank,
    CASE WHEN ranked.sort_desc = 0 THEN ranked.sort_value END,
    CASE WHEN ranked.sort_desc = 1 THEN ranked.sort_value END DESC,
    ranked.sort_name, ranked.id
LIMIT ?12`

func queryDriveViewExcludingNoteFolders(ctx context.Context, q *sqlcgen.Queries, params sqlcgen.ListDriveViewItemsParams) ([]drivePageRow, error) {
	if useNameIndex(params) {
		var afterKey string
		if params.AfterRank >= 0 {
			afterKey = strconv.FormatInt(params.AfterRank, 10) + params.AfterValue
		}
		sqlRows, err := q.DB().QueryContext(ctx, listVisibleDriveViewChildrenExcludeNotesSQL,
			params.Workspace, params.Parent, params.FoldersOnly,
			sql.NullString{String: afterKey, Valid: true},
			sql.NullString{String: params.AfterID, Valid: true},
			params.PageSize,
		)
		if err != nil {
			return nil, err
		}
		defer sqlRows.Close()
		var result []drivePageRow
		for sqlRows.Next() {
			var (
				row             sqlcgen.DriveItem
				starred         bool
				childCount      int64
				hasSubfolders   bool
				childModifiedNs int64
			)
			if err := sqlRows.Scan(
				&row.ID, &row.WorkspaceID, &row.RelPath, &row.ParentID, &row.Name, &row.Kind,
				&row.SizeBytes, &row.ModifiedNs, &row.Classification, &row.SortKey, &row.LocalVersion, &row.SelfWrite,
				&row.ContentSha256, &row.LastModifiedDeviceName, &row.LastModifiedSource,
				&starred, &childCount, &hasSubfolders, &childModifiedNs,
			); err != nil {
				return nil, err
			}
			item := itemView(row)
			item.Starred = starred
			withFolderSummary(&item, childCount, hasSubfolders, childModifiedNs)
			result = append(result, drivePageRow{item: item, key: row.SortKey.String})
		}
		return result, sqlRows.Err()
	}

	sqlRows, err := q.DB().QueryContext(ctx, listDriveViewItemsExcludeNotesSQL,
		params.Workspace, params.Parent, params.ViewName, params.ShowHidden, params.FoldersOnly,
		params.Descending, params.SortBy, params.AfterRank, params.AfterValue, params.AfterName,
		params.AfterID, params.PageSize,
	)
	if err != nil {
		return nil, err
	}
	defer sqlRows.Close()
	var result []drivePageRow
	for sqlRows.Next() {
		var (
			row             sqlcgen.DriveItem
			folderRank      int64
			sortValue       string
			sortName        string
			starred         bool
			childCount      int64
			hasSubfolders   int64
			childModifiedNs int64
		)
		if err := sqlRows.Scan(
			&row.ID, &row.WorkspaceID, &row.RelPath, &row.ParentID, &row.Name, &row.Kind,
			&row.SizeBytes, &row.ModifiedNs, &row.Classification, &row.SortKey, &row.LocalVersion, &row.SelfWrite,
			&row.ContentSha256, &row.LastModifiedDeviceName, &row.LastModifiedSource,
			&folderRank, &sortValue, &sortName, &starred, &childCount, &hasSubfolders, &childModifiedNs,
		); err != nil {
			return nil, err
		}
		item := itemView(row)
		item.Starred = starred
		withFolderSummary(&item, childCount, hasSubfolders != 0, childModifiedNs)
		result = append(result, drivePageRow{item: item, key: strconv.FormatInt(folderRank, 10) + sortValue + "\x00" + sortName})
	}
	return result, sqlRows.Err()
}

// withFolderSummary fills a folder row's item count, subfolder flag, and time.
// The index keeps no folder time of its own (see indexItemTx), so a folder
// shows the newest time among the items anywhere inside it.
func withFolderSummary(item *Item, count int64, hasSubfolders bool, newestChildNs int64) {
	if item.Kind != "folder" {
		return
	}
	item.ItemCount = &count
	item.HasSubfolders = &hasSubfolders
	if newestChildNs != 0 {
		modified := time.Unix(0, newestChildNs).UTC()
		item.ModifiedAt = &modified
	}
}

func (options ListOptions) scope(params sqlcgen.ListDriveViewItemsParams) string {
	scope := params.Workspace + ":" + params.Parent + ":" + strconv.FormatBool(options.FoldersOnly) + ":"
	if options.ExcludeNoteFolders {
		scope += "no_notes:"
	}
	if useNameIndex(params) {
		return scope // Preserve existing cursors for the default folder listing.
	}
	return scope + params.ViewName + ":" + params.SortBy + ":" + strconv.FormatInt(params.Descending, 10) +
		":" + strconv.FormatBool(options.ShowHidden) + ":"
}

func (options ListOptions) query(workspaceID string) (sqlcgen.ListDriveViewItemsParams, error) {
	params := sqlcgen.ListDriveViewItemsParams{
		Workspace: workspaceID, Parent: options.ParentID, ViewName: options.View, SortBy: options.Sort, AfterRank: -1,
		ShowHidden: boolInt(options.ShowHidden), FoldersOnly: boolInt(options.FoldersOnly),
	}
	if params.ViewName == "" {
		params.ViewName = "folder"
	}
	if params.ViewName != "folder" && (options.ParentID != "" || options.FoldersOnly) {
		return params, ErrInvalidView
	}
	if params.SortBy == "" {
		params.SortBy = "name"
		if params.ViewName == "recent" {
			params.SortBy = "modified"
		}
	}
	params.Descending = boolInt(options.Order == "desc" || (options.Order == "" && params.SortBy == "modified"))
	limit, err := pagination.NormalizeLimit(options.Limit)
	if err != nil {
		return params, err
	}
	params.PageSize = int64(limit + 1)
	if options.Cursor == "" {
		return params, nil
	}

	// Carry the sort value so pagination can advance after deletion of the anchor.
	cursor, err := pagination.DecodeCursor(options.Cursor)
	if err != nil {
		return params, err
	}
	if strings.HasPrefix(cursor.Timestamp, "recursive:") {
		return params, ErrInvalidRecursiveCursor
	}
	key, ok := strings.CutPrefix(cursor.Timestamp, options.scope(params))
	if !ok || key == "" || key[0] != '0' && key[0] != '1' {
		return params, pagination.ErrInvalidCursor
	}
	if _, err := id.Parse(id.PrefixItem, cursor.ID); err != nil {
		return params, pagination.ErrInvalidCursor
	}
	params.AfterRank, params.AfterValue, params.AfterID = int64(key[0]-'0'), key[1:], cursor.ID
	if !useNameIndex(params) {
		// File names and sort values cannot contain NUL.
		var ok bool
		params.AfterValue, params.AfterName, ok = strings.Cut(params.AfterValue, "\x00")
		if !ok {
			return params, pagination.ErrInvalidCursor
		}
	}
	return params, nil
}

func (options ListOptions) recursiveScope(workspaceID string) string {
	scope := "recursive:" + workspaceID + ":" + strconv.FormatBool(options.ShowHidden)
	if options.ExcludeNoteFolders {
		scope += ":no_notes"
	}
	return scope
}

func (s *Service) listRecursive(ctx context.Context, workspaceID string, options ListOptions) (Listing, error) {
	var listing Listing
	if options.ParentID != "" ||
		(options.View != "" && options.View != "folder") ||
		options.FoldersOnly ||
		options.Sort != "" ||
		options.Order != "" {
		return listing, ErrInvalidRecursiveOptions
	}
	limit, err := pagination.NormalizeLimitBounds(options.Limit, RecursiveDefaultLimit, RecursiveMaxLimit)
	if err != nil {
		return listing, err
	}
	scope := options.recursiveScope(workspaceID)
	var afterID string
	if options.Cursor != "" {
		cursor, err := pagination.DecodeCursor(options.Cursor)
		if err != nil || cursor.Timestamp != scope {
			return listing, ErrInvalidRecursiveCursor
		}
		if _, err := id.Parse(id.PrefixItem, cursor.ID); err != nil {
			return listing, ErrInvalidRecursiveCursor
		}
		afterID = cursor.ID
	}

	err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		listing.Breadcrumbs = make([]Breadcrumb, 0)
		rows, err := q.ListDriveRecursiveItems(ctx, sqlcgen.ListDriveRecursiveItemsParams{
			WorkspaceID:        workspaceID,
			AfterID:            afterID,
			ShowHidden:         boolInt(options.ShowHidden),
			ExcludeNoteFolders: boolInt(options.ExcludeNoteFolders),
			PageSize:           int64(limit + 1),
		})
		if err != nil {
			return err
		}
		items := make([]Item, 0, len(rows))
		for _, row := range rows {
			item := itemView(row.DriveItem)
			item.Starred = row.Starred
			items = append(items, item)
		}
		page, err := pagination.BuildPageWithLimit(items, limit, RecursiveDefaultLimit, RecursiveMaxLimit, func(item Item) pagination.Cursor {
			return pagination.Cursor{Timestamp: scope, ID: item.ID}
		})
		if err != nil {
			return err
		}
		if err := s.attachDriveItemTagsTx(ctx, q, workspaceID, page.Items); err != nil {
			return err
		}
		listing.Items = page.Items
		listing.NextCursor = page.NextCursor
		listing.HasMore = page.HasMore
		listing.LatestSeq, err = wsync.LatestSeqTx(ctx, q, workspaceID)
		return err
	})
	return listing, err
}

func boolInt(value bool) int64 {
	if value {
		return 1
	}
	return 0
}

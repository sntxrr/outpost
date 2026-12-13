package drive

import (
	"context"
	"database/sql"
	"errors"
	"strconv"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

type ListOptions struct {
	ParentID    string
	View        string
	Sort        string
	Order       string
	ShowHidden  bool
	FoldersOnly bool
	Cursor      string
	Limit       int
}

var ErrInvalidView = errors.New("drive: invalid listing options")

func (s *Service) List(ctx context.Context, workspaceID, parentID string, foldersOnly bool, rawCursor string, limit int) (Listing, error) {
	return s.ListView(ctx, workspaceID, ListOptions{ParentID: parentID, FoldersOnly: foldersOnly, Cursor: rawCursor, Limit: limit})
}

func (s *Service) ListView(ctx context.Context, workspaceID string, options ListOptions) (Listing, error) {
	var listing Listing
	if err := s.workspaceStatus(workspaceID); err != nil {
		return listing, err
	}
	s.TouchWorkspace(workspaceID)
	params, err := options.query(workspaceID)
	if err != nil {
		return listing, err
	}

	err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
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

		rows, err := queryDriveView(ctx, q, params)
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

func queryDriveView(ctx context.Context, q *sqlcgen.Queries, params sqlcgen.ListDriveViewItemsParams) ([]drivePageRow, error) {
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

func boolInt(value bool) int64 {
	if value {
		return 1
	}
	return 0
}

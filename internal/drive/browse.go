package drive

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// Item exposes only Workspace-relative metadata from the local index.
type Item struct {
	ID            string     `json:"id" doc:"Stable type-prefixed Drive item ID."`
	ParentID      string     `json:"parent_id,omitempty" doc:"Parent folder ID. Omitted for items at the root."`
	Name          string     `json:"name"`
	Kind          string     `json:"kind" enum:"folder,file"`
	SizeBytes     int64      `json:"size_bytes"`
	ModifiedAt    *time.Time `json:"modified_at,omitempty" doc:"File modification time. On folders in Drive listings, the newest time among the items anywhere inside, counted with the listing's hidden-file setting; absent when nothing inside has a time."`
	Path          string     `json:"path" doc:"Workspace-relative item path."`
	Starred       bool       `json:"starred"`
	Hidden        bool       `json:"hidden" doc:"Item is shown only when hidden files are included."`
	Tags          []string   `json:"tags,omitempty" doc:"Merged deduplicated normalized tags (explicit and content-sourced) without a leading hash."`
	ExplicitTags  []string   `json:"explicit_tags,omitempty" doc:"Explicit Drive tags stored in outpost.db without a leading hash."`
	ContentTags   []string   `json:"content_tags,omitempty" doc:"Read-only tags parsed from standalone Markdown document content without a leading hash."`
	ItemCount     *int64     `json:"item_count,omitempty" doc:"Number of items directly inside a folder, counted with the listing's hidden-file setting. Present on folders in Drive listings only."`
	HasSubfolders *bool      `json:"has_subfolders,omitempty" doc:"Whether a folder directly contains at least one subfolder, counted with the listing's hidden-file setting. Present on folders in Drive listings only."`
	LatestSeq     int64      `json:"-"`
}

type Breadcrumb struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Hidden bool   `json:"hidden"`
}

type Listing struct {
	pagination.Page[Item]
	Breadcrumbs  []Breadcrumb `json:"breadcrumbs" doc:"Folders from the root's first descendant to the current folder."`
	FolderLayout string       `json:"folder_layout,omitempty" enum:"list,grid" doc:"Saved layout override for this folder, if set."`
	LatestSeq    int64        `json:"-"`
}

func itemView(row sqlcgen.DriveItem) Item {
	item := Item{
		ID: row.ID, ParentID: row.ParentID, Name: row.Name, Kind: row.Kind, SizeBytes: row.SizeBytes,
		Path: row.RelPath, Hidden: row.Classification != visible,
	}
	if row.Kind == "file" {
		modified := time.Unix(0, row.ModifiedNs).UTC()
		item.ModifiedAt = &modified
	}
	return item
}

func itemWithStar(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.DriveItem) (Item, error) {
	item := itemView(row)
	var err error
	item.Starred, err = q.IsDriveItemStarred(ctx, sqlcgen.IsDriveItemStarredParams{WorkspaceID: row.WorkspaceID, ItemID: row.ID})
	return item, err
}

func findVisibleItem(ctx context.Context, q *sqlcgen.Queries, workspaceID, itemID string) (sqlcgen.DriveItem, error) {
	if _, err := id.Parse(id.PrefixItem, itemID); err != nil {
		return sqlcgen.DriveItem{}, ErrNotFound
	}
	row, err := q.GetVisibleDriveItem(ctx, sqlcgen.GetVisibleDriveItemParams{WorkspaceID: workspaceID, ID: itemID})
	if errors.Is(err, sql.ErrNoRows) {
		return row, ErrNotFound
	}
	return row, err
}

func (s *Service) Get(ctx context.Context, workspaceID, itemID string) (Item, error) {
	return s.GetBrowsable(ctx, workspaceID, itemID, false)
}

func (s *Service) GetBrowsable(ctx context.Context, workspaceID, itemID string, showHidden bool) (Item, error) {
	var item Item
	s.TouchWorkspace(workspaceID)
	unlock := s.lockWorkspace(workspaceID)
	if err := s.workspaceStatus(workspaceID); err != nil {
		unlock()
		return item, err
	}
	var row sqlcgen.DriveItem
	var latestSeq int64
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		row, err = findBrowsableItem(ctx, q, workspaceID, itemID, showHidden)
		if err != nil {
			return err
		}
		item, err = itemWithStar(ctx, q, row)
		if err != nil {
			return err
		}
		batch := []Item{item}
		if err := s.attachDriveItemTagsTx(ctx, q, workspaceID, batch); err != nil {
			return err
		}
		item = batch[0]
		latestSeq, err = wsync.LatestSeqTx(ctx, q, workspaceID)
		if err != nil {
			return err
		}
		item.LatestSeq = latestSeq
		return nil
	})
	if err != nil || row.Kind != "file" {
		unlock()
		return item, err
	}
	target, isS3, rerr := s.resolveS3WorkspaceForRead(ctx, workspaceID)
	unlock()
	if rerr != nil {
		return Item{}, rerr
	}
	if !isS3 {
		return item, nil
	}
	entry, verr := s.newS3ReadBackend(target).Stat(ctx, row.RelPath, storageStatOptions{Kind: "file"})
	fresh := s.reconcileS3ReadStat(ctx, workspaceID, row, entry, verr)
	if verr != nil {
		return Item{}, verr
	}
	starred := item.Starred
	tags, explicitTags, contentTags := item.Tags, item.ExplicitTags, item.ContentTags
	item = itemView(fresh)
	item.Starred = starred
	item.Tags, item.ExplicitTags, item.ContentTags = tags, explicitTags, contentTags
	item.LatestSeq = latestSeq
	return item, nil
}

func findBrowsableItem(ctx context.Context, q *sqlcgen.Queries, workspaceID, itemID string, showHidden bool) (sqlcgen.DriveItem, error) {
	if !showHidden {
		return findVisibleItem(ctx, q, workspaceID, itemID)
	}
	if _, err := id.Parse(id.PrefixItem, itemID); err != nil {
		return sqlcgen.DriveItem{}, ErrNotFound
	}
	row, err := q.GetBrowsableDriveItem(ctx, sqlcgen.GetBrowsableDriveItemParams{WorkspaceID: workspaceID, ID: itemID, ShowHidden: 1})
	if errors.Is(err, sql.ErrNoRows) {
		return row, ErrNotFound
	}
	return row, err
}

func breadcrumbs(ctx context.Context, q *sqlcgen.Queries, workspaceID, folderID string, showHidden bool) ([]Breadcrumb, error) {
	crumbs := make([]Breadcrumb, 0)
	for folderID != "" {
		row, err := findBrowsableItem(ctx, q, workspaceID, folderID, showHidden)
		if err != nil {
			return nil, err
		}
		if row.Kind != "folder" {
			return nil, ErrNotFound
		}
		crumbs = append(crumbs, Breadcrumb{ID: row.ID, Name: row.Name, Hidden: row.Classification != visible})
		folderID = row.ParentID
	}
	for left, right := 0, len(crumbs)-1; left < right; left, right = left+1, right-1 {
		crumbs[left], crumbs[right] = crumbs[right], crumbs[left]
	}
	return crumbs, nil
}

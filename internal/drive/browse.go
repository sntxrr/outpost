package drive

import (
	"context"
	"database/sql"
	"errors"
	"mime"
	"path"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// Item exposes only Workspace-relative metadata from the local index.
type Item struct {
	ID                     string     `json:"id" doc:"Stable type-prefixed Drive item ID."`
	ParentID               string     `json:"parent_id,omitempty" doc:"Parent folder ID. Omitted for items at the root."`
	Name                   string     `json:"name"`
	Kind                   string     `json:"kind" enum:"folder,file"`
	SizeBytes              int64      `json:"size_bytes"`
	ModifiedAt             *time.Time `json:"modified_at,omitempty" doc:"File modification time. On folders in Drive listings, the newest time among the items anywhere inside, counted with the listing's hidden-file setting; absent when nothing inside has a time."`
	Path                   string     `json:"path" doc:"Workspace-relative item path."`
	MIMEType               string     `json:"mime_type,omitempty" doc:"Best-effort MIME media type derived from the filename extension for files. Omitted for folders."`
	WriteETag              string     `json:"write_etag,omitempty" doc:"Strong write validator for conditional If-Match replacements on files. Omitted for folders or when unavailable from storage metadata."`
	ContentSHA256          string     `json:"content_sha256,omitempty" doc:"Verified lowercase hex SHA-256 of the file content when known. Omitted for folders or when unverified (never an S3 ETag)."`
	LastModifiedDeviceName string     `json:"last_modified_device_name,omitempty" doc:"Sanitized device or client name that last modified this item, when available."`
	LastModifiedSource     string     `json:"last_modified_source,omitempty" enum:"drive,mobile,desktop,web,mcp,server,external" doc:"Source category of the last modification to this item."`
	Starred                bool       `json:"starred"`
	Hidden                 bool       `json:"hidden" doc:"Item is shown only when hidden files are included."`
	Tags                   []string   `json:"tags,omitempty" doc:"Merged deduplicated normalized tags (explicit and content-sourced) without a leading hash."`
	ExplicitTags           []string   `json:"explicit_tags,omitempty" doc:"Explicit Drive tags stored in outpost.db without a leading hash."`
	ContentTags            []string   `json:"content_tags,omitempty" doc:"Read-only tags parsed from standalone Markdown document content without a leading hash."`
	ItemCount              *int64     `json:"item_count,omitempty" doc:"Number of items directly inside a folder, counted with the listing's hidden-file setting. Present on folders in Drive listings only."`
	HasSubfolders          *bool      `json:"has_subfolders,omitempty" doc:"Whether a folder directly contains at least one subfolder, counted with the listing's hidden-file setting. Present on folders in Drive listings only."`
	LatestSeq              int64      `json:"-"`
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
	if row.LastModifiedDeviceName.Valid && row.LastModifiedDeviceName.String != "" {
		item.LastModifiedDeviceName = row.LastModifiedDeviceName.String
	}
	if row.LastModifiedSource.Valid && row.LastModifiedSource.String != "" {
		item.LastModifiedSource = row.LastModifiedSource.String
	}
	if row.Kind == "file" {
		modified := time.Unix(0, row.ModifiedNs).UTC()
		item.ModifiedAt = &modified
		item.MIMEType = itemMIMEType(row.Name)
		item.WriteETag = indexedWriteETag(row)
		if row.ContentSha256.Valid {
			if sha := NormalizeContentSHA256(row.ContentSha256.String); sha.Valid {
				item.ContentSHA256 = sha.String
			}
		}
	}
	return item
}

// indexedWriteETag derives the strong write ETag strictly from already-indexed
// SQLite columns without performing any filesystem stat or S3 HEAD call.
// Returns "" when the indexed version metadata is missing or unrecognized.
func indexedWriteETag(row sqlcgen.DriveItem) string {
	if row.Kind != "file" {
		return ""
	}
	version := row.LocalVersion
	if version == "" && strings.HasPrefix(row.SelfWrite, "v1:") {
		version = row.SelfWrite
	}
	switch {
	case strings.HasPrefix(version, "v1:"):
		if row.WorkspaceID == "" || row.RelPath == "" {
			return ""
		}
		return uploadETagFromVersion(row.WorkspaceID, row.RelPath, version)
	case strings.HasPrefix(version, "s3:"):
		parts := strings.SplitN(version, ":", 4)
		if len(parts) != 4 || parts[3] == "" {
			return ""
		}
		return contentETag(version)
	default:
		return ""
	}
}

func itemMIMEType(name string) string {
	ext := strings.ToLower(path.Ext(name))
	if ext == "" {
		return "application/octet-stream"
	}
	if mt := officeExtensionMIME(ext); mt != "" {
		return mt
	}
	if mt := archiveExtensionMIME(ext); mt != "" {
		return mt
	}
	switch ext {
	case ".md", ".markdown":
		return "text/markdown"
	case ".txt", ".log":
		return "text/plain"
	case ".csv":
		return "text/csv"
	case ".tsv":
		return "text/tab-separated-values"
	case ".json", ".jsonc":
		return "application/json"
	case ".xml":
		return "application/xml"
	case ".yaml", ".yml":
		return "application/yaml"
	case ".toml":
		return "application/toml"
	case ".html", ".htm":
		return "text/html"
	case ".css":
		return "text/css"
	case ".js", ".mjs", ".cjs":
		return "text/javascript"
	case ".ts", ".mts", ".cts":
		return "text/typescript"
	case ".pdf":
		return "application/pdf"
	case ".ics":
		return "text/calendar"
	case ".vcf":
		return "text/vcard"
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".gif":
		return "image/gif"
	case ".webp":
		return "image/webp"
	case ".avif":
		return "image/avif"
	case ".svg":
		return "image/svg+xml"
	case ".bmp":
		return "image/bmp"
	case ".tif", ".tiff":
		return "image/tiff"
	case ".heic":
		return "image/heic"
	case ".heif":
		return "image/heif"
	case ".mp4", ".m4v":
		return "video/mp4"
	case ".mov":
		return "video/quicktime"
	case ".webm":
		return "video/webm"
	case ".mkv":
		return "video/x-matroska"
	case ".avi":
		return "video/x-msvideo"
	case ".mp3":
		return "audio/mpeg"
	case ".wav":
		return "audio/wav"
	case ".flac":
		return "audio/flac"
	case ".ogg":
		return "audio/ogg"
	case ".m4a":
		return "audio/mp4"
	case ".aac":
		return "audio/aac"
	}
	if ct := mime.TypeByExtension(ext); ct != "" {
		if media, _, err := mime.ParseMediaType(ct); err == nil && media != "" {
			return media
		}
	}
	return "application/octet-stream"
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

// findActiveItem resolves a live Drive item eligible for Drive write paths
// (visible or hidden dotfiles/dotfolders such as Notes/.obsidian/, excluding
// external_tool, protected, transient, Trash, and missing rows).
func findActiveItem(ctx context.Context, q *sqlcgen.Queries, workspaceID, itemID string) (sqlcgen.DriveItem, error) {
	if _, err := id.Parse(id.PrefixItem, itemID); err != nil {
		return sqlcgen.DriveItem{}, ErrNotFound
	}
	row, err := q.GetActiveDriveItem(ctx, sqlcgen.GetActiveDriveItemParams{WorkspaceID: workspaceID, ID: itemID})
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
	if rerr != nil {
		unlock()
		return Item{}, rerr
	}
	if !isS3 {
		backend, berr := s.openReadBackend(ctx, s.store.Queries(), workspaceID)
		if berr == nil {
			entry, serr := backend.Stat(ctx, row.RelPath, storageStatOptions{Kind: "file", MetadataOnly: true})
			_ = backend.Close()
			switch {
			case serr == nil:
				item.WriteETag = entry.WriteETag
				if row.LocalVersion == "" || entry.Version != row.LocalVersion {
					item.ContentSHA256 = ""
					if row.LocalVersion != "" && entry.Version != row.LocalVersion {
						item.LastModifiedSource = ""
						item.LastModifiedDeviceName = ""
					}
				}
			case errors.Is(serr, ErrNotFound), errors.Is(serr, ErrUnsafePath):
				item.WriteETag = ""
				item.ContentSHA256 = ""
			}
		}
		unlock()
		return item, nil
	}
	unlock()
	entry, verr := s.newS3ReadBackend(target).Stat(ctx, row.RelPath, storageStatOptions{Kind: "file"})
	fresh := s.reconcileS3ReadStat(ctx, workspaceID, row, entry, verr)
	if verr != nil {
		return Item{}, verr
	}
	starred := item.Starred
	tags, explicitTags, contentTags := item.Tags, item.ExplicitTags, item.ContentTags
	item = itemView(fresh)
	item.WriteETag = entry.WriteETag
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

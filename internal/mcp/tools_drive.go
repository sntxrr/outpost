package mcp

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"path"
	"strings"
	"time"
	"unicode/utf8"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/notemeta"
)

const (
	driveBinarySniffBytes = 4096
)

func init() {
	registerToolSet(registerDriveTools)
}

func registerDriveTools(r *ToolRegistrar) {
	deps := r.Deps()

	AddTool(r, ToolSpec{
		Name: "list_drive_items",
		App:  "drive",
		Tier: "read",
	}, &sdkmcp.Tool{
		Name:        "list_drive_items",
		Title:       "List Drive Items",
		Description: "List active Drive folders and files (strictly hiding Notes/ and Share Link fields) with Drive tags, optional folder/view/sort options, #tag or tag: filtering, and cursor pagination.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "List Drive Items",
			ReadOnlyHint:    true,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  true,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in ListDriveItemsInput) (*sdkmcp.CallToolResult, ListDriveItemsOutput, error) {
		return handleListDriveItems(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "read_drive_file",
		App:  "drive",
		Tier: "read",
	}, &sdkmcp.Tool{
		Name:        "read_drive_file",
		Title:       "Read Drive File",
		Description: "Read a Drive file outside Notes/, returning Drive tags and either chunked UTF-8 text (default 64 KiB, max 256 KiB via offset/max_bytes) wrapped as untrusted content, drive_fts-indexed PDF text with a text unavailable/pending fallback, or metadata-only for binary files.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Read Drive File",
			ReadOnlyHint:    true,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  true,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in ReadDriveFileInput) (*sdkmcp.CallToolResult, ReadDriveFileOutput, error) {
		return handleReadDriveFile(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "create_drive_folder",
		App:  "drive",
		Tier: "write",
	}, &sdkmcp.Tool{
		Name:        "create_drive_folder",
		Title:       "Create Drive Folder",
		Description: "Create a new Drive folder outside Notes/ with optional explicit Drive tags. Blocked if the parent folder is covered by an active Share Link.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Create Drive Folder",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  false,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in CreateDriveFolderInput) (*sdkmcp.CallToolResult, DriveItemWriteOutput, error) {
		return handleCreateDriveFolder(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "create_drive_text_file",
		App:  "drive",
		Tier: "write",
	}, &sdkmcp.Tool{
		Name:        "create_drive_text_file",
		Title:       "Create Drive Text File",
		Description: "Create a new UTF-8 text file (up to 256 KiB) in Drive outside Notes/ with optional explicit Drive tags. Blocked if the destination folder is covered by an active Share Link.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Create Drive Text File",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  false,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in CreateDriveTextFileInput) (*sdkmcp.CallToolResult, DriveFileWriteOutput, error) {
		return handleCreateDriveTextFile(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "set_drive_item_tags",
		App:  "drive",
		Tier: "write",
	}, &sdkmcp.Tool{
		Name:        "set_drive_item_tags",
		Title:       "Set Drive Item Tags",
		Description: "Replace all explicit Drive tags stored in outpost.db for a Drive folder or file outside Notes/ without modifying file bytes (pass an empty array to clear explicit tags). Blocked if the item or an ancestor folder is covered by an active Share Link.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Set Drive Item Tags",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  true,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in SetDriveItemTagsInput) (*sdkmcp.CallToolResult, SetDriveItemTagsOutput, error) {
		return handleSetDriveItemTags(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "move_or_rename_drive_item",
		App:  "drive",
		Tier: "write",
	}, &sdkmcp.Tool{
		Name:        "move_or_rename_drive_item",
		Title:       "Move or Rename Drive Item",
		Description: "Move a Drive folder or file to another Drive parent folder (pass destination_parent_id=\"\" for Drive root) and/or rename it, strictly outside Notes/. Returns status=\"queued\" with job_id on S3 storage. Blocked if the item, its descendants, or the destination is covered by an active Share Link.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Move or Rename Drive Item",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  false,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in MoveOrRenameDriveItemInput) (*sdkmcp.CallToolResult, MoveOrRenameDriveItemOutput, error) {
		return handleMoveOrRenameDriveItem(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "trash_drive_item",
		App:  "drive",
		Tier: "delete",
	}, &sdkmcp.Tool{
		Name:        "trash_drive_item",
		Title:       "Trash Drive Item",
		Description: "Move a Drive file or folder outside Notes/ to recoverable Trash (never permanently purges). Returns status=\"queued\" with job_id on S3 storage.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Trash Drive Item",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(true),
			IdempotentHint:  false,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in TrashDriveItemInput) (*sdkmcp.CallToolResult, TrashItemOutput, error) {
		return handleTrashDriveItem(ctx, deps, in)
	})
}

// ListDriveItemsInput defines arguments for list_drive_items.
type ListDriveItemsInput struct {
	ParentID    string   `json:"parent_id,omitempty" jsonschema:"Optional Drive folder ID to list (omit for Drive root; Notes/ is hidden)."`
	View        string   `json:"view,omitempty" jsonschema:"Listing view: folder (default), recent, or starred."`
	Sort        string   `json:"sort,omitempty" jsonschema:"Sort order: name (default), modified, size, or type."`
	Order       string   `json:"order,omitempty" jsonschema:"Sort direction: asc or desc (modified defaults to desc)."`
	FoldersOnly bool     `json:"folders_only,omitempty" jsonschema:"Return folders only."`
	Tag         string   `json:"tag,omitempty" jsonschema:"Optional tag filter supporting bare tags, #tag, -#tag, or tag:name syntax."`
	Tags        []string `json:"tags,omitempty" jsonschema:"Optional list of Drive tags (OR semantics; leading # or tag: accepted)."`
	Query       string   `json:"query,omitempty" jsonschema:"Optional filter query supporting #tag / tag: filters."`
	Limit       int      `json:"limit,omitempty" jsonschema:"Maximum items to return (default 25, max 50)."`
	Cursor      string   `json:"cursor,omitempty" jsonschema:"Opaque pagination cursor from a previous list_drive_items call."`
}

// MCPDriveBreadcrumb is one ancestor folder entry in list_drive_items.
type MCPDriveBreadcrumb struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// MCPDriveItem is a compact Drive item representation with tags and without any Share Link fields.
type MCPDriveItem struct {
	ID            string     `json:"id"`
	ParentID      string     `json:"parent_id,omitempty"`
	Name          string     `json:"name"`
	Kind          string     `json:"kind"`
	Path          string     `json:"path"`
	SizeBytes     int64      `json:"size_bytes"`
	ModifiedAt    *time.Time `json:"modified_at,omitempty"`
	Starred       bool       `json:"starred"`
	Tags          []string   `json:"tags"`
	ItemCount     *int64     `json:"item_count,omitempty"`
	HasSubfolders *bool      `json:"has_subfolders,omitempty"`
}

// ListDriveItemsOutput is the structured response for list_drive_items.
type ListDriveItemsOutput struct {
	Items         []MCPDriveItem       `json:"items"`
	Breadcrumbs   []MCPDriveBreadcrumb `json:"breadcrumbs"`
	NextCursor    string               `json:"next_cursor,omitempty"`
	HasMore       bool                 `json:"has_more"`
	Truncated     bool                 `json:"truncated"`
	TotalBytes    int                  `json:"total_bytes"`
	ReturnedBytes int                  `json:"returned_bytes"`
}

// TrimToBudget sheds trailing Drive items until ListDriveItemsOutput fits within budget.
func (o *ListDriveItemsOutput) TrimToBudget(budget int) bool {
	if o == nil || budget <= 0 {
		return false
	}
	origRaw, err := json.Marshal(o)
	if err != nil {
		return false
	}
	origBytes := len(origRaw)
	if origBytes <= budget {
		o.TotalBytes = origBytes
		o.ReturnedBytes = origBytes
		return true
	}
	o.Truncated = true
	o.HasMore = true
	o.NextCursor = ""
	o.TotalBytes = origBytes
	for len(o.Items) > 0 {
		o.Items = o.Items[:len(o.Items)-1]
		raw, err := json.Marshal(o)
		if err != nil {
			return false
		}
		o.ReturnedBytes = len(raw)
		if len(raw) <= budget {
			if finalRaw, ferr := json.Marshal(o); ferr == nil {
				o.ReturnedBytes = len(finalRaw)
				if len(finalRaw) <= budget {
					return true
				}
			}
		}
	}
	return false
}

// ReadDriveFileInput defines arguments for read_drive_file.
type ReadDriveFileInput struct {
	ID       string `json:"id" jsonschema:"Item ID of the Drive file outside Notes/."`
	Offset   int    `json:"offset,omitempty" jsonschema:"Byte offset into the UTF-8 text or indexed PDF text (default 0)."`
	MaxBytes int    `json:"max_bytes,omitempty" jsonschema:"Maximum UTF-8 bytes to return (default 65536, max 262144)."`
}

// ReadDriveFileOutput is the structured response for read_drive_file.
type ReadDriveFileOutput struct {
	ID            string         `json:"id"`
	ParentID      string         `json:"parent_id,omitempty"`
	Name          string         `json:"name"`
	Kind          string         `json:"kind"`
	Path          string         `json:"path"`
	SizeBytes     int64          `json:"size_bytes"`
	ModifiedAt    *time.Time     `json:"modified_at,omitempty"`
	Starred       bool           `json:"starred"`
	ETag          string         `json:"etag,omitempty"`
	Tags          []string       `json:"tags"`
	ExplicitTags  []string       `json:"explicit_tags"`
	ContentTags   []string       `json:"content_tags"`
	ContentKind   string         `json:"content_kind"`
	TextStatus    string         `json:"text_status"`
	TextMessage   string         `json:"text_message,omitempty"`
	Content       *UntrustedText `json:"content,omitempty"`
	Offset        int            `json:"offset"`
	NextOffset    *int           `json:"next_offset,omitempty"`
	Truncated     bool           `json:"truncated"`
	TotalBytes    int            `json:"total_bytes"`
	ReturnedBytes int            `json:"returned_bytes"`
}

// TrimToBudget shrinks Content.Text on a valid UTF-8 rune boundary when JSON
// escaping (for example HTML/SVG/JSON markup) pushes a large chunk over the
// single-copy response budget, setting next_offset so callers can continue cleanly.
func (o *ReadDriveFileOutput) TrimToBudget(budget int) bool {
	if o == nil || budget <= 0 || o.Content == nil {
		return false
	}
	return trimUTF8ContentFieldToBudget(o, budget, o.Content.Text, func(candidate string) {
		o.Content.Text = candidate
		o.ReturnedBytes = len(candidate)
		o.Truncated = o.Offset > 0 || o.Offset+len(candidate) < o.TotalBytes
		if next := o.Offset + len(candidate); next < o.TotalBytes {
			o.NextOffset = &next
		} else {
			o.NextOffset = nil
		}
	})
}

// CreateDriveFolderInput defines arguments for create_drive_folder.
type CreateDriveFolderInput struct {
	ParentID string   `json:"parent_id,omitempty" jsonschema:"Optional Drive parent folder ID (omit for Drive root; Notes/ is rejected)."`
	Name     string   `json:"name" jsonschema:"Name of the new folder."`
	Tags     []string `json:"tags,omitempty" jsonschema:"Optional explicit Drive tags to attach to the new folder."`
}

// DriveItemWriteOutput is the structured response for create_drive_folder.
type DriveItemWriteOutput struct {
	ID           string     `json:"id"`
	ParentID     string     `json:"parent_id,omitempty"`
	Name         string     `json:"name"`
	Kind         string     `json:"kind"`
	Path         string     `json:"path"`
	SizeBytes    int64      `json:"size_bytes"`
	ModifiedAt   *time.Time `json:"modified_at,omitempty"`
	Tags         []string   `json:"tags"`
	ExplicitTags []string   `json:"explicit_tags"`
	ContentTags  []string   `json:"content_tags"`
}

// CreateDriveTextFileInput defines arguments for create_drive_text_file.
type CreateDriveTextFileInput struct {
	ParentID string   `json:"parent_id,omitempty" jsonschema:"Optional Drive parent folder ID (omit for Drive root; Notes/ is rejected)."`
	Name     string   `json:"name" jsonschema:"Filename for the new UTF-8 text file."`
	Content  string   `json:"content" jsonschema:"UTF-8 text content (maximum 262144 bytes / 256 KiB)."`
	Tags     []string `json:"tags,omitempty" jsonschema:"Optional explicit Drive tags to attach to the new file."`
}

// DriveFileWriteOutput is the structured response for create_drive_text_file.
type DriveFileWriteOutput struct {
	ID           string     `json:"id"`
	ParentID     string     `json:"parent_id,omitempty"`
	Name         string     `json:"name"`
	Kind         string     `json:"kind"`
	Path         string     `json:"path"`
	SizeBytes    int64      `json:"size_bytes"`
	ModifiedAt   *time.Time `json:"modified_at,omitempty"`
	ETag         string     `json:"etag"`
	Tags         []string   `json:"tags"`
	ExplicitTags []string   `json:"explicit_tags"`
	ContentTags  []string   `json:"content_tags"`
}

// SetDriveItemTagsInput defines arguments for set_drive_item_tags.
type SetDriveItemTagsInput struct {
	ID   string   `json:"id" jsonschema:"Item ID of the Drive folder or file outside Notes/."`
	Tags []string `json:"tags" jsonschema:"Whole-list replacement of explicit Drive tags (max 50; pass an empty array to clear explicit tags)."`
}

// SetDriveItemTagsOutput is the structured response for set_drive_item_tags.
type SetDriveItemTagsOutput struct {
	ID           string   `json:"id"`
	Tags         []string `json:"tags"`
	ExplicitTags []string `json:"explicit_tags"`
	ContentTags  []string `json:"content_tags"`
}

// MoveOrRenameDriveItemInput defines arguments for move_or_rename_drive_item.
type MoveOrRenameDriveItemInput struct {
	ID                  string  `json:"id" jsonschema:"Item ID of the Drive file or folder outside Notes/."`
	NewName             *string `json:"new_name,omitempty" jsonschema:"Optional new name within the target parent folder."`
	DestinationParentID *string `json:"destination_parent_id,omitempty" jsonschema:"Optional destination Drive folder ID (pass empty string \"\" to move to Drive root; omit to keep current parent)."`
}

// MoveOrRenameDriveItemOutput is the structured response for move_or_rename_drive_item.
// LinkUpdates is intentionally omitted for MCP Drive mutations.
type MoveOrRenameDriveItemOutput struct {
	Status string        `json:"status"`
	JobID  string        `json:"job_id,omitempty"`
	Item   *MCPDriveItem `json:"item,omitempty"`
}

// TrashDriveItemInput defines arguments for trash_drive_item.
type TrashDriveItemInput struct {
	ID string `json:"id" jsonschema:"Item ID of the Drive file or folder outside Notes/ to move to Trash."`
}

func handleListDriveItems(ctx context.Context, deps Dependencies, in ListDriveItemsInput) (*sdkmcp.CallToolResult, ListDriveItemsOutput, error) {
	svc, principal, err := requireMCPDrive(ctx, deps)
	if err != nil {
		return nil, ListDriveItemsOutput{}, err
	}
	limit, err := NormalizeListLimit(in.Limit)
	if err != nil {
		return nil, ListDriveItemsOutput{}, err
	}

	view := strings.ToLower(strings.TrimSpace(in.View))
	switch view {
	case "", "folder", "recent", "starred":
	default:
		return nil, ListDriveItemsOutput{}, NewToolInputError("view must be one of: folder, recent, starred")
	}
	sortBy := strings.ToLower(strings.TrimSpace(in.Sort))
	order := strings.ToLower(strings.TrimSpace(in.Order))
	switch order {
	case "", "asc", "desc":
	default:
		return nil, ListDriveItemsOutput{}, NewToolInputError("order must be asc or desc")
	}

	parentID := strings.TrimSpace(in.ParentID)
	cursor := strings.TrimSpace(in.Cursor)
	rawTag := strings.TrimSpace(in.Tag)
	rawQuery := strings.TrimSpace(in.Query)

	if rawTag != "" || len(in.Tags) > 0 || rawQuery != "" {
		return handleListDriveItemsFiltered(ctx, svc, principal.WorkspaceID, parentID, view, sortBy, order, in.FoldersOnly, rawTag, in.Tags, rawQuery, limit, cursor)
	}

	switch sortBy {
	case "", "name", "modified", "size", "type":
	default:
		return nil, ListDriveItemsOutput{}, NewToolInputError("sort must be one of: name, modified, size, type")
	}

	listing, err := svc.ListView(ctx, principal.WorkspaceID, drive.ListOptions{
		ParentID:           parentID,
		View:               view,
		Sort:               sortBy,
		Order:              order,
		FoldersOnly:        in.FoldersOnly,
		ExcludeNoteFolders: true,
		Cursor:             cursor,
		Limit:              limit,
	})
	if err != nil {
		return nil, ListDriveItemsOutput{}, mapDriveToolError(err)
	}

	items := make([]MCPDriveItem, 0, len(listing.Items))
	for _, item := range listing.Items {
		items = append(items, shapeMCPDriveItem(item))
	}
	crumbs := make([]MCPDriveBreadcrumb, 0, len(listing.Breadcrumbs))
	for _, b := range listing.Breadcrumbs {
		crumbs = append(crumbs, MCPDriveBreadcrumb{ID: b.ID, Name: b.Name})
	}

	out := ListDriveItemsOutput{
		Items:       items,
		Breadcrumbs: crumbs,
		HasMore:     listing.HasMore,
	}
	if listing.NextCursor != nil {
		out.NextCursor = *listing.NextCursor
	}
	if raw, merr := json.Marshal(out); merr == nil {
		out.TotalBytes = len(raw)
		out.ReturnedBytes = len(raw)
	}
	return nil, out, nil
}

func handleListDriveItemsFiltered(
	ctx context.Context,
	svc *drive.Service,
	workspaceID, parentID, view, sortBy, order string,
	foldersOnly bool,
	rawTag string,
	rawTags []string,
	rawQuery string,
	limit int,
	cursor string,
) (*sdkmcp.CallToolResult, ListDriveItemsOutput, error) {
	if view == "recent" && (parentID != "" || foldersOnly) {
		return nil, ListDriveItemsOutput{}, mapDriveToolError(drive.ErrInvalidView)
	}

	var anyTags []string
	var queryParts []string

	if rawTag != "" {
		normalizedSingle, expr, err := parseDriveTagInput(rawTag)
		if err != nil {
			return nil, ListDriveItemsOutput{}, err
		}
		if normalizedSingle != "" {
			anyTags = append(anyTags, normalizedSingle)
		}
		if expr != "" {
			queryParts = append(queryParts, expr)
		}
	}
	for _, raw := range rawTags {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		norm := normalizeDriveTagToken(trimmed)
		if norm == "" {
			return nil, ListDriveItemsOutput{}, mapDriveToolError(drive.ErrInvalidTag)
		}
		anyTags = append(anyTags, norm)
	}
	if rawQuery != "" {
		if containsDisallowedDriveScopeToken(rawQuery) {
			return nil, ListDriveItemsOutput{}, NewToolInputError("list_drive_items only lists active visible Drive items (trash and hidden filters are not supported)")
		}
		queryParts = append(queryParts, rawQuery)
	}
	if view == "starred" {
		queryParts = append(queryParts, "is:starred")
	}

	searchSort := "name"
	switch sortBy {
	case "":
		if view == "recent" {
			searchSort = "newest"
		}
	case "name":
		searchSort = "name"
	case "modified", "newest":
		if order == "asc" {
			searchSort = "oldest"
		} else {
			searchSort = "newest"
		}
	case "oldest":
		searchSort = "oldest"
	case "size":
		searchSort = "size"
	case "relevance":
		searchSort = "relevance"
	default:
		return nil, ListDriveItemsOutput{}, NewToolInputError("sort must be one of: name, modified, size, relevance")
	}

	typeFilter := ""
	if foldersOnly {
		typeFilter = "folder"
	} else if view == "recent" {
		typeFilter = "file"
	}

	res, err := svc.Search(ctx, workspaceID, drive.SearchOptions{
		Query:              strings.Join(queryParts, " "),
		Tags:               anyTags,
		Type:               typeFilter,
		FolderID:           parentID,
		ExcludeNoteFolders: true,
		Sort:               searchSort,
		Cursor:             cursor,
		Limit:              limit,
		SkipSemantic:       true,
	})
	if err != nil {
		return nil, ListDriveItemsOutput{}, mapDriveToolError(err)
	}

	items := make([]MCPDriveItem, 0, len(res.Items))
	for _, hit := range res.Items {
		tags := hit.Tags
		if tags == nil {
			tags = []string{}
		}
		items = append(items, MCPDriveItem{
			ID:         hit.ID,
			ParentID:   hit.ParentID,
			Name:       hit.Name,
			Kind:       hit.Kind,
			Path:       hit.Path,
			SizeBytes:  hit.SizeBytes,
			ModifiedAt: hit.ModifiedAt,
			Starred:    hit.Starred,
			Tags:       tags,
		})
	}

	out := ListDriveItemsOutput{
		Items:       items,
		Breadcrumbs: []MCPDriveBreadcrumb{},
		HasMore:     res.HasMore,
	}
	if res.NextCursor != nil {
		out.NextCursor = *res.NextCursor
	}
	if raw, merr := json.Marshal(out); merr == nil {
		out.TotalBytes = len(raw)
		out.ReturnedBytes = len(raw)
	}
	return nil, out, nil
}

func handleReadDriveFile(ctx context.Context, deps Dependencies, in ReadDriveFileInput) (*sdkmcp.CallToolResult, ReadDriveFileOutput, error) {
	svc, principal, err := requireMCPDrive(ctx, deps)
	if err != nil {
		return nil, ReadDriveFileOutput{}, err
	}
	itemID := strings.TrimSpace(in.ID)
	if itemID == "" {
		return nil, ReadDriveFileOutput{}, NewToolInputError("id is required")
	}
	if in.Offset < 0 {
		return nil, ReadDriveFileOutput{}, NewToolInputError("offset must be non-negative")
	}
	if in.MaxBytes < 0 {
		return nil, ReadDriveFileOutput{}, NewToolInputError("max_bytes must be non-negative")
	}

	item, err := svc.Get(ctx, principal.WorkspaceID, itemID)
	if err != nil {
		return nil, ReadDriveFileOutput{}, mapDriveToolError(err)
	}
	// Strict Notes/ isolation: Drive tools never read files inside Notes/.
	if item.Kind != "file" || drive.IsNoteFolderPath(item.Path) {
		return nil, ReadDriveFileOutput{}, NewToolInputError("item not found")
	}

	if strings.EqualFold(path.Ext(item.Name), ".pdf") {
		pdfRes, perr := svc.ReadIndexedPDFText(ctx, principal.WorkspaceID, itemID, drive.PDFTextOptions{
			ExcludeNoteFolders: true,
		})
		if perr != nil {
			return nil, ReadDriveFileOutput{}, mapDriveToolError(perr)
		}
		out := baseReadDriveFileOutput(pdfRes.Item)
		out.ContentKind = "pdf_text"
		out.TextStatus = string(pdfRes.Status)
		out.TextMessage = pdfRes.Message
		if pdfRes.Status == drive.PDFTextReady {
			chunk, actualOffset, nextOffset, truncMeta := sliceUTF8WithOffset(pdfRes.Text, in.Offset, in.MaxBytes)
			wrapped := WrapUntrustedText("drive_file", chunk)
			out.Content = &wrapped
			out.Offset = actualOffset
			out.NextOffset = nextOffset
			out.Truncated = truncMeta.Truncated
			out.TotalBytes = truncMeta.TotalBytes
			out.ReturnedBytes = truncMeta.ReturnedBytes
		}
		return nil, out, nil
	}

	if isKnownBinaryDriveFile(item.Name) {
		out := baseReadDriveFileOutput(item)
		out.ContentKind = "binary"
		out.TextStatus = "binary"
		out.TextMessage = "binary file: metadata only; text content is not returned"
		return nil, out, nil
	}

	content, err := svc.OpenContent(ctx, principal.WorkspaceID, itemID)
	if err != nil {
		return nil, ReadDriveFileOutput{}, mapDriveToolError(err)
	}
	defer func() { _ = content.Reader.Close() }()

	if drive.IsNoteFolderPath(content.Path) {
		return nil, ReadDriveFileOutput{}, NewToolInputError("item not found")
	}

	out := baseReadDriveFileOutput(item)
	out.ETag = content.ETag
	out.SizeBytes = content.Size
	if !content.ModifiedAt.IsZero() {
		mod := content.ModifiedAt.UTC()
		out.ModifiedAt = &mod
	}

	maxBytes := in.MaxBytes
	if maxBytes == 0 {
		maxBytes = DefaultTextCapBytes
	}
	if maxBytes > MaxChunkBytes {
		maxBytes = MaxChunkBytes
	}

	if content.Size <= 0 {
		wrapped := WrapUntrustedText("drive_file", "")
		out.ContentKind = "text"
		out.TextStatus = "ready"
		out.Content = &wrapped
		return nil, out, nil
	}

	chunk, actualOffset, nextOffset, isBinary, err := readUTF8ChunkFromSeeker(content.Reader, content.Size, in.Offset, maxBytes)
	if err != nil {
		return nil, ReadDriveFileOutput{}, mapDriveToolError(err)
	}
	if isBinary {
		out.ContentKind = "binary"
		out.TextStatus = "binary"
		out.TextMessage = "binary file: metadata only; text content is not returned"
		return nil, out, nil
	}

	wrapped := WrapUntrustedText("drive_file", chunk)
	out.ContentKind = "text"
	out.TextStatus = "ready"
	out.Content = &wrapped
	out.Offset = actualOffset
	out.NextOffset = nextOffset
	out.TotalBytes = int(content.Size)
	out.ReturnedBytes = len(chunk)
	out.Truncated = actualOffset > 0 || int64(actualOffset+len(chunk)) < content.Size
	return nil, out, nil
}

func handleCreateDriveFolder(ctx context.Context, deps Dependencies, in CreateDriveFolderInput) (*sdkmcp.CallToolResult, DriveItemWriteOutput, error) {
	svc, principal, err := requireMCPDrive(ctx, deps)
	if err != nil {
		return nil, DriveItemWriteOutput{}, err
	}
	name := strings.TrimSpace(in.Name)
	if name == "" {
		return nil, DriveItemWriteOutput{}, NewToolInputError("name is required")
	}
	parentID := strings.TrimSpace(in.ParentID)
	if parentID == "" && strings.EqualFold(name, "Notes") {
		return nil, DriveItemWriteOutput{}, mapDriveToolError(drive.ErrProtectedNotes)
	}
	if err := validateOptionalDriveTags(in.Tags); err != nil {
		return nil, DriveItemWriteOutput{}, err
	}
	authorize, err := mcpAuthorizeMutationFunc(deps, principal)
	if err != nil {
		return nil, DriveItemWriteOutput{}, err
	}

	writeCtx := drive.WithShareLinkWriteWall(ctx)
	var created drive.Item
	if err := svc.WriteFolderCreation(writeCtx, principal.WorkspaceID, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := authorize(ctx, q); err != nil {
			return err
		}
		if parentID != "" {
			if err := requireDriveFolderOutsideNotesTx(ctx, q, principal.WorkspaceID, parentID); err != nil {
				return err
			}
		}
		item, _, err := svc.CreateFolderTx(ctx, q, principal.WorkspaceID, parentID, name, false)
		if err != nil {
			return err
		}
		created = item
		return nil
	}); err != nil {
		return nil, DriveItemWriteOutput{}, mapDriveToolError(err)
	}

	tags, explicitTags, contentTags := driveNonNilStrings(created.Tags), driveNonNilStrings(created.ExplicitTags), driveNonNilStrings(created.ContentTags)
	if len(in.Tags) > 0 {
		tagRes, terr := svc.SetItemTags(writeCtx, principal.WorkspaceID, created.ID, in.Tags, false, authorize)
		if terr != nil {
			if deps.Logger != nil {
				logging.WithSubsystem(deps.Logger, "mcp").WarnContext(ctx, "create_drive_folder succeeded but applying tags failed",
					"request_id", logging.RequestIDFromContext(ctx),
					"item_id", created.ID,
					"error", terr,
				)
			}
			return nil, DriveItemWriteOutput{}, NewToolInputErrorf("folder created (id=%s) but failed to apply tags: %s", created.ID, safeErrorSummary(terr))
		}
		tags = driveNonNilStrings(tagRes.Tags)
		explicitTags = driveNonNilStrings(tagRes.ExplicitTags)
		contentTags = driveNonNilStrings(tagRes.ContentTags)
	}

	return nil, DriveItemWriteOutput{
		ID:           created.ID,
		ParentID:     created.ParentID,
		Name:         created.Name,
		Kind:         created.Kind,
		Path:         created.Path,
		SizeBytes:    created.SizeBytes,
		ModifiedAt:   created.ModifiedAt,
		Tags:         tags,
		ExplicitTags: explicitTags,
		ContentTags:  contentTags,
	}, nil
}

func handleCreateDriveTextFile(ctx context.Context, deps Dependencies, in CreateDriveTextFileInput) (*sdkmcp.CallToolResult, DriveFileWriteOutput, error) {
	svc, principal, err := requireMCPDrive(ctx, deps)
	if err != nil {
		return nil, DriveFileWriteOutput{}, err
	}
	if deps.Store == nil || deps.Store() == nil {
		return nil, DriveFileWriteOutput{}, drive.ErrUnavailable
	}
	name := strings.TrimSpace(in.Name)
	if name == "" {
		return nil, DriveFileWriteOutput{}, NewToolInputError("name is required")
	}
	if !utf8.ValidString(in.Content) {
		return nil, DriveFileWriteOutput{}, NewToolInputError("content must be valid UTF-8")
	}
	if len(in.Content) > MaxChunkBytes {
		return nil, DriveFileWriteOutput{}, NewToolInputErrorf("content exceeds maximum size of %d bytes (256 KiB)", MaxChunkBytes)
	}
	parentID := strings.TrimSpace(in.ParentID)
	if parentID == "" && strings.EqualFold(name, "Notes") {
		return nil, DriveFileWriteOutput{}, mapDriveToolError(drive.ErrProtectedNotes)
	}
	if err := validateOptionalDriveTags(in.Tags); err != nil {
		return nil, DriveFileWriteOutput{}, err
	}
	authorize, err := mcpAuthorizeMutationFunc(deps, principal)
	if err != nil {
		return nil, DriveFileWriteOutput{}, err
	}

	store := deps.Store()
	writeCtx := drive.WithShareLinkWriteWall(ctx)
	res, err := svc.CommitFile(writeCtx, principal.WorkspaceID, parentID, name, strings.NewReader(in.Content), drive.FileCommitOptions{
		Before: func(ctx context.Context) (*drive.UploadResult, error) {
			if err := store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				if err := authorize(ctx, q); err != nil {
					return err
				}
				if parentID != "" {
					return requireDriveFolderOutsideNotesTx(ctx, q, principal.WorkspaceID, parentID)
				}
				return nil
			}); err != nil {
				return nil, err
			}
			return nil, nil
		},
		Remember: func(ctx context.Context, q *sqlcgen.Queries, _ drive.UploadResult) error {
			return authorize(ctx, q)
		},
	})
	if err != nil {
		return nil, DriveFileWriteOutput{}, mapDriveToolError(err)
	}

	tags, explicitTags, contentTags := driveNonNilStrings(res.Tags), driveNonNilStrings(res.ExplicitTags), driveNonNilStrings(res.ContentTags)
	if len(in.Tags) > 0 {
		tagRes, terr := svc.SetItemTags(writeCtx, principal.WorkspaceID, res.ID, in.Tags, false, authorize)
		if terr != nil {
			if deps.Logger != nil {
				logging.WithSubsystem(deps.Logger, "mcp").WarnContext(ctx, "create_drive_text_file succeeded but applying tags failed",
					"request_id", logging.RequestIDFromContext(ctx),
					"item_id", res.ID,
					"error", terr,
				)
			}
			return nil, DriveFileWriteOutput{}, NewToolInputErrorf("file created (id=%s) but failed to apply tags: %s", res.ID, safeErrorSummary(terr))
		}
		tags = driveNonNilStrings(tagRes.Tags)
		explicitTags = driveNonNilStrings(tagRes.ExplicitTags)
		contentTags = driveNonNilStrings(tagRes.ContentTags)
	}

	return nil, DriveFileWriteOutput{
		ID:           res.ID,
		ParentID:     res.ParentID,
		Name:         res.Name,
		Kind:         res.Kind,
		Path:         res.Path,
		SizeBytes:    res.SizeBytes,
		ModifiedAt:   res.ModifiedAt,
		ETag:         res.ETag,
		Tags:         tags,
		ExplicitTags: explicitTags,
		ContentTags:  contentTags,
	}, nil
}

func handleSetDriveItemTags(ctx context.Context, deps Dependencies, in SetDriveItemTagsInput) (*sdkmcp.CallToolResult, SetDriveItemTagsOutput, error) {
	svc, principal, err := requireMCPDrive(ctx, deps)
	if err != nil {
		return nil, SetDriveItemTagsOutput{}, err
	}
	itemID := strings.TrimSpace(in.ID)
	if itemID == "" {
		return nil, SetDriveItemTagsOutput{}, NewToolInputError("id is required")
	}
	authorize, err := mcpAuthorizeMutationFunc(deps, principal)
	if err != nil {
		return nil, SetDriveItemTagsOutput{}, err
	}

	writeCtx := drive.WithShareLinkWriteWall(ctx)
	res, err := svc.SetItemTags(writeCtx, principal.WorkspaceID, itemID, in.Tags, false, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := authorize(ctx, q); err != nil {
			return err
		}
		return requireDriveItemOutsideNotesTx(ctx, q, principal.WorkspaceID, itemID)
	})
	if err != nil {
		return nil, SetDriveItemTagsOutput{}, mapDriveToolError(err)
	}
	return nil, SetDriveItemTagsOutput{
		ID:           itemID,
		Tags:         driveNonNilStrings(res.Tags),
		ExplicitTags: driveNonNilStrings(res.ExplicitTags),
		ContentTags:  driveNonNilStrings(res.ContentTags),
	}, nil
}

func handleMoveOrRenameDriveItem(ctx context.Context, deps Dependencies, in MoveOrRenameDriveItemInput) (*sdkmcp.CallToolResult, MoveOrRenameDriveItemOutput, error) {
	svc, principal, err := requireMCPDrive(ctx, deps)
	if err != nil {
		return nil, MoveOrRenameDriveItemOutput{}, err
	}
	if deps.Store == nil || deps.Store() == nil {
		return nil, MoveOrRenameDriveItemOutput{}, drive.ErrUnavailable
	}
	itemID := strings.TrimSpace(in.ID)
	if itemID == "" {
		return nil, MoveOrRenameDriveItemOutput{}, NewToolInputError("id is required")
	}
	if in.NewName == nil && in.DestinationParentID == nil {
		return nil, MoveOrRenameDriveItemOutput{}, NewToolInputError("provide new_name, destination_parent_id, or both")
	}
	var newName string
	if in.NewName != nil {
		newName = strings.TrimSpace(*in.NewName)
		if newName == "" {
			return nil, MoveOrRenameDriveItemOutput{}, NewToolInputError("new_name must not be empty when provided")
		}
	}
	var destParentID string
	hasDest := in.DestinationParentID != nil
	if hasDest {
		destParentID = strings.TrimSpace(*in.DestinationParentID)
	}

	authorize, err := mcpAuthorizeMutationFunc(deps, principal)
	if err != nil {
		return nil, MoveOrRenameDriveItemOutput{}, err
	}

	var (
		sourceRow sqlcgen.DriveItem
		isS3      bool
	)
	if err := deps.Store().ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := authorize(ctx, q); err != nil {
			return err
		}
		if _, err := id.Parse(id.PrefixItem, itemID); err != nil {
			return drive.ErrNotFound
		}
		row, err := q.GetVisibleDriveItem(ctx, sqlcgen.GetVisibleDriveItemParams{
			WorkspaceID: principal.WorkspaceID,
			ID:          itemID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return drive.ErrNotFound
		}
		if err != nil {
			return err
		}
		if drive.IsNoteFolderPath(row.RelPath) {
			return drive.ErrNotFound
		}
		sourceRow = row

		if hasDest && destParentID != "" {
			if err := requireDriveFolderOutsideNotesTx(ctx, q, principal.WorkspaceID, destParentID); err != nil {
				return err
			}
		}
		if binding, berr := q.GetDriveStorageBinding(ctx, principal.WorkspaceID); berr == nil {
			isS3 = binding.LocalRootInode == drive.StorageBackendS3
		}
		return nil
	}); err != nil {
		return nil, MoveOrRenameDriveItemOutput{}, mapDriveToolError(err)
	}

	wantMove := hasDest && destParentID != sourceRow.ParentID
	wantRename := in.NewName != nil && newName != sourceRow.Name

	targetParentID := sourceRow.ParentID
	if hasDest {
		targetParentID = destParentID
	}
	targetName := sourceRow.Name
	if in.NewName != nil {
		targetName = newName
	}
	if targetParentID == "" && strings.EqualFold(targetName, "Notes") {
		return nil, MoveOrRenameDriveItemOutput{}, mapDriveToolError(drive.ErrProtectedNotes)
	}

	if wantMove && wantRename && isS3 {
		return nil, MoveOrRenameDriveItemOutput{}, NewToolInputError("moving and renaming in a single call is not supported on S3 storage; move the item first, wait for the queued job to finish, then rename it")
	}

	writeCtx := drive.WithShareLinkWriteWall(ctx)

	switch {
	case !wantMove && !wantRename:
		// Even on a same-name rename, enforce the Share Link write wall on local storage
		// and return the current item cleanly on S3 without queueing a no-op job.
		if !isS3 {
			outcome, rerr := svc.Rename(writeCtx, principal.WorkspaceID, itemID, sourceRow.Name)
			if rerr != nil {
				return nil, MoveOrRenameDriveItemOutput{}, mapDriveToolError(rerr)
			}
			shaped := shapeMCPDriveItem(outcome.Immediate.Item)
			return nil, MoveOrRenameDriveItemOutput{Status: "completed", Item: &shaped}, nil
		}
		item, gerr := svc.Get(ctx, principal.WorkspaceID, itemID)
		if gerr != nil {
			return nil, MoveOrRenameDriveItemOutput{}, mapDriveToolError(gerr)
		}
		shaped := shapeMCPDriveItem(item)
		return nil, MoveOrRenameDriveItemOutput{Status: "completed", Item: &shaped}, nil

	case wantRename && !wantMove:
		outcome, rerr := svc.Rename(writeCtx, principal.WorkspaceID, itemID, newName)
		if rerr != nil {
			return nil, MoveOrRenameDriveItemOutput{}, mapDriveToolError(rerr)
		}
		if outcome.Queued() {
			return nil, MoveOrRenameDriveItemOutput{
				Status: "queued",
				JobID:  outcome.JobID,
			}, nil
		}
		shaped := shapeMCPDriveItem(outcome.Immediate.Item)
		return nil, MoveOrRenameDriveItemOutput{
			Status: "completed",
			Item:   &shaped,
		}, nil

	case wantMove && !wantRename:
		outcome, terr := svc.Transfer(writeCtx, principal.WorkspaceID, destParentID, []string{itemID}, false)
		if terr != nil {
			return nil, MoveOrRenameDriveItemOutput{}, mapDriveToolError(terr)
		}
		if outcome.Queued() {
			return nil, MoveOrRenameDriveItemOutput{
				Status: "queued",
				JobID:  outcome.JobID,
			}, nil
		}
		var moved drive.Item
		if len(outcome.Immediate.Items) > 0 {
			moved = outcome.Immediate.Items[0]
		}
		shaped := shapeMCPDriveItem(moved)
		return nil, MoveOrRenameDriveItemOutput{
			Status: "completed",
			Item:   &shaped,
		}, nil

	default:
		// Both move and rename on local storage: move first, then rename.
		// If rename fails (e.g. invalid name or collision), best-effort move back.
		moveOutcome, terr := svc.Transfer(writeCtx, principal.WorkspaceID, destParentID, []string{itemID}, false)
		if terr != nil {
			return nil, MoveOrRenameDriveItemOutput{}, mapDriveToolError(terr)
		}
		if moveOutcome.Queued() {
			return nil, MoveOrRenameDriveItemOutput{
				Status: "queued",
				JobID:  moveOutcome.JobID,
			}, nil
		}
		renameOutcome, rerr := svc.Rename(writeCtx, principal.WorkspaceID, itemID, newName)
		if rerr != nil {
			if _, rbErr := svc.Transfer(writeCtx, principal.WorkspaceID, sourceRow.ParentID, []string{itemID}, false); rbErr != nil {
				if deps.Logger != nil {
					logging.WithSubsystem(deps.Logger, "mcp").WarnContext(ctx, "move_or_rename_drive_item rollback failed after rename error",
						"request_id", logging.RequestIDFromContext(ctx),
						"item_id", itemID,
						"rename_error", rerr,
						"rollback_error", rbErr,
					)
				}
				return nil, MoveOrRenameDriveItemOutput{}, NewToolInputErrorf("item was moved to destination folder, rename failed (%s), and automatic rollback failed; item remains at its new parent", safeErrorSummary(rerr))
			}
			return nil, MoveOrRenameDriveItemOutput{}, mapDriveToolError(rerr)
		}
		if renameOutcome.Queued() {
			return nil, MoveOrRenameDriveItemOutput{
				Status: "queued",
				JobID:  renameOutcome.JobID,
			}, nil
		}
		shaped := shapeMCPDriveItem(renameOutcome.Immediate.Item)
		return nil, MoveOrRenameDriveItemOutput{
			Status: "completed",
			Item:   &shaped,
		}, nil
	}
}

func handleTrashDriveItem(ctx context.Context, deps Dependencies, in TrashDriveItemInput) (*sdkmcp.CallToolResult, TrashItemOutput, error) {
	svc, principal, err := requireMCPDrive(ctx, deps)
	if err != nil {
		return nil, TrashItemOutput{}, err
	}
	if deps.Store == nil || deps.Store() == nil {
		return nil, TrashItemOutput{}, drive.ErrUnavailable
	}
	itemID := strings.TrimSpace(in.ID)
	if itemID == "" {
		return nil, TrashItemOutput{}, NewToolInputError("id is required")
	}
	authorize, err := mcpAuthorizeMutationFunc(deps, principal)
	if err != nil {
		return nil, TrashItemOutput{}, err
	}

	if err := deps.Store().ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := authorize(ctx, q); err != nil {
			return err
		}
		return requireDriveItemOutsideNotesTx(ctx, q, principal.WorkspaceID, itemID)
	}); err != nil {
		return nil, TrashItemOutput{}, mapDriveToolError(err)
	}

	outcome, err := svc.Trash(drive.WithShareLinkWriteWall(ctx), principal.WorkspaceID, []string{itemID})
	if err != nil {
		return nil, TrashItemOutput{}, mapDriveToolError(err)
	}
	if outcome.Queued() {
		return nil, TrashItemOutput{
			Status: "queued",
			ID:     itemID,
			JobID:  outcome.JobID,
		}, nil
	}
	return nil, TrashItemOutput{
		Status: "trashed",
		ID:     itemID,
	}, nil
}

func requireDriveItemOutsideNotesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, itemID string) error {
	if _, err := id.Parse(id.PrefixItem, itemID); err != nil {
		return drive.ErrNotFound
	}
	row, err := q.GetVisibleDriveItem(ctx, sqlcgen.GetVisibleDriveItemParams{
		WorkspaceID: workspaceID,
		ID:          itemID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return drive.ErrNotFound
	}
	if err != nil {
		return err
	}
	if drive.IsNoteFolderPath(row.RelPath) {
		return drive.ErrNotFound
	}
	return nil
}

func requireDriveFolderOutsideNotesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, folderID string) error {
	if _, err := id.Parse(id.PrefixItem, folderID); err != nil {
		return drive.ErrNotFound
	}
	row, err := q.GetVisibleDriveItem(ctx, sqlcgen.GetVisibleDriveItemParams{
		WorkspaceID: workspaceID,
		ID:          folderID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return drive.ErrNotFound
	}
	if err != nil {
		return err
	}
	if row.Kind != "folder" || drive.IsNoteFolderPath(row.RelPath) {
		return drive.ErrNotFound
	}
	return nil
}

func shapeMCPDriveItem(item drive.Item) MCPDriveItem {
	return MCPDriveItem{
		ID:            item.ID,
		ParentID:      item.ParentID,
		Name:          item.Name,
		Kind:          item.Kind,
		Path:          item.Path,
		SizeBytes:     item.SizeBytes,
		ModifiedAt:    item.ModifiedAt,
		Starred:       item.Starred,
		Tags:          driveNonNilStrings(item.Tags),
		ItemCount:     item.ItemCount,
		HasSubfolders: item.HasSubfolders,
	}
}

func baseReadDriveFileOutput(item drive.Item) ReadDriveFileOutput {
	return ReadDriveFileOutput{
		ID:           item.ID,
		ParentID:     item.ParentID,
		Name:         item.Name,
		Kind:         item.Kind,
		Path:         item.Path,
		SizeBytes:    item.SizeBytes,
		ModifiedAt:   item.ModifiedAt,
		Starred:      item.Starred,
		Tags:         driveNonNilStrings(item.Tags),
		ExplicitTags: driveNonNilStrings(item.ExplicitTags),
		ContentTags:  driveNonNilStrings(item.ContentTags),
	}
}

func driveNonNilStrings(in []string) []string {
	if in == nil {
		return []string{}
	}
	return in
}

func safeErrorSummary(err error) string {
	mapped := mapDriveToolError(err)
	var inputErr ToolInputError
	if errors.As(mapped, &inputErr) {
		return inputErr.Error()
	}
	return "internal error"
}

func validateOptionalDriveTags(tags []string) error {
	if len(tags) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(tags))
	for _, raw := range tags {
		norm := notemeta.NormalizeTag(raw)
		if norm == "" {
			return mapDriveToolError(drive.ErrInvalidTag)
		}
		seen[norm] = struct{}{}
	}
	if len(seen) > drive.MaxDriveExplicitTags {
		return mapDriveToolError(drive.ErrTooManyTags)
	}
	return nil
}

func normalizeDriveTagToken(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) >= 4 && strings.EqualFold(trimmed[:4], "tag:") {
		trimmed = strings.TrimSpace(trimmed[4:])
		trimmed = strings.Trim(trimmed, `"`)
	}
	return notemeta.NormalizeTag(trimmed)
}

func parseDriveTagInput(raw string) (singleTag string, queryExpr string, err error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", "", nil
	}
	if strings.ContainsAny(trimmed, " \t\r\n") || strings.HasPrefix(trimmed, "-") {
		if containsDisallowedDriveScopeToken(trimmed) {
			return "", "", NewToolInputError("list_drive_items only lists active visible Drive items (trash and hidden filters are not supported)")
		}
		return "", trimmed, nil
	}
	norm := normalizeDriveTagToken(trimmed)
	if norm == "" {
		return "", "", mapDriveToolError(drive.ErrInvalidTag)
	}
	return norm, "", nil
}

func containsDisallowedDriveScopeToken(query string) bool {
	for _, tok := range strings.Fields(query) {
		lower := strings.ToLower(strings.TrimLeft(tok, "-"))
		switch lower {
		case "in:trash", "is:trash", "include:trash", "in:hidden", "is:hidden", "include:hidden":
			return true
		}
	}
	return false
}

var knownBinaryDriveExtensions = map[string]struct{}{
	// Raster images (SVG is UTF-8 XML text)
	"jpg": {}, "jpeg": {}, "png": {}, "gif": {}, "webp": {}, "avif": {}, "bmp": {},
	"ico": {}, "tif": {}, "tiff": {}, "heic": {}, "heif": {}, "jxl": {}, "raw": {},
	"dng": {}, "cr2": {}, "nef": {}, "arw": {}, "psd": {},
	// Video
	"mp4": {}, "m4v": {}, "mov": {}, "webm": {}, "mkv": {}, "avi": {}, "wmv": {},
	"flv": {}, "ogv": {}, "3gp": {}, "mts": {},
	// Audio
	"mp3": {}, "m4a": {}, "aac": {}, "ogg": {}, "oga": {}, "opus": {}, "wav": {},
	"flac": {}, "aiff": {}, "aif": {}, "wma": {}, "mid": {}, "midi": {},
	// Binary documents / spreadsheets / presentations
	"doc": {}, "docx": {}, "odt": {}, "pages": {}, "epub": {},
	"xls": {}, "xlsx": {}, "ods": {}, "numbers": {},
	"ppt": {}, "pptx": {}, "odp": {}, "key": {},
	// Archives
	"zip": {}, "tar": {}, "gz": {}, "tgz": {}, "bz2": {}, "xz": {}, "7z": {}, "rar": {}, "zst": {},
	// Executables / databases / fonts
	"exe": {}, "dll": {}, "so": {}, "dylib": {}, "wasm": {}, "bin": {}, "dmg": {}, "iso": {},
	"sqlite": {}, "sqlite3": {}, "db": {}, "pyc": {}, "class": {}, "jar": {},
	"ttf": {}, "otf": {}, "woff": {}, "woff2": {},
}

func isKnownBinaryDriveFile(name string) bool {
	ext := strings.ToLower(strings.TrimPrefix(path.Ext(name), "."))
	if ext == "" {
		return false
	}
	_, ok := knownBinaryDriveExtensions[ext]
	return ok
}

// isLikelyBinaryBuffer checks whether buf contains NUL bytes or invalid UTF-8.
// When hasMore is true, up to 3 trailing incomplete UTF-8 continuation bytes
// at the read boundary are trimmed before checking utf8.Valid.
func isLikelyBinaryBuffer(buf []byte, hasMore bool) bool {
	if len(buf) == 0 {
		return false
	}
	if bytes.IndexByte(buf, 0) >= 0 {
		return true
	}
	check := buf
	if hasMore {
		check = trimTrailingIncompleteUTF8(check)
	}
	return !utf8.Valid(check)
}

func trimTrailingIncompleteUTF8(buf []byte) []byte {
	// Trim up to 3 bytes if the slice ends in the middle of a multi-byte UTF-8 rune.
	for trim := 0; trim < 4 && len(buf) > 0; trim++ {
		if utf8.Valid(buf) {
			return buf
		}
		last := buf[len(buf)-1]
		if utf8.RuneStart(last) && last >= 0x80 {
			return buf[:len(buf)-1]
		}
		if (last & 0xC0) == 0x80 {
			buf = buf[:len(buf)-1]
			continue
		}
		break
	}
	return buf
}

// readUTF8ChunkFromSeeker sniffs for binary data and reads one UTF-8-safe byte
// window starting at offset (up to maxBytes bytes) without loading large files
// into memory.
func readUTF8ChunkFromSeeker(r io.ReadSeeker, size int64, offset, maxBytes int) (chunk string, actualOffset int, nextOffset *int, isBinary bool, err error) {
	if offset == 0 {
		readLen := int64(maxBytes + 4)
		if readLen < driveBinarySniffBytes {
			readLen = driveBinarySniffBytes
		}
		if readLen > size {
			readLen = size
		}
		buf := make([]byte, readLen)
		n, rerr := io.ReadFull(r, buf)
		if rerr != nil && !errors.Is(rerr, io.EOF) && !errors.Is(rerr, io.ErrUnexpectedEOF) {
			return "", 0, nil, false, rerr
		}
		buf = buf[:n]
		hasMore := int64(n) < size
		sniffLen := min(len(buf), driveBinarySniffBytes)
		if isLikelyBinaryBuffer(buf[:sniffLen], int64(sniffLen) < size) {
			return "", 0, nil, true, nil
		}
		end := min(len(buf), maxBytes)
		for end > 0 && end < len(buf) && !utf8.RuneStart(buf[end]) {
			end--
		}
		if end == len(buf) && hasMore {
			trimmed := trimTrailingIncompleteUTF8(buf[:end])
			end = len(trimmed)
		}
		selected := buf[:end]
		if bytes.IndexByte(selected, 0) >= 0 || !utf8.Valid(selected) {
			return "", 0, nil, true, nil
		}
		if int64(end) < size {
			next := end
			nextOffset = &next
		}
		return string(selected), 0, nextOffset, false, nil
	}

	// Non-zero offset: sniff the beginning first to detect binary files reliably.
	sniffLen := min(size, int64(driveBinarySniffBytes))
	sniff := make([]byte, sniffLen)
	n, rerr := io.ReadFull(r, sniff)
	if rerr != nil && !errors.Is(rerr, io.EOF) && !errors.Is(rerr, io.ErrUnexpectedEOF) {
		return "", 0, nil, false, rerr
	}
	sniff = sniff[:n]
	if isLikelyBinaryBuffer(sniff, int64(n) < size) {
		return "", 0, nil, true, nil
	}

	if int64(offset) >= size {
		return "", int(size), nil, false, nil
	}

	if _, serr := r.Seek(int64(offset), io.SeekStart); serr != nil {
		return "", 0, nil, false, serr
	}
	remaining := size - int64(offset)
	readLen := min(remaining, int64(maxBytes+8))
	buf := make([]byte, readLen)
	n, rerr = io.ReadFull(r, buf)
	if rerr != nil && !errors.Is(rerr, io.EOF) && !errors.Is(rerr, io.ErrUnexpectedEOF) {
		return "", 0, nil, false, rerr
	}
	buf = buf[:n]

	// Advance past up to 3 UTF-8 continuation bytes if offset landed mid-rune.
	skip := 0
	for skip < len(buf) && skip < 4 && !utf8.RuneStart(buf[skip]) {
		skip++
	}
	actualOffset = offset + skip
	buf = buf[skip:]
	if len(buf) == 0 {
		return "", actualOffset, nil, false, nil
	}

	hasMore := int64(actualOffset+len(buf)) < size
	end := min(len(buf), maxBytes)
	for end > 0 && end < len(buf) && !utf8.RuneStart(buf[end]) {
		end--
	}
	if end == len(buf) && hasMore {
		trimmed := trimTrailingIncompleteUTF8(buf[:end])
		end = len(trimmed)
	}
	selected := buf[:end]
	if bytes.IndexByte(selected, 0) >= 0 || !utf8.Valid(selected) {
		return "", 0, nil, true, nil
	}
	if int64(actualOffset+end) < size {
		next := actualOffset + end
		nextOffset = &next
	}
	return string(selected), actualOffset, nextOffset, false, nil
}

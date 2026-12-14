package mcp

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"path"
	"strings"
	"time"
	"unicode/utf8"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const (
	maxNoteFoldersTraversal = 200
	maxAppendRetries        = 3
	maxNotePreviewBytes     = 1024
)

func init() {
	registerToolSet(registerNotesTools)
}

func registerNotesTools(r *ToolRegistrar) {
	deps := r.Deps()

	AddTool(r, ToolSpec{
		Name: "list_note_folders",
		App:  "notes",
		Tier: "read",
	}, &sdkmcp.Tool{
		Name:        "list_note_folders",
		Title:       "List Note Folders",
		Description: "List the Workspace's protected Notes/ folder and any subfolders inside it, along with per-folder Markdown note counts and the total pinned note count.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "List Note Folders",
			ReadOnlyHint:    true,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  true,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in ListNoteFoldersInput) (*sdkmcp.CallToolResult, ListNoteFoldersOutput, error) {
		return handleListNoteFolders(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "list_notes",
		App:  "notes",
		Tier: "read",
	}, &sdkmcp.Tool{
		Name:        "list_notes",
		Title:       "List Notes",
		Description: "List Markdown notes strictly inside the Workspace's Notes/ tree with optional folder, tag, pinned, sort, preview, and cursor pagination options.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "List Notes",
			ReadOnlyHint:    true,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  true,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in ListNotesInput) (*sdkmcp.CallToolResult, ListNotesOutput, error) {
		return handleListNotes(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "get_note",
		App:  "notes",
		Tier: "read",
	}, &sdkmcp.Tool{
		Name:        "get_note",
		Title:       "Get Note",
		Description: "Read a Markdown note strictly inside Notes/, returning its ETag, tags, backlinks and outgoing links, and chunked UTF-8 content (default 64 KiB, max 256 KiB per call via offset and max_bytes).",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Get Note",
			ReadOnlyHint:    true,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  true,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in GetNoteInput) (*sdkmcp.CallToolResult, GetNoteOutput, error) {
		return handleGetNote(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "get_scratchpad",
		App:  "notes",
		Tier: "read",
	}, &sdkmcp.Tool{
		Name:        "get_scratchpad",
		Title:       "Get Scratchpad",
		Description: "Read the Workspace's private Markdown Scratchpad and its current strong ETag, with optional UTF-8 chunking via offset and max_bytes (default 64 KiB, max 256 KiB).",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Get Scratchpad",
			ReadOnlyHint:    true,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  true,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in GetScratchpadInput) (*sdkmcp.CallToolResult, GetScratchpadOutput, error) {
		return handleGetScratchpad(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "create_note",
		App:  "notes",
		Tier: "write",
	}, &sdkmcp.Tool{
		Name:        "create_note",
		Title:       "Create Note",
		Description: "Create a new Markdown note strictly inside the Workspace's Notes/ folder (or a subfolder within Notes/). Blocked if the destination folder is covered by an active Share Link.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Create Note",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  false,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in CreateNoteInput) (*sdkmcp.CallToolResult, NoteWriteOutput, error) {
		return handleCreateNote(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "update_note",
		App:  "notes",
		Tier: "write",
	}, &sdkmcp.Tool{
		Name:        "update_note",
		Title:       "Update Note",
		Description: "Replace the full UTF-8 Markdown content of a note inside Notes/, guarded by its required strong etag. Blocked if the note or an ancestor folder is covered by an active Share Link.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Update Note",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  true,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in UpdateNoteInput) (*sdkmcp.CallToolResult, NoteWriteOutput, error) {
		return handleUpdateNote(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "append_to_note",
		App:  "notes",
		Tier: "write",
	}, &sdkmcp.Tool{
		Name:        "append_to_note",
		Title:       "Append to Note",
		Description: "Append UTF-8 Markdown text to an existing note inside Notes/ using optimistic ETag concurrency. Blocked if the note or an ancestor folder is covered by an active Share Link.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Append to Note",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  false,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in AppendToNoteInput) (*sdkmcp.CallToolResult, NoteWriteOutput, error) {
		return handleAppendToNote(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "append_to_daily_note",
		App:  "notes",
		Tier: "write",
	}, &sdkmcp.Tool{
		Name:        "append_to_daily_note",
		Title:       "Append to Daily Note",
		Description: "Append UTF-8 Markdown text to the daily note (YYYY-MM-DD.md) inside Notes/, creating it first if it does not yet exist. Defaults to today in the Workspace timezone. Blocked if covered by an active Share Link.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Append to Daily Note",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  false,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in AppendToDailyNoteInput) (*sdkmcp.CallToolResult, AppendToDailyNoteOutput, error) {
		return handleAppendToDailyNote(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "append_to_scratchpad",
		App:  "notes",
		Tier: "write",
	}, &sdkmcp.Tool{
		Name:        "append_to_scratchpad",
		Title:       "Append to Scratchpad",
		Description: "Append UTF-8 Markdown text to the Workspace's private Scratchpad using optimistic ETag concurrency.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Append to Scratchpad",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  false,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in AppendToScratchpadInput) (*sdkmcp.CallToolResult, ScratchpadWriteOutput, error) {
		return handleAppendToScratchpad(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "update_scratchpad",
		App:  "notes",
		Tier: "write",
	}, &sdkmcp.Tool{
		Name:        "update_scratchpad",
		Title:       "Update Scratchpad",
		Description: "Replace the full UTF-8 Markdown content of the Workspace's private Scratchpad, guarded by its required strong etag.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Update Scratchpad",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  true,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in UpdateScratchpadInput) (*sdkmcp.CallToolResult, ScratchpadWriteOutput, error) {
		return handleUpdateScratchpad(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "trash_note",
		App:  "notes",
		Tier: "delete",
	}, &sdkmcp.Tool{
		Name:        "trash_note",
		Title:       "Trash Note",
		Description: "Move a Markdown note strictly inside Notes/ to recoverable Trash (never permanently purges and never affects Scratchpad). Returns status=\"queued\" with job_id on S3 storage.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Trash Note",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(true),
			IdempotentHint:  false,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in TrashNoteInput) (*sdkmcp.CallToolResult, TrashItemOutput, error) {
		return handleTrashNote(ctx, deps, in)
	})
}

// ListNoteFoldersInput defines arguments for list_note_folders.
type ListNoteFoldersInput struct{}

// MCPNoteFolder describes one folder inside the Workspace Notes/ tree.
type MCPNoteFolder struct {
	ID        string `json:"id"`
	ParentID  string `json:"parent_id,omitempty"`
	Name      string `json:"name"`
	Path      string `json:"path"`
	NoteCount int64  `json:"note_count"`
	IsRoot    bool   `json:"is_root"`
}

// ListNoteFoldersOutput is the structured response for list_note_folders.
type ListNoteFoldersOutput struct {
	Folders     []MCPNoteFolder `json:"folders"`
	PinnedCount int64           `json:"pinned_count"`
	Unavailable string          `json:"unavailable,omitempty"`
}

// ListNotesInput defines arguments for list_notes.
type ListNotesInput struct {
	ParentID string   `json:"parent_id,omitempty" jsonschema:"Optional folder ID inside Notes/ to scope the listing."`
	Tags     []string `json:"tags,omitempty" jsonschema:"Optional tag filter (OR semantics; matches notes with any listed tag or nested descendant)."`
	Pinned   bool     `json:"pinned,omitempty" jsonschema:"List only pinned notes."`
	Direct   bool     `json:"direct,omitempty" jsonschema:"List only notes directly inside parent_id (non-recursive)."`
	Preview  bool     `json:"preview,omitempty" jsonschema:"Include a bounded Markdown preview prefix for each note."`
	Sort     string   `json:"sort,omitempty" jsonschema:"Sort order: modified (default), name, or created."`
	Limit    int      `json:"limit,omitempty" jsonschema:"Maximum notes to return (default 25, max 50)."`
	Cursor   string   `json:"cursor,omitempty" jsonschema:"Opaque pagination cursor from a previous list_notes call."`
}

// MCPNoteSummary is a compact Note entry returned by list_notes.
type MCPNoteSummary struct {
	ID              string    `json:"id"`
	ParentID        string    `json:"parent_id,omitempty"`
	NoteFolderID    string    `json:"note_folder_id,omitempty"`
	Name            string    `json:"name"`
	Title           string    `json:"title"`
	Path            string    `json:"path"`
	RelPath         string    `json:"rel_path,omitempty"`
	SizeBytes       int64     `json:"size_bytes"`
	ModifiedAt      time.Time `json:"modified_at"`
	Pinned          bool      `json:"pinned"`
	PreviewMarkdown string    `json:"preview_markdown,omitempty"`
}

// ListNotesOutput is the structured response for list_notes.
type ListNotesOutput struct {
	Notes         []MCPNoteSummary `json:"notes"`
	NextCursor    string           `json:"next_cursor,omitempty"`
	HasMore       bool             `json:"has_more"`
	Truncated     bool             `json:"truncated"`
	TotalBytes    int              `json:"total_bytes"`
	ReturnedBytes int              `json:"returned_bytes"`
}

// TrimToBudget drops trailing notes until ListNotesOutput fits within budget.
func (o *ListNotesOutput) TrimToBudget(budget int) bool {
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
	for len(o.Notes) > 0 {
		o.Notes = o.Notes[:len(o.Notes)-1]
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

// GetNoteInput defines arguments for get_note.
type GetNoteInput struct {
	ID           string `json:"id" jsonschema:"Shared Drive/Notes item ID of a Markdown note inside Notes/."`
	Offset       int    `json:"offset,omitempty" jsonschema:"Byte offset into the UTF-8 Markdown content (default 0)."`
	MaxBytes     int    `json:"max_bytes,omitempty" jsonschema:"Maximum UTF-8 content bytes to return (default 65536, max 262144)."`
	IncludeLinks *bool  `json:"include_links,omitempty" jsonschema:"Include backlinks and outgoing links (default true)."`
}

// MCPNoteLink represents one backlink or outgoing link on a Note.
type MCPNoteLink struct {
	NoteID      string `json:"note_id"`
	NoteName    string `json:"note_name"`
	NotePath    string `json:"note_path"`
	TargetID    string `json:"target_id,omitempty"`
	TargetName  string `json:"target_name,omitempty"`
	TargetPath  string `json:"target_path,omitempty"`
	Destination string `json:"destination"`
	Embed       bool   `json:"embed"`
	Label       string `json:"label,omitempty"`
	Line        int    `json:"line"`
	Excerpt     string `json:"excerpt,omitempty"`
	HeadingLine int    `json:"heading_line,omitempty"`
}

// GetNoteOutput is the structured response for get_note.
type GetNoteOutput struct {
	ID                 string        `json:"id"`
	ParentID           string        `json:"parent_id,omitempty"`
	NoteFolderID       string        `json:"note_folder_id,omitempty"`
	Name               string        `json:"name"`
	Title              string        `json:"title"`
	Path               string        `json:"path"`
	RelPath            string        `json:"rel_path,omitempty"`
	SizeBytes          int64         `json:"size_bytes"`
	ModifiedAt         time.Time     `json:"modified_at"`
	ETag               string        `json:"etag"`
	Tags               []string      `json:"tags"`
	Content            string        `json:"content"`
	Offset             int           `json:"offset"`
	NextOffset         *int          `json:"next_offset,omitempty"`
	Truncated          bool          `json:"truncated"`
	TotalBytes         int           `json:"total_bytes"`
	ReturnedBytes      int           `json:"returned_bytes"`
	Backlinks          []MCPNoteLink `json:"backlinks"`
	Outlinks           []MCPNoteLink `json:"outlinks"`
	BacklinksTruncated bool          `json:"backlinks_truncated"`
	OutlinksTruncated  bool          `json:"outlinks_truncated"`
	LinksUnavailable   bool          `json:"links_unavailable,omitempty"`
}

// TrimToBudget first sheds trailing backlinks/outlinks and, if JSON escaping
// of markup-heavy content still exceeds budget, trims Content back on a valid
// UTF-8 rune boundary and updates next_offset so callers can continue cleanly.
func (o *GetNoteOutput) TrimToBudget(budget int) bool {
	if o == nil || budget <= 0 {
		return false
	}
	raw, err := json.Marshal(o)
	if err != nil {
		return false
	}
	if len(raw) <= budget {
		return true
	}
	for len(o.Backlinks) > 0 || len(o.Outlinks) > 0 {
		if len(o.Backlinks) > 0 {
			o.Backlinks = o.Backlinks[:len(o.Backlinks)-1]
			o.BacklinksTruncated = true
		}
		if len(o.Outlinks) > 0 {
			o.Outlinks = o.Outlinks[:len(o.Outlinks)-1]
			o.OutlinksTruncated = true
		}
		raw, err = json.Marshal(o)
		if err != nil {
			return false
		}
		if len(raw) <= budget {
			return true
		}
	}
	return trimUTF8ContentFieldToBudget(o, budget, o.Content, func(candidate string) {
		o.Content = candidate
		o.ReturnedBytes = len(candidate)
		o.Truncated = o.Offset > 0 || o.Offset+len(candidate) < o.TotalBytes
		if next := o.Offset + len(candidate); next < o.TotalBytes {
			o.NextOffset = &next
		} else {
			o.NextOffset = nil
		}
	})
}

// GetScratchpadInput defines arguments for get_scratchpad.
type GetScratchpadInput struct {
	Offset   int `json:"offset,omitempty" jsonschema:"Byte offset into the UTF-8 Scratchpad content (default 0)."`
	MaxBytes int `json:"max_bytes,omitempty" jsonschema:"Maximum UTF-8 content bytes to return (default 65536, max 262144)."`
}

// GetScratchpadOutput is the structured response for get_scratchpad.
type GetScratchpadOutput struct {
	Content       string     `json:"content"`
	ETag          string     `json:"etag"`
	UpdatedAt     *time.Time `json:"updated_at,omitempty"`
	Offset        int        `json:"offset"`
	NextOffset    *int       `json:"next_offset,omitempty"`
	Truncated     bool       `json:"truncated"`
	TotalBytes    int        `json:"total_bytes"`
	ReturnedBytes int        `json:"returned_bytes"`
}

// TrimToBudget shrinks Scratchpad Content on a UTF-8 rune boundary when JSON
// escaping pushes a large chunk over the single-copy response budget.
func (o *GetScratchpadOutput) TrimToBudget(budget int) bool {
	if o == nil || budget <= 0 {
		return false
	}
	return trimUTF8ContentFieldToBudget(o, budget, o.Content, func(candidate string) {
		o.Content = candidate
		o.ReturnedBytes = len(candidate)
		o.Truncated = o.Offset > 0 || o.Offset+len(candidate) < o.TotalBytes
		if next := o.Offset + len(candidate); next < o.TotalBytes {
			o.NextOffset = &next
		} else {
			o.NextOffset = nil
		}
	})
}

// CreateNoteInput defines arguments for create_note.
type CreateNoteInput struct {
	ParentID   string `json:"parent_id,omitempty" jsonschema:"Optional folder ID inside Notes/. Defaults to the Workspace Notes/ root folder."`
	Name       string `json:"name,omitempty" jsonschema:"Optional note title or .md filename (.md is appended automatically if omitted). Defaults to auto-numbered Untitled.md."`
	Content    string `json:"content,omitempty" jsonschema:"Optional initial UTF-8 Markdown content."`
	AutoNumber bool   `json:"auto_number,omitempty" jsonschema:"Automatically number the filename if a note with the same name already exists."`
}

// UpdateNoteInput defines arguments for update_note.
type UpdateNoteInput struct {
	ID      string `json:"id" jsonschema:"Item ID of the note inside Notes/."`
	ETag    string `json:"etag" jsonschema:"Required strong ETag from get_note or a previous write for optimistic concurrency."`
	Content string `json:"content" jsonschema:"Complete replacement UTF-8 Markdown content."`
}

// AppendToNoteInput defines arguments for append_to_note.
type AppendToNoteInput struct {
	ID        string  `json:"id" jsonschema:"Item ID of the note inside Notes/."`
	Text      string  `json:"text" jsonschema:"UTF-8 Markdown text to append to the note."`
	Separator *string `json:"separator,omitempty" jsonschema:"Optional separator inserted before text when existing content is non-empty (defaults to a single newline when needed)."`
}

// AppendToDailyNoteInput defines arguments for append_to_daily_note.
type AppendToDailyNoteInput struct {
	Text      string  `json:"text" jsonschema:"UTF-8 Markdown text to append to the daily note."`
	Date      string  `json:"date,omitempty" jsonschema:"Optional YYYY-MM-DD date (defaults to today in the Workspace timezone)."`
	Timezone  string  `json:"timezone,omitempty" jsonschema:"Optional IANA timezone override for computing today's date."`
	ParentID  string  `json:"parent_id,omitempty" jsonschema:"Optional subfolder ID inside Notes/ (defaults to the Notes/ root folder)."`
	Separator *string `json:"separator,omitempty" jsonschema:"Optional separator inserted before text when appending to an existing daily note."`
}

// NoteWriteOutput is the structured response for create_note, update_note, and append_to_note.
type NoteWriteOutput struct {
	ID           string    `json:"id"`
	ParentID     string    `json:"parent_id,omitempty"`
	NoteFolderID string    `json:"note_folder_id,omitempty"`
	Name         string    `json:"name"`
	Title        string    `json:"title"`
	Path         string    `json:"path"`
	RelPath      string    `json:"rel_path,omitempty"`
	SizeBytes    int64     `json:"size_bytes"`
	ModifiedAt   time.Time `json:"modified_at"`
	ETag         string    `json:"etag"`
}

// AppendToDailyNoteOutput is the structured response for append_to_daily_note.
type AppendToDailyNoteOutput struct {
	ID           string    `json:"id"`
	ParentID     string    `json:"parent_id,omitempty"`
	NoteFolderID string    `json:"note_folder_id,omitempty"`
	Name         string    `json:"name"`
	Title        string    `json:"title"`
	Path         string    `json:"path"`
	RelPath      string    `json:"rel_path,omitempty"`
	SizeBytes    int64     `json:"size_bytes"`
	ModifiedAt   time.Time `json:"modified_at"`
	ETag         string    `json:"etag"`
	Date         string    `json:"date"`
	Created      bool      `json:"created"`
}

// AppendToScratchpadInput defines arguments for append_to_scratchpad.
type AppendToScratchpadInput struct {
	Text      string  `json:"text" jsonschema:"UTF-8 Markdown text to append to the Scratchpad."`
	Separator *string `json:"separator,omitempty" jsonschema:"Optional separator inserted before text when existing content is non-empty (defaults to a single newline when needed)."`
}

// UpdateScratchpadInput defines arguments for update_scratchpad.
type UpdateScratchpadInput struct {
	ETag    string `json:"etag" jsonschema:"Required strong ETag from get_scratchpad or a previous write for optimistic concurrency."`
	Content string `json:"content" jsonschema:"Complete replacement UTF-8 Markdown content."`
}

// ScratchpadWriteOutput is the structured response for update_scratchpad and append_to_scratchpad.
type ScratchpadWriteOutput struct {
	ETag      string     `json:"etag"`
	UpdatedAt *time.Time `json:"updated_at,omitempty"`
	SizeBytes int        `json:"size_bytes"`
}

// TrashNoteInput defines arguments for trash_note.
type TrashNoteInput struct {
	ID string `json:"id" jsonschema:"Item ID of the Markdown note inside Notes/ to move to Trash."`
}

// TrashItemOutput is the structured response for trash_note and trash_drive_item.
type TrashItemOutput struct {
	Status string `json:"status"`
	ID     string `json:"id"`
	JobID  string `json:"job_id,omitempty"`
}

func handleListNoteFolders(ctx context.Context, deps Dependencies, _ ListNoteFoldersInput) (*sdkmcp.CallToolResult, ListNoteFoldersOutput, error) {
	svc, principal, err := requireMCPDrive(ctx, deps)
	if err != nil {
		return nil, ListNoteFoldersOutput{}, err
	}
	list, err := svc.ListNoteFolders(ctx, principal.WorkspaceID)
	if err != nil {
		return nil, ListNoteFoldersOutput{}, mapDriveToolError(err)
	}

	counts := make(map[string]int64, len(list.NoteCounts))
	for _, c := range list.NoteCounts {
		counts[c.FolderID] = c.Count
	}

	folders := make([]MCPNoteFolder, 0, len(list.Items))
	queue := make([]string, 0, len(list.Items))
	for _, root := range list.Items {
		folders = append(folders, MCPNoteFolder{
			ID:        root.ID,
			Name:      root.Name,
			Path:      root.Path,
			NoteCount: counts[root.ID],
			IsRoot:    true,
		})
		queue = append(queue, root.ID)
	}

	// Traverse visible subfolders strictly inside registered Note Folders.
	for len(queue) > 0 && len(folders) < maxNoteFoldersTraversal {
		parentID := queue[0]
		queue = queue[1:]
		cursor := ""
		for len(folders) < maxNoteFoldersTraversal {
			page, listErr := svc.ListView(ctx, principal.WorkspaceID, drive.ListOptions{
				ParentID:    parentID,
				FoldersOnly: true,
				Cursor:      cursor,
				Limit:       MaxListLimit,
			})
			if listErr != nil {
				return nil, ListNoteFoldersOutput{}, mapDriveToolError(listErr)
			}
			for _, child := range page.Items {
				if child.Kind != "folder" || !drive.IsNoteFolderPath(child.Path) {
					continue
				}
				folders = append(folders, MCPNoteFolder{
					ID:        child.ID,
					ParentID:  child.ParentID,
					Name:      child.Name,
					Path:      child.Path,
					NoteCount: counts[child.ID],
					IsRoot:    false,
				})
				queue = append(queue, child.ID)
				if len(folders) >= maxNoteFoldersTraversal {
					break
				}
			}
			if !page.HasMore || page.NextCursor == nil || *page.NextCursor == "" {
				break
			}
			cursor = *page.NextCursor
		}
	}

	return nil, ListNoteFoldersOutput{
		Folders:     folders,
		PinnedCount: list.PinnedCount,
		Unavailable: list.Unavailable,
	}, nil
}

func handleListNotes(ctx context.Context, deps Dependencies, in ListNotesInput) (*sdkmcp.CallToolResult, ListNotesOutput, error) {
	svc, principal, err := requireMCPDrive(ctx, deps)
	if err != nil {
		return nil, ListNotesOutput{}, err
	}
	limit, err := NormalizeListLimit(in.Limit)
	if err != nil {
		return nil, ListNotesOutput{}, err
	}
	sortBy := strings.TrimSpace(in.Sort)
	switch sortBy {
	case "", "modified", "name", "created":
	default:
		return nil, ListNotesOutput{}, NewToolInputError("sort must be one of: modified, name, created")
	}

	res, err := svc.ListNotes(ctx, principal.WorkspaceID, drive.NoteListOptions{
		ParentID: strings.TrimSpace(in.ParentID),
		Tags:     in.Tags,
		Pinned:   in.Pinned,
		Direct:   in.Direct,
		Preview:  in.Preview,
		Sort:     sortBy,
		Cursor:   strings.TrimSpace(in.Cursor),
		Limit:    limit,
	})
	if err != nil {
		return nil, ListNotesOutput{}, mapDriveToolError(err)
	}

	notes := make([]MCPNoteSummary, 0, len(res.Items))
	for _, item := range res.Items {
		preview := item.PreviewMarkdown
		if preview != "" {
			preview, _ = TruncateTextUTF8(preview, maxNotePreviewBytes)
		}
		notes = append(notes, MCPNoteSummary{
			ID:              item.ID,
			ParentID:        item.ParentID,
			NoteFolderID:    item.NoteFolderID,
			Name:            item.Name,
			Title:           item.Title,
			Path:            item.Path,
			RelPath:         item.RelPath,
			SizeBytes:       item.SizeBytes,
			ModifiedAt:      item.ModifiedAt,
			Pinned:          item.Pinned,
			PreviewMarkdown: preview,
		})
	}

	out := ListNotesOutput{
		Notes:   notes,
		HasMore: res.HasMore,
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

func handleGetNote(ctx context.Context, deps Dependencies, in GetNoteInput) (*sdkmcp.CallToolResult, GetNoteOutput, error) {
	svc, principal, err := requireMCPDrive(ctx, deps)
	if err != nil {
		return nil, GetNoteOutput{}, err
	}
	noteID := strings.TrimSpace(in.ID)
	if noteID == "" {
		return nil, GetNoteOutput{}, NewToolInputError("id is required")
	}
	if in.Offset < 0 {
		return nil, GetNoteOutput{}, NewToolInputError("offset must be non-negative")
	}
	if in.MaxBytes < 0 {
		return nil, GetNoteOutput{}, NewToolInputError("max_bytes must be non-negative")
	}

	doc, err := svc.GetNote(ctx, principal.WorkspaceID, noteID)
	if err != nil {
		return nil, GetNoteOutput{}, mapDriveToolError(err)
	}
	// Strict Notes/ isolation: standalone Drive Markdown files outside Notes/
	// are invisible to Notes tools.
	if !doc.InNoteFolder || !drive.IsNoteFolderPath(doc.Path) {
		return nil, GetNoteOutput{}, NewToolInputError("note not found")
	}

	chunk, actualOffset, nextOffset, truncMeta := sliceUTF8WithOffset(doc.Content, in.Offset, in.MaxBytes)

	tags := []string{}
	if meta, merr := svc.GetNoteMetadata(ctx, principal.WorkspaceID, noteID); merr == nil {
		if len(meta.Tags) > 0 {
			tags = meta.Tags
		}
	} else if !errors.Is(merr, drive.ErrNotFound) && deps.Logger != nil {
		logging.WithSubsystem(deps.Logger, "mcp").WarnContext(ctx, "get_note metadata lookup failed",
			"request_id", logging.RequestIDFromContext(ctx),
			"error", merr,
		)
	}

	includeLinks := true
	if in.IncludeLinks != nil {
		includeLinks = *in.IncludeLinks
	}
	canReadDrive := false
	if grant, ok := GrantFromContext(ctx); ok {
		canReadDrive = grant.Effective.Drive.Read
	}

	backlinks := []MCPNoteLink{}
	outlinks := []MCPNoteLink{}
	var backlinksTruncated, outlinksTruncated, linksUnavailable bool
	if includeLinks {
		rel, lerr := svc.RelatedNoteLinks(ctx, principal.WorkspaceID, noteID)
		if lerr == nil {
			backlinksTruncated = rel.BacklinksTruncated
			outlinksTruncated = rel.OutgoingTruncated
			backlinks = shapeNoteLinks(rel.Backlinks, canReadDrive)
			outlinks = shapeNoteLinks(rel.Outgoing, canReadDrive)
		} else {
			linksUnavailable = true
			if !errors.Is(lerr, drive.ErrNotFound) && !errors.Is(lerr, drive.ErrUnavailable) && deps.Logger != nil {
				logging.WithSubsystem(deps.Logger, "mcp").WarnContext(ctx, "get_note link lookup failed",
					"request_id", logging.RequestIDFromContext(ctx),
					"error", lerr,
				)
			}
		}
	}

	out := GetNoteOutput{
		ID:                 doc.ID,
		ParentID:           doc.ParentID,
		NoteFolderID:       doc.NoteFolderID,
		Name:               doc.Name,
		Title:              doc.Title,
		Path:               doc.Path,
		RelPath:            doc.RelPath,
		SizeBytes:          doc.SizeBytes,
		ModifiedAt:         doc.ModifiedAt,
		ETag:               doc.ETag,
		Tags:               tags,
		Content:            chunk,
		Offset:             actualOffset,
		NextOffset:         nextOffset,
		Truncated:          truncMeta.Truncated,
		TotalBytes:         truncMeta.TotalBytes,
		ReturnedBytes:      truncMeta.ReturnedBytes,
		Backlinks:          backlinks,
		Outlinks:           outlinks,
		BacklinksTruncated: backlinksTruncated,
		OutlinksTruncated:  outlinksTruncated,
		LinksUnavailable:   linksUnavailable,
	}
	return nil, out, nil
}

func shapeNoteLinks(links []drive.RelatedNoteLink, canReadDrive bool) []MCPNoteLink {
	out := make([]MCPNoteLink, 0, len(links))
	for _, link := range links {
		item := MCPNoteLink{
			NoteID:      link.Note.ID,
			NoteName:    link.Note.Name,
			NotePath:    link.Note.Path,
			Destination: link.Destination,
			Embed:       link.Embed,
			Label:       link.Label,
			Line:        link.Line,
			Excerpt:     link.Excerpt,
			HeadingLine: link.HeadingLine,
		}
		if link.Target != nil && (link.Target.InNoteFolder || canReadDrive) {
			item.TargetID = link.Target.ID
			item.TargetName = link.Target.Name
			item.TargetPath = link.Target.Path
		}
		out = append(out, item)
	}
	return out
}

func handleGetScratchpad(ctx context.Context, deps Dependencies, in GetScratchpadInput) (*sdkmcp.CallToolResult, GetScratchpadOutput, error) {
	svc, principal, err := requireMCPDrive(ctx, deps)
	if err != nil {
		return nil, GetScratchpadOutput{}, err
	}
	if in.Offset < 0 {
		return nil, GetScratchpadOutput{}, NewToolInputError("offset must be non-negative")
	}
	if in.MaxBytes < 0 {
		return nil, GetScratchpadOutput{}, NewToolInputError("max_bytes must be non-negative")
	}

	doc, err := svc.GetScratchpad(ctx, principal.WorkspaceID)
	if err != nil {
		return nil, GetScratchpadOutput{}, mapDriveToolError(err)
	}

	chunk, actualOffset, nextOffset, truncMeta := sliceUTF8WithOffset(doc.Content, in.Offset, in.MaxBytes)
	return nil, GetScratchpadOutput{
		Content:       chunk,
		ETag:          doc.ETag,
		UpdatedAt:     doc.UpdatedAt,
		Offset:        actualOffset,
		NextOffset:    nextOffset,
		Truncated:     truncMeta.Truncated,
		TotalBytes:    truncMeta.TotalBytes,
		ReturnedBytes: truncMeta.ReturnedBytes,
	}, nil
}

func handleCreateNote(ctx context.Context, deps Dependencies, in CreateNoteInput) (*sdkmcp.CallToolResult, NoteWriteOutput, error) {
	svc, principal, err := requireMCPDrive(ctx, deps)
	if err != nil {
		return nil, NoteWriteOutput{}, err
	}
	if !utf8.ValidString(in.Content) {
		return nil, NoteWriteOutput{}, NewToolInputError("content must be valid UTF-8")
	}
	rawName := normalizeNoteFileName(in.Name)
	authorize, err := mcpAuthorizeMutationFunc(deps, principal)
	if err != nil {
		return nil, NoteWriteOutput{}, err
	}

	writeCtx := drive.WithShareLinkWriteWall(ctx)
	doc, err := svc.CreateNote(writeCtx, principal.WorkspaceID, strings.TrimSpace(in.ParentID), rawName, []byte(in.Content), drive.NoteCreateOptions{
		AutoNumber:       in.AutoNumber,
		DriveDestination: false, // Strict Notes/ isolation.
		Before: func(ctx context.Context, q *sqlcgen.Queries) (*drive.NoteDocument, error) {
			if err := authorize(ctx, q); err != nil {
				return nil, err
			}
			return nil, nil
		},
		Remember: func(ctx context.Context, q *sqlcgen.Queries, _ drive.NoteDocument) error {
			return authorize(ctx, q)
		},
	})
	if err != nil {
		return nil, NoteWriteOutput{}, mapDriveToolError(err)
	}
	return nil, noteWriteOutputFromSummary(doc.NoteSummary, doc.ETag), nil
}

func handleUpdateNote(ctx context.Context, deps Dependencies, in UpdateNoteInput) (*sdkmcp.CallToolResult, NoteWriteOutput, error) {
	svc, principal, err := requireMCPDrive(ctx, deps)
	if err != nil {
		return nil, NoteWriteOutput{}, err
	}
	noteID := strings.TrimSpace(in.ID)
	if noteID == "" {
		return nil, NoteWriteOutput{}, NewToolInputError("id is required")
	}
	etag := strings.TrimSpace(in.ETag)
	if etag == "" {
		return nil, NoteWriteOutput{}, NewToolInputError("etag is required for update_note")
	}
	if !isStrongETag(etag) {
		return nil, NoteWriteOutput{}, NewToolInputError("etag must be a strong quoted ETag")
	}
	if !utf8.ValidString(in.Content) {
		return nil, NoteWriteOutput{}, NewToolInputError("content must be valid UTF-8")
	}

	authorize, err := mcpAuthorizeMutationFunc(deps, principal)
	if err != nil {
		return nil, NoteWriteOutput{}, err
	}
	writeCtx := drive.WithShareLinkWriteWall(ctx)
	res, err := svc.SaveNoteContent(writeCtx, principal.WorkspaceID, noteID, etag, []byte(in.Content), func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := authorize(ctx, q); err != nil {
			return err
		}
		return requireNoteInNotesFolderTx(ctx, q, principal.WorkspaceID, noteID)
	})
	if err != nil {
		return nil, NoteWriteOutput{}, mapDriveToolError(err)
	}
	return nil, noteWriteOutputFromSummary(res.NoteSummary, res.ETag), nil
}

func handleAppendToNote(ctx context.Context, deps Dependencies, in AppendToNoteInput) (*sdkmcp.CallToolResult, NoteWriteOutput, error) {
	svc, principal, err := requireMCPDrive(ctx, deps)
	if err != nil {
		return nil, NoteWriteOutput{}, err
	}
	noteID := strings.TrimSpace(in.ID)
	if noteID == "" {
		return nil, NoteWriteOutput{}, NewToolInputError("id is required")
	}
	if in.Text == "" {
		return nil, NoteWriteOutput{}, NewToolInputError("text is required")
	}
	if !utf8.ValidString(in.Text) {
		return nil, NoteWriteOutput{}, NewToolInputError("text must be valid UTF-8")
	}
	if in.Separator != nil && !utf8.ValidString(*in.Separator) {
		return nil, NoteWriteOutput{}, NewToolInputError("separator must be valid UTF-8")
	}

	res, err := appendToExistingNote(ctx, deps, svc, principal, noteID, in.Text, in.Separator)
	if err != nil {
		return nil, NoteWriteOutput{}, mapDriveToolError(err)
	}
	return nil, noteWriteOutputFromSummary(res.NoteSummary, res.ETag), nil
}

func handleAppendToDailyNote(ctx context.Context, deps Dependencies, in AppendToDailyNoteInput) (*sdkmcp.CallToolResult, AppendToDailyNoteOutput, error) {
	svc, principal, err := requireMCPDrive(ctx, deps)
	if err != nil {
		return nil, AppendToDailyNoteOutput{}, err
	}
	if deps.Store == nil || deps.Store() == nil {
		return nil, AppendToDailyNoteOutput{}, drive.ErrUnavailable
	}
	if in.Text == "" {
		return nil, AppendToDailyNoteOutput{}, NewToolInputError("text is required")
	}
	if !utf8.ValidString(in.Text) {
		return nil, AppendToDailyNoteOutput{}, NewToolInputError("text must be valid UTF-8")
	}
	if in.Separator != nil && !utf8.ValidString(*in.Separator) {
		return nil, AppendToDailyNoteOutput{}, NewToolInputError("separator must be valid UTF-8")
	}

	_, loc, err := resolveWorkspaceTimezone(ctx, deps, principal.WorkspaceID, in.Timezone)
	if err != nil {
		return nil, AppendToDailyNoteOutput{}, err
	}
	dateStr := strings.TrimSpace(in.Date)
	if dateStr == "" {
		now := time.Now()
		if deps.Clock != nil {
			now = deps.Clock.Now()
		}
		dateStr = now.In(loc).Format(time.DateOnly)
	} else {
		parsed, perr := time.Parse(time.DateOnly, dateStr)
		if perr != nil || parsed.Year() < 1 || parsed.Format(time.DateOnly) != dateStr {
			return nil, AppendToDailyNoteOutput{}, NewToolInputError("date must be a valid YYYY-MM-DD date")
		}
	}

	authorize, err := mcpAuthorizeMutationFunc(deps, principal)
	if err != nil {
		return nil, AppendToDailyNoteOutput{}, err
	}

	parentID, parentRelPath, err := resolveDailyNoteParentFolder(ctx, deps, principal.WorkspaceID, strings.TrimSpace(in.ParentID))
	if err != nil {
		return nil, AppendToDailyNoteOutput{}, mapDriveToolError(err)
	}
	fileName := dateStr + ".md"
	targetRelPath := path.Join(parentRelPath, fileName)
	writeCtx := drive.WithShareLinkWriteWall(ctx)

	for attempt := 0; attempt < maxAppendRetries; attempt++ {
		existingID, found, err := lookupVisibleNoteByPath(ctx, deps, principal.WorkspaceID, targetRelPath)
		if err != nil {
			return nil, AppendToDailyNoteOutput{}, mapDriveToolError(err)
		}
		if found {
			res, err := appendToExistingNote(ctx, deps, svc, principal, existingID, in.Text, in.Separator)
			if err != nil {
				return nil, AppendToDailyNoteOutput{}, mapDriveToolError(err)
			}
			return nil, AppendToDailyNoteOutput{
				ID:           res.ID,
				ParentID:     res.ParentID,
				NoteFolderID: res.NoteFolderID,
				Name:         res.Name,
				Title:        res.Title,
				Path:         res.Path,
				RelPath:      res.RelPath,
				SizeBytes:    res.SizeBytes,
				ModifiedAt:   res.ModifiedAt,
				ETag:         res.ETag,
				Date:         dateStr,
				Created:      false,
			}, nil
		}

		initialContent := in.Text
		if !strings.HasPrefix(in.Text, "# ") {
			initialContent = "# " + dateStr + "\n\n" + in.Text
		}
		doc, err := svc.CreateNote(writeCtx, principal.WorkspaceID, parentID, fileName, []byte(initialContent), drive.NoteCreateOptions{
			AutoNumber:       false,
			DriveDestination: false,
			Before: func(ctx context.Context, q *sqlcgen.Queries) (*drive.NoteDocument, error) {
				if err := authorize(ctx, q); err != nil {
					return nil, err
				}
				return nil, nil
			},
			Remember: func(ctx context.Context, q *sqlcgen.Queries, _ drive.NoteDocument) error {
				return authorize(ctx, q)
			},
		})
		if errors.Is(err, drive.ErrNameTaken) && attempt+1 < maxAppendRetries {
			continue
		}
		if err != nil {
			return nil, AppendToDailyNoteOutput{}, mapDriveToolError(err)
		}
		return nil, AppendToDailyNoteOutput{
			ID:           doc.ID,
			ParentID:     doc.ParentID,
			NoteFolderID: doc.NoteFolderID,
			Name:         doc.Name,
			Title:        doc.Title,
			Path:         doc.Path,
			RelPath:      doc.RelPath,
			SizeBytes:    doc.SizeBytes,
			ModifiedAt:   doc.ModifiedAt,
			ETag:         doc.ETag,
			Date:         dateStr,
			Created:      true,
		}, nil
	}
	return nil, AppendToDailyNoteOutput{}, NewToolInputError("daily note changed concurrently; retry the operation")
}

func handleAppendToScratchpad(ctx context.Context, deps Dependencies, in AppendToScratchpadInput) (*sdkmcp.CallToolResult, ScratchpadWriteOutput, error) {
	svc, principal, err := requireMCPDrive(ctx, deps)
	if err != nil {
		return nil, ScratchpadWriteOutput{}, err
	}
	if in.Text == "" {
		return nil, ScratchpadWriteOutput{}, NewToolInputError("text is required")
	}
	if !utf8.ValidString(in.Text) {
		return nil, ScratchpadWriteOutput{}, NewToolInputError("text must be valid UTF-8")
	}
	if in.Separator != nil && !utf8.ValidString(*in.Separator) {
		return nil, ScratchpadWriteOutput{}, NewToolInputError("separator must be valid UTF-8")
	}

	authorize, err := mcpAuthorizeMutationFunc(deps, principal)
	if err != nil {
		return nil, ScratchpadWriteOutput{}, err
	}

	for attempt := 0; attempt < maxAppendRetries; attempt++ {
		doc, err := svc.GetScratchpad(ctx, principal.WorkspaceID)
		if err != nil {
			return nil, ScratchpadWriteOutput{}, mapDriveToolError(err)
		}
		next := joinAppendContent(doc.Content, in.Text, in.Separator)
		saved, err := svc.SaveScratchpad(ctx, principal.WorkspaceID, doc.ETag, []byte(next), authorize)
		var conflict *drive.UploadConflict
		if errors.As(err, &conflict) && conflict.Stale && attempt+1 < maxAppendRetries {
			continue
		}
		if err != nil {
			return nil, ScratchpadWriteOutput{}, mapDriveToolError(err)
		}
		return nil, ScratchpadWriteOutput{
			ETag:      saved.ETag,
			UpdatedAt: saved.UpdatedAt,
			SizeBytes: len(saved.Content),
		}, nil
	}
	return nil, ScratchpadWriteOutput{}, NewToolInputError("Scratchpad changed concurrently; retry the operation")
}

func handleUpdateScratchpad(ctx context.Context, deps Dependencies, in UpdateScratchpadInput) (*sdkmcp.CallToolResult, ScratchpadWriteOutput, error) {
	svc, principal, err := requireMCPDrive(ctx, deps)
	if err != nil {
		return nil, ScratchpadWriteOutput{}, err
	}
	etag := strings.TrimSpace(in.ETag)
	if etag == "" {
		return nil, ScratchpadWriteOutput{}, NewToolInputError("etag is required for update_scratchpad")
	}
	if !isStrongETag(etag) {
		return nil, ScratchpadWriteOutput{}, NewToolInputError("etag must be a strong quoted ETag")
	}
	if !utf8.ValidString(in.Content) {
		return nil, ScratchpadWriteOutput{}, NewToolInputError("content must be valid UTF-8")
	}

	authorize, err := mcpAuthorizeMutationFunc(deps, principal)
	if err != nil {
		return nil, ScratchpadWriteOutput{}, err
	}
	saved, err := svc.SaveScratchpad(ctx, principal.WorkspaceID, etag, []byte(in.Content), authorize)
	if err != nil {
		return nil, ScratchpadWriteOutput{}, mapDriveToolError(err)
	}
	return nil, ScratchpadWriteOutput{
		ETag:      saved.ETag,
		UpdatedAt: saved.UpdatedAt,
		SizeBytes: len(saved.Content),
	}, nil
}

func handleTrashNote(ctx context.Context, deps Dependencies, in TrashNoteInput) (*sdkmcp.CallToolResult, TrashItemOutput, error) {
	svc, principal, err := requireMCPDrive(ctx, deps)
	if err != nil {
		return nil, TrashItemOutput{}, err
	}
	if deps.Store == nil || deps.Store() == nil {
		return nil, TrashItemOutput{}, drive.ErrUnavailable
	}
	noteID := strings.TrimSpace(in.ID)
	if noteID == "" {
		return nil, TrashItemOutput{}, NewToolInputError("id is required")
	}
	if strings.EqualFold(noteID, "scratchpad") {
		return nil, TrashItemOutput{}, NewToolInputError("Scratchpad cannot be trashed or deleted")
	}

	authorize, err := mcpAuthorizeMutationFunc(deps, principal)
	if err != nil {
		return nil, TrashItemOutput{}, err
	}
	// Re-verify live Notes:Delete permission and enforce strict Notes/ isolation
	// before calling Trash.
	if err := deps.Store().ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := authorize(ctx, q); err != nil {
			return err
		}
		return requireNoteInNotesFolderTx(ctx, q, principal.WorkspaceID, noteID)
	}); err != nil {
		return nil, TrashItemOutput{}, mapDriveToolError(err)
	}

	outcome, err := svc.Trash(drive.WithShareLinkWriteWall(ctx), principal.WorkspaceID, []string{noteID})
	if err != nil {
		return nil, TrashItemOutput{}, mapDriveToolError(err)
	}
	if outcome.Queued() {
		return nil, TrashItemOutput{
			Status: "queued",
			ID:     noteID,
			JobID:  outcome.JobID,
		}, nil
	}
	return nil, TrashItemOutput{
		Status: "trashed",
		ID:     noteID,
	}, nil
}

func appendToExistingNote(
	ctx context.Context,
	deps Dependencies,
	svc *drive.Service,
	principal *authctx.Principal,
	noteID, text string,
	separator *string,
) (drive.NoteSaveResult, error) {
	authorize, err := mcpAuthorizeMutationFunc(deps, principal)
	if err != nil {
		return drive.NoteSaveResult{}, err
	}
	writeCtx := drive.WithShareLinkWriteWall(ctx)

	for attempt := 0; attempt < maxAppendRetries; attempt++ {
		doc, err := svc.GetNote(ctx, principal.WorkspaceID, noteID)
		if err != nil {
			return drive.NoteSaveResult{}, err
		}
		if !doc.InNoteFolder || !drive.IsNoteFolderPath(doc.Path) {
			return drive.NoteSaveResult{}, drive.ErrNotFound
		}
		next := joinAppendContent(doc.Content, text, separator)
		res, err := svc.SaveNoteContent(writeCtx, principal.WorkspaceID, noteID, doc.ETag, []byte(next), func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := authorize(ctx, q); err != nil {
				return err
			}
			return requireNoteInNotesFolderTx(ctx, q, principal.WorkspaceID, noteID)
		})
		var conflict *drive.UploadConflict
		if errors.As(err, &conflict) && conflict.Stale && attempt+1 < maxAppendRetries {
			continue
		}
		return res, err
	}
	return drive.NoteSaveResult{}, drive.ErrContentChanged
}

func resolveDailyNoteParentFolder(ctx context.Context, deps Dependencies, workspaceID, parentID string) (string, string, error) {
	var resolvedID, resolvedPath string
	err := deps.Store().ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		folders, err := q.ListRegisteredNoteFolders(ctx, workspaceID)
		if err != nil {
			return err
		}
		if len(folders) == 0 {
			return drive.ErrNoNoteFolder
		}
		if parentID == "" {
			resolvedID = folders[0].ID
			resolvedPath = folders[0].RelPath
			return nil
		}
		if _, err := id.Parse(id.PrefixItem, parentID); err != nil {
			return drive.ErrNotFound
		}
		row, err := q.GetVisibleDriveItem(ctx, sqlcgen.GetVisibleDriveItemParams{
			WorkspaceID: workspaceID,
			ID:          parentID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return drive.ErrNotFound
		}
		if err != nil {
			return err
		}
		if row.Kind != "folder" || !drive.IsNoteFolderPath(row.RelPath) {
			return drive.ErrNotFound
		}
		withinRegistered := false
		for _, f := range folders {
			if row.RelPath == f.RelPath || strings.HasPrefix(row.RelPath, f.RelPath+"/") {
				withinRegistered = true
				break
			}
		}
		if !withinRegistered {
			return drive.ErrNotFound
		}
		resolvedID = row.ID
		resolvedPath = row.RelPath
		return nil
	})
	return resolvedID, resolvedPath, err
}

func lookupVisibleNoteByPath(ctx context.Context, deps Dependencies, workspaceID, relPath string) (string, bool, error) {
	var itemID string
	var found bool
	err := deps.Store().ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := q.GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{
			WorkspaceID: workspaceID,
			RelPath:     relPath,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if row.Kind != "file" || row.Classification != "visible" || row.MissingSince != 0 {
			return nil
		}
		itemID = row.ID
		found = true
		return nil
	})
	return itemID, found, err
}

func requireNoteInNotesFolderTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, itemID string) error {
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
	if row.Kind != "file" || !drive.IsMarkdownName(row.Name) || !drive.IsNoteFolderPath(row.RelPath) {
		return drive.ErrNotFound
	}
	inActive, err := q.IsDriveItemInActiveNoteFolder(ctx, sqlcgen.IsDriveItemInActiveNoteFolderParams{
		WorkspaceID: workspaceID,
		RelPath:     row.RelPath,
	})
	if err != nil {
		return err
	}
	if !inActive {
		return drive.ErrNotFound
	}
	return nil
}

func noteWriteOutputFromSummary(s drive.NoteSummary, etag string) NoteWriteOutput {
	return NoteWriteOutput{
		ID:           s.ID,
		ParentID:     s.ParentID,
		NoteFolderID: s.NoteFolderID,
		Name:         s.Name,
		Title:        s.Title,
		Path:         s.Path,
		RelPath:      s.RelPath,
		SizeBytes:    s.SizeBytes,
		ModifiedAt:   s.ModifiedAt,
		ETag:         etag,
	}
}

func normalizeNoteFileName(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if strings.EqualFold(path.Ext(trimmed), ".md") {
		return trimmed
	}
	return trimmed + ".md"
}

func joinAppendContent(existing, addition string, separator *string) string {
	if existing == "" {
		return addition
	}
	if separator != nil {
		return existing + *separator + addition
	}
	if strings.HasSuffix(existing, "\n") {
		return existing + addition
	}
	return existing + "\n" + addition
}

func sliceUTF8WithOffset(s string, offset, maxBytes int) (chunk string, actualOffset int, nextOffset *int, meta TruncationMeta) {
	total := len(s)
	if offset < 0 {
		offset = 0
	}
	if offset > total {
		offset = total
	}
	for offset < total && !utf8.RuneStart(s[offset]) {
		offset++
	}
	chunk, meta = SliceTextUTF8(s, offset, maxBytes)
	actualOffset = offset
	if next := actualOffset + len(chunk); next < total {
		nextOffset = &next
	}
	return chunk, actualOffset, nextOffset, meta
}

// trimUTF8ContentFieldToBudget binary-searches the largest UTF-8 prefix of text
// whose containing JSON output struct marshals within budget bytes.
func trimUTF8ContentFieldToBudget(out any, budget int, text string, apply func(candidate string)) bool {
	if budget <= 0 {
		return false
	}
	raw, err := json.Marshal(out)
	if err != nil {
		return false
	}
	if len(raw) <= budget {
		return true
	}
	if len(text) == 0 {
		return false
	}
	// Verify empty content fits; otherwise metadata alone exceeds budget.
	apply("")
	raw, err = json.Marshal(out)
	if err != nil || len(raw) > budget {
		apply(text)
		return false
	}
	lo, hi, best := 0, len(text), 0
	for lo <= hi {
		mid := lo + (hi-lo)/2
		cut := mid
		for cut > 0 && cut < len(text) && !utf8.RuneStart(text[cut]) {
			cut--
		}
		apply(text[:cut])
		raw, err = json.Marshal(out)
		if err != nil {
			apply(text)
			return false
		}
		if len(raw) <= budget {
			if cut > best {
				best = cut
			}
			lo = mid + 1
		} else {
			if mid == 0 {
				break
			}
			hi = mid - 1
		}
	}
	apply(text[:best])
	raw, err = json.Marshal(out)
	return err == nil && len(raw) <= budget
}

func isStrongETag(tag string) bool {
	if len(tag) < 2 || tag[0] != '"' || tag[len(tag)-1] != '"' {
		return false
	}
	return !strings.ContainsFunc(tag[1:len(tag)-1], func(r rune) bool {
		return r <= ' ' || r == '"' || r == 0x7f
	})
}

func requireMCPDrive(ctx context.Context, deps Dependencies) (*drive.Service, *authctx.Principal, error) {
	principal, ok := PrincipalFromContext(ctx)
	if !ok {
		return nil, nil, NewToolInputError("unauthenticated")
	}
	if deps.Drive == nil || deps.Drive() == nil {
		return nil, nil, drive.ErrUnavailable
	}
	return deps.Drive(), principal, nil
}

func mcpAuthorizeMutationFunc(deps Dependencies, principal *authctx.Principal) (func(context.Context, *sqlcgen.Queries) error, error) {
	if deps.Auth == nil || deps.Auth() == nil {
		return nil, drive.ErrUnavailable
	}
	authSvc := deps.Auth()
	return func(ctx context.Context, q *sqlcgen.Queries) error {
		return authSvc.AuthorizeMutation(ctx, q, principal, false, false)
	}, nil
}

func mapDriveToolError(err error) error {
	if err == nil {
		return nil
	}
	var inputErr ToolInputError
	if errors.As(err, &inputErr) {
		return inputErr
	}
	if errors.Is(err, auth.ErrMCPPermissionDenied) {
		return err
	}
	if errors.Is(err, auth.ErrMCPDisabled) || errors.Is(err, auth.ErrMCPUserDisabled) || errors.Is(err, authctx.ErrUnauthenticated) {
		return NewToolInputError("MCP access has been disabled or revoked")
	}
	if errors.Is(err, drive.ErrActiveShareLinkBlocked) {
		return NewToolInputError("Write blocked: item or destination is covered by an active Share Link")
	}
	var conflict *drive.UploadConflict
	if errors.As(err, &conflict) && conflict != nil {
		if conflict.Stale {
			if conflict.ETag != "" {
				return NewToolInputErrorf("version conflict: item changed in storage (current etag: %s)", conflict.ETag)
			}
			return NewToolInputError("version conflict: item changed in storage")
		}
		return NewToolInputError("an item with this name already exists in the destination")
	}
	var sourceName *drive.TransferNameError
	if errors.As(err, &sourceName) {
		if errors.Is(sourceName, drive.ErrNameTaken) {
			return NewToolInputError("a name conflict prevents transferring this item")
		}
		return NewToolInputError("item contains an invalid cross-platform filename")
	}
	switch {
	case errors.Is(err, drive.ErrProtectedNotes):
		return NewToolInputError("the Workspace Notes folder is protected and cannot be modified, moved, renamed, or trashed")
	case errors.Is(err, drive.ErrNotFound), errors.Is(err, drive.ErrUnsafePath):
		return NewToolInputError("item not found")
	case errors.Is(err, drive.ErrNotMarkdown):
		return NewToolInputError("item is not a Markdown (.md) file")
	case errors.Is(err, drive.ErrNotPDF):
		return NewToolInputError("item is not a PDF file")
	case errors.Is(err, drive.ErrNoteTooLarge):
		return NewToolInputError("content exceeds maximum editable note size")
	case errors.Is(err, drive.ErrInvalidUTF8):
		return NewToolInputError("content must be valid UTF-8")
	case errors.Is(err, drive.ErrNoNoteFolder):
		return NewToolInputError("Workspace Notes folder is unavailable")
	case errors.Is(err, drive.ErrInvalidName):
		return NewToolInputError("invalid filename: choose a cross-platform name without path separators")
	case errors.Is(err, drive.ErrNameTaken):
		return NewToolInputError("an item with this name already exists in the destination")
	case errors.Is(err, drive.ErrInvalidDestination):
		return NewToolInputError("invalid destination folder")
	case errors.Is(err, drive.ErrInvalidSelection):
		return NewToolInputError("invalid item selection")
	case errors.Is(err, drive.ErrInvalidView):
		return NewToolInputError("invalid Drive view or filter combination")
	case errors.Is(err, drive.ErrInvalidSearch):
		return NewToolInputError("invalid search or filter parameters")
	case errors.Is(err, drive.ErrInvalidNoteTag), errors.Is(err, drive.ErrInvalidTag):
		return NewToolInputError("invalid tag: use letters, numbers, hyphens, underscores, and / segments (not all-numeric)")
	case errors.Is(err, drive.ErrTooManyTags):
		return NewToolInputError("too many explicit tags: at most 50 explicit tags per item")
	case errors.Is(err, drive.ErrNoteFolderMarkdown):
		return NewToolInputError("Markdown files inside Notes/ cannot be tagged via Drive; edit tags in Notes")
	case errors.Is(err, drive.ErrReadOnly):
		return NewToolInputError("Workspace storage is read-only")
	case errors.Is(err, drive.ErrStorageBusy):
		return NewToolInputError("another background storage job is active; retry after it completes")
	case errors.Is(err, drive.ErrContentChanged), errors.Is(err, drive.ErrSourceChanged), errors.Is(err, drive.ErrDestinationChanged):
		return NewToolInputError("item changed concurrently; retry the operation")
	case errors.Is(err, drive.ErrIndexing):
		return NewToolInputError("Workspace storage is currently indexing; retry shortly")
	case errors.Is(err, drive.ErrUnavailable), errors.Is(err, pagination.ErrInvalidCursor):
		return err
	default:
		return err
	}
}

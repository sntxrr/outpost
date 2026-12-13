package httpapi

import (
	"context"
	"net/http"
	"strconv"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/drive"
)

const driveSearchPath = "/api/v1/drive/search"

type searchDriveInput struct {
	Query         string   `query:"q" maxLength:"1024" doc:"Search query supporting prefix/accent-insensitive terms, \"exact phrases\", -exclusions, #tag/-#tag shorthand, and operators (tag:, -tag:, type:, ext:, folder:, in:trash, is:hidden, include:hidden, is:starred)."`
	Tag           []string `query:"tag,explode" maxItems:"20" required:"false" doc:"Repeatable tag filter with OR semantics; matches Drive items carrying any specified tag or a nested descendant. Case-insensitive."`
	Type          string   `query:"type" maxLength:"128" doc:"Optional comma-separated media category or MIME type filter (folder, file, image, video, audio, pdf, document, markdown, spreadsheet, presentation, text, code, archive, other, or MIME type)."`
	Ext           string   `query:"ext" maxLength:"64" doc:"Optional comma-separated file extension filter without leading dots."`
	Folder        string   `query:"folder" maxLength:"1024" doc:"Optional Workspace-relative folder path prefix."`
	FolderID      string   `query:"folder_id" maxLength:"64" doc:"Optional Drive folder ID scoping search to that folder subtree."`
	InTrash       bool     `query:"in_trash" doc:"Search recoverable Trash items instead of active Drive items."`
	IncludeHidden bool     `query:"include_hidden" doc:"Include hidden dotfiles in results. External tool directories are always excluded."`
	Sort          string   `query:"sort" enum:"relevance,newest,oldest,name,size" doc:"Result ordering. Defaults to relevance."`
	Cursor        string   `query:"cursor" maxLength:"4096" doc:"Opaque cursor returned by this search. Pages reflect the live index. Index updates can change relevance rankings between requests. Restart from the first page for a fresh ranking."`
	Limit         int      `query:"limit" default:"50" minimum:"1" maximum:"200"`
}

type searchDriveOutput struct {
	CacheControl string `header:"Cache-Control"`
	LatestSeq    string `header:"X-Outpost-Latest-Seq" doc:"Latest workspace_changes sequence number visible in this search snapshot."`
	Body         drive.SearchResults
}

func registerDriveSearch(api huma.API, deps Dependencies) {
	op := accountOperation("searchDriveItems", http.MethodGet, driveSearchPath, "Search Drive items in the authenticated Workspace", "Drive")
	op.Description = "Searches Drive filenames, paths, extensions, media types, tags, and available file contents inside the authenticated Workspace using SQLite FTS5 with prefix and accent-insensitive matching, phrases, exclusions, #tag/-#tag shorthand, repeatable OR tag filters, typed filters, sorting, cursor pagination, and safe plain-text highlight spans. Excludes Trash and dotfiles by default and omits external tool directories entirely."
	op.Errors = append(op.Errors, http.StatusNotFound, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	huma.Register(api, op, func(ctx context.Context, input *searchDriveInput) (*searchDriveOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		results, err := svc.Search(ctx, principal.WorkspaceID, drive.SearchOptions{
			Query:         input.Query,
			Tags:          input.Tag,
			Type:          input.Type,
			Ext:           input.Ext,
			Folder:        input.Folder,
			FolderID:      input.FolderID,
			InTrash:       input.InTrash,
			IncludeHidden: input.IncludeHidden,
			Sort:          input.Sort,
			Cursor:        input.Cursor,
			Limit:         input.Limit,
		})
		if err != nil {
			return nil, mapDriveError(ctx, deps, err)
		}
		return &searchDriveOutput{
			CacheControl: "private, no-store",
			LatestSeq:    strconv.FormatInt(results.LatestSeq, 10),
			Body:         results,
		}, nil
	})
}

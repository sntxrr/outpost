package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/drive"
)

type searchNotesInput struct {
	Query    string   `query:"q" maxLength:"1024" doc:"Prefix/accent-insensitive terms, quoted phrases, exclusions, #tag/-#tag shorthand, folder: or tag: filters, or a standalone property equality such as status = draft."`
	Tag      []string `query:"tag,explode" maxItems:"20" required:"false" doc:"Repeatable tag filter with OR semantics; matches notes carrying any specified tag or a nested descendant. Case-insensitive."`
	Folder   string   `query:"folder" maxLength:"1024" doc:"Optional Workspace-relative folder path prefix."`
	FolderID string   `query:"folder_id" maxLength:"64" doc:"Optional Drive folder ID scoping search to its subtree."`
	Sort     string   `query:"sort" enum:"relevance,newest,oldest,name" doc:"Result ordering. Name uses the filename. Defaults to relevance."`
	Cursor   string   `query:"cursor" maxLength:"4096" doc:"Opaque cursor for this search. Pages reflect the live index."`
	Limit    int      `query:"limit" default:"50" minimum:"1" maximum:"200"`
}

type searchNotesOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         drive.NoteSearchResults
}

func registerNotesSearch(api huma.API, deps Dependencies) {
	op := accountOperation("searchNotes", http.MethodGet, notesBasePath+"/search", "Search registered Notes in the authenticated Workspace", "Notes")
	op.Description = "Searches Note titles, filenames, headings, tags, aliases, paths, top-level property names and scalar values, and available Markdown text. Only visible, active Notes in the Workspace Notes tree are eligible."
	op.Errors = append(op.Errors, http.StatusNotFound, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	huma.Register(api, op, func(ctx context.Context, input *searchNotesInput) (*searchNotesOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		results, err := svc.SearchNotes(ctx, principal.WorkspaceID, drive.NoteSearchOptions{
			Query: input.Query, Tags: input.Tag, Folder: input.Folder, FolderID: input.FolderID,
			Sort: input.Sort, Cursor: input.Cursor, Limit: input.Limit,
		})
		if err != nil {
			return nil, mapNoteError(ctx, deps, err)
		}
		return &searchNotesOutput{CacheControl: "private, no-store", Body: results}, nil
	})
}

type suggestNotePropertiesInput struct {
	Query string `query:"q" maxLength:"1024" doc:"Case-insensitive prefix of a top-level property name."`
}

type suggestNotePropertiesOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		Names []string `json:"names" doc:"Up to 20 matching names with their existing spelling."`
	}
}

func registerNotePropertySuggestions(api huma.API, deps Dependencies) {
	op := accountOperation("suggestNoteProperties", http.MethodGet, notesBasePath+"/property-suggestions",
		"Suggest property names in the authenticated Workspace Notes tree", "Notes")
	op.Errors = append(op.Errors, http.StatusServiceUnavailable)
	huma.Register(api, op, func(ctx context.Context, input *suggestNotePropertiesInput) (*suggestNotePropertiesOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		names, err := svc.SuggestNotePropertyNames(ctx, principal.WorkspaceID, input.Query)
		if err != nil {
			return nil, mapNoteError(ctx, deps, err)
		}
		out := &suggestNotePropertiesOutput{CacheControl: "private, no-store"}
		out.Body.Names = names
		return out, nil
	})
}

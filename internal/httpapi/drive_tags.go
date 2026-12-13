package httpapi

import (
	"context"
	"net/http"
	"strconv"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
)

const driveTagsPath = "/api/v1/drive/tags"

type listDriveTagsInput struct {
	Sort   string `query:"sort" default:"name" enum:"name,count" doc:"Tag ordering: name (alphabetical path) or count (most-used descending, tie-broken alphabetically by path)."`
	Cursor string `query:"cursor" maxLength:"4096" doc:"Opaque pagination cursor."`
	Limit  int    `query:"limit" default:"50" minimum:"1" maximum:"200"`
}

type driveTagsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         drive.DriveTagList
}

type setDriveItemTagsInput struct {
	ID         string `path:"id" doc:"Type-prefixed Drive item ID."`
	ShowHidden bool   `query:"show_hidden" doc:"Allow an indexed item shown only when hidden files are included."`
	Body       struct {
		Tags []string `json:"tags" maxItems:"200" doc:"Whole-list replacement of explicit Drive tags (case-folded, leading # stripped, up to 50 distinct tags). Pass an empty array to clear explicit tags."`
	}
}

type driveItemTagsOutput struct {
	CacheControl string `header:"Cache-Control"`
	LatestSeq    string `header:"X-Outpost-Latest-Seq" doc:"Latest workspace_changes sequence number visible after this tag update."`
	Body         drive.ItemTags
}

type bulkUpdateDriveItemTagsInput struct {
	Body struct {
		ItemIDs    []string `json:"item_ids" minItems:"1" maxItems:"100" doc:"1 to 100 Drive item IDs to update atomically."`
		Add        []string `json:"add,omitempty" maxItems:"200" doc:"Explicit Drive tags to add to each selected item (up to 50 distinct tags per item)."`
		Remove     []string `json:"remove,omitempty" maxItems:"200" doc:"Explicit Drive tags to remove from each selected item."`
		ShowHidden bool     `json:"show_hidden,omitempty" doc:"Allow indexed items shown only when hidden files are included."`
	}
}

type bulkUpdateDriveItemTagsOutput struct {
	CacheControl string `header:"Cache-Control"`
	LatestSeq    string `header:"X-Outpost-Latest-Seq" doc:"Latest workspace_changes sequence number visible after this bulk tag update."`
	Body         drive.BulkTagResult
}

func registerDriveTags(api huma.API, deps Dependencies) {
	listOp := accountOperation("listDriveTags", http.MethodGet, driveTagsPath, "List nested Drive tags and active item counts", "Drive")
	listOp.Errors = append(listOp.Errors, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	huma.Register(api, listOp, func(ctx context.Context, input *listDriveTagsInput) (*driveTagsOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		tags, err := svc.ListDriveTags(ctx, principal.WorkspaceID, drive.DriveTagListOptions{
			Sort:   input.Sort,
			Cursor: input.Cursor,
			Limit:  input.Limit,
		})
		if err != nil {
			return nil, mapDriveError(ctx, deps, err)
		}
		return &driveTagsOutput{
			CacheControl: "private, no-store",
			Body:         tags,
		}, nil
	})

	setOp := driveWriteOperation("setDriveItemTags", http.MethodPut, driveItemsPath+"/{id}/tags", "Replace explicit Drive tags on an item")
	setOp.Description = "Replaces all explicit Drive tags stored in outpost.db for a Drive file or folder without modifying file bytes. Rejects Markdown files inside active Note Folders with 422."
	huma.Register(api, setOp, func(ctx context.Context, input *setDriveItemTagsInput) (*driveItemTagsOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		accounts, err := availableAuth(deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.SetItemTags(ctx, principal.WorkspaceID, input.ID, input.Body.Tags, input.ShowHidden,
			func(ctx context.Context, q *sqlcgen.Queries) error {
				return accounts.AuthorizeMutation(ctx, q, principal, false, false)
			})
		if err != nil {
			return nil, mapDriveError(ctx, deps, err)
		}
		return &driveItemTagsOutput{
			CacheControl: "private, no-store",
			LatestSeq:    strconv.FormatInt(res.LatestSeq, 10),
			Body:         res,
		}, nil
	})

	bulkOp := driveWriteOperation("bulkUpdateDriveItemTags", http.MethodPost, driveItemsPath+"/tags", "Add or remove explicit Drive tags across multiple items")
	bulkOp.Description = "Atomically adds and/or removes explicit Drive tags across 1 to 100 Drive files and folders, enforcing the 50-explicit-tag cap per item. Note Folder Markdown items are skipped in mixed selections and rejected with 422 when selected alone."
	huma.Register(api, bulkOp, func(ctx context.Context, input *bulkUpdateDriveItemTagsInput) (*bulkUpdateDriveItemTagsOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		accounts, err := availableAuth(deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.BulkUpdateItemTags(ctx, principal.WorkspaceID, drive.BulkTagInput{
			ItemIDs:    input.Body.ItemIDs,
			Add:        input.Body.Add,
			Remove:     input.Body.Remove,
			ShowHidden: input.Body.ShowHidden,
		}, func(ctx context.Context, q *sqlcgen.Queries) error {
			return accounts.AuthorizeMutation(ctx, q, principal, false, false)
		})
		if err != nil {
			return nil, mapDriveError(ctx, deps, err)
		}
		return &bulkUpdateDriveItemTagsOutput{
			CacheControl: "private, no-store",
			LatestSeq:    strconv.FormatInt(res.LatestSeq, 10),
			Body:         res,
		}, nil
	})
}

package httpapi

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strconv"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const driveItemsPath = "/api/v1/drive/items"

type driveListInput struct {
	View        string `query:"view" enum:"folder,recent,starred" doc:"Collection to list. Recent shows files by modification time and excludes external tool directories."`
	Sort        string `query:"sort" enum:"name,modified,size,type" doc:"Sort within folders and files. Folders always come first."`
	Order       string `query:"order" enum:"asc,desc" doc:"Sort direction. Modified defaults to descending."`
	ShowHidden  bool   `query:"show_hidden" doc:"Include discovered dotfiles and tool folders. Internal Trash and transient files are always excluded."`
	ParentID    string `query:"parent_id" doc:"Parent folder ID. Omit to list the Workspace root."`
	FoldersOnly bool   `query:"folders_only" doc:"Return folders only for folder tree navigation."`
	Recursive   bool   `query:"recursive" doc:"Return a flat, SQLite-only snapshot of all live Drive items in the Workspace, keyset-paginated by stable item ID."`
	Cursor      string `query:"cursor" maxLength:"4096" doc:"Opaque cursor returned by this listing."`
	Limit       int    `query:"limit" minimum:"1" maximum:"1000" doc:"Page size. Defaults to 50 (max 200) for standard views, or 500 (max 1000) when recursive=true."`
}

type driveListOutput struct {
	CacheControl string `header:"Cache-Control"`
	LatestSeq    string `header:"X-Outpost-Latest-Seq" doc:"Latest workspace_changes sequence number visible in this listing snapshot."`
	Body         drive.Listing
}

type driveBrowsableItemInput struct {
	ID         string `path:"id" doc:"Type-prefixed Drive item ID."`
	ShowHidden bool   `query:"show_hidden" doc:"Allow an indexed item shown only when hidden files are included."`
}

type driveItemGetOutput struct {
	CacheControl string `header:"Cache-Control"`
	LatestSeq    string `header:"X-Outpost-Latest-Seq" doc:"Latest workspace_changes sequence number visible in this item snapshot."`
	Body         drive.Item
}

type driveFolderSummaryInput struct {
	ID         string `path:"id" doc:"Type-prefixed Drive folder ID."`
	ShowHidden bool   `query:"show_hidden" doc:"Count discovered dotfiles and tool folders, and allow a folder shown only when hidden files are included. Internal Trash and transient files are always excluded."`
}

type driveFolderSummaryOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         drive.FolderSummary
}

type driveItemOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         drive.Item
}

type createDriveFolderInput struct {
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional retry key, retained for 24 hours."`
	Body           struct {
		ParentID      string `json:"parent_id,omitempty" doc:"Omit for the Workspace root."`
		Name          string `json:"name" minLength:"1"`
		ReuseExisting bool   `json:"reuse_existing,omitempty" doc:"Return a matching existing folder for an upload batch. A file occupying the name still conflicts."`
	}
}

type createDriveFolderOutput struct {
	Status       int
	CacheControl string `header:"Cache-Control"`
	Body         drive.Item
}

type renameDriveItemInput struct {
	ID             string `path:"id" doc:"Type-prefixed Drive item ID."`
	IfMatch        string `header:"If-Match" required:"false" doc:"Optional strong write_etag precondition. Returns 412 version_conflict if the file changed in storage."`
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key, retained for 24 hours."`
	Body           struct {
		Name string `json:"name" minLength:"1"`
	}
}

type transferDriveItemsInput struct {
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key, retained for 24 hours."`
	Body           struct {
		DestinationID     string            `json:"destination_id,omitempty" doc:"Omit for the Workspace root."`
		ItemIDs           []string          `json:"item_ids" minItems:"1" maxItems:"100"`
		Operation         string            `json:"operation" enum:"move,copy"`
		ExpectedWriteETag map[string]string `json:"expected_write_etag,omitempty" doc:"Optional map of Drive item ID (subset of item_ids) to expected strong write_etag. Fails the entire batch with 412 version_conflict if any targeted file changed in storage."`
	}
}

func registerDrive(api huma.API, deps Dependencies) {
	list := accountOperation("listDriveItems", http.MethodGet, driveItemsPath, "List Drive items in the authenticated Workspace", "Drive")
	list.Errors = append(list.Errors, http.StatusBadRequest, http.StatusNotFound, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	huma.Register(api, list, func(ctx context.Context, input *driveListInput) (*driveListOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		listing, err := svc.ListView(ctx, principal.WorkspaceID, drive.ListOptions{
			ParentID: input.ParentID, FoldersOnly: input.FoldersOnly, Recursive: input.Recursive, Cursor: input.Cursor, Limit: input.Limit,
			View: input.View, Sort: input.Sort, Order: input.Order, ShowHidden: input.ShowHidden,
		})
		if err != nil {
			return nil, mapDriveError(ctx, deps, err)
		}
		return &driveListOutput{
			CacheControl: "private, no-store",
			LatestSeq:    strconv.FormatInt(listing.LatestSeq, 10),
			Body:         listing,
		}, nil
	})

	get := accountOperation("getDriveItem", http.MethodGet, driveItemsPath+"/{id}", "Get an item in the authenticated Workspace", "Drive")
	get.Errors = append(get.Errors, http.StatusNotFound, http.StatusServiceUnavailable)
	huma.Register(api, get, func(ctx context.Context, input *driveBrowsableItemInput) (*driveItemGetOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		item, err := svc.GetBrowsable(ctx, principal.WorkspaceID, input.ID, input.ShowHidden)
		if err != nil {
			return nil, mapDriveError(ctx, deps, err)
		}
		return &driveItemGetOutput{
			CacheControl: "private, no-store",
			LatestSeq:    strconv.FormatInt(item.LatestSeq, 10),
			Body:         item,
		}, nil
	})

	summary := accountOperation("getDriveFolderSummary", http.MethodGet, driveItemsPath+"/{id}/summary", "Count everything inside a Drive folder", "Drive")
	summary.Description = "Returns live recursive file and folder counts and total file bytes for a folder, from the Drive index. " +
		"Trash is never counted; hidden files and tool folders count only with show_hidden."
	summary.Errors = append(summary.Errors, http.StatusNotFound, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	huma.Register(api, summary, func(ctx context.Context, input *driveFolderSummaryInput) (*driveFolderSummaryOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		totals, err := svc.FolderSummary(ctx, principal.WorkspaceID, input.ID, input.ShowHidden)
		if err != nil {
			return nil, mapDriveError(ctx, deps, err)
		}
		return &driveFolderSummaryOutput{CacheControl: "private, no-store", Body: totals}, nil
	})

	registerDriveWatch(api, deps)
	registerDriveTrash(api, deps)
	registerDriveSearch(api, deps)
	registerDriveTags(api, deps)
	registerDriveMutations(api, deps)
	registerDriveViewMutations(api, deps)
}

func registerDriveMutations(api huma.API, deps Dependencies) {
	create := driveWriteOperation("createDriveFolder", http.MethodPost, driveItemsPath+"/folders", "Create a Drive folder")
	create.DefaultStatus = http.StatusCreated
	create.Responses = map[string]*huma.Response{"200": {
		Description: "Reused an existing folder",
		Content:     map[string]*huma.MediaType{"application/json": {Schema: registerNamedSchema[drive.Item](api.OpenAPI().Components.Schemas, "Item")}},
		Headers:     map[string]*huma.Param{"Cache-Control": {Schema: &huma.Schema{Type: huma.TypeString}}},
	}}
	create.Middlewares = huma.Middlewares{transactionalCreationWithOptions(deps, false, false, creationOptions{writer: func(workspaceID string) creationWriter {
		if deps.Drive != nil {
			if svc := deps.Drive(); svc != nil {
				return func(ctx context.Context, write func(context.Context, *sqlcgen.Queries) error) error {
					return svc.WriteFolderCreation(ctx, workspaceID, write)
				}
			}
		}
		return nil
	}})}
	huma.Register(api, create, func(ctx context.Context, input *createDriveFolderInput) (*createDriveFolderOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		item, reused, err := svc.CreateFolderTx(ctx, q, principal.WorkspaceID, input.Body.ParentID, input.Body.Name, input.Body.ReuseExisting)
		if err != nil {
			return nil, mapDriveError(ctx, deps, err)
		}
		status := http.StatusCreated
		if reused {
			status = http.StatusOK
		}
		return &createDriveFolderOutput{Status: status, CacheControl: "private, no-store", Body: item}, nil
	})

	rename := driveWriteOperation("renameDriveItem", http.MethodPatch, driveItemsPath+"/{id}", "Rename a Drive folder or file")
	rename.Description = "Renames a Drive item inside its current parent. Send If-Match with the file's write_etag to fail with 412 version_conflict if the file changed remotely, and an optional UUID Idempotency-Key to replay the 200 or S3 202 response safely for 24 hours."
	rename.Errors = append(rename.Errors, http.StatusPreconditionFailed)
	rename.Responses = driveMutationResponses[drive.RenameResult](api, http.StatusOK, "RenameResult")
	rename.Middlewares = huma.Middlewares{driveMutationHeadersMiddleware(api, true)}
	huma.Register(api, rename, func(ctx context.Context, input *renameDriveItemInput) (*driveMutationOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		if input.IfMatch != "" && !strongUploadETag(input.IfMatch) {
			return nil, httpx.NewProblemWithContext(ctx, http.StatusUnprocessableEntity, "invalid_if_match", "Supply one strong ETag.")
		}
		opts, err := driveMutationIdempotencyOptions[drive.RenameResult](
			ctx, deps, principal, http.MethodPatch, driveItemsPath+"/"+input.ID, input.IdempotencyKey,
			struct {
				Name    string `json:"name"`
				IfMatch string `json:"if_match,omitempty"`
			}{
				Name:    input.Body.Name,
				IfMatch: input.IfMatch,
			},
			http.StatusOK,
			"Idempotency-Key was already used with a different Drive rename request.",
		)
		if err != nil {
			return nil, err
		}
		opts.IfMatch = input.IfMatch
		outcome, err := svc.RenameWithOptions(ctx, principal.WorkspaceID, input.ID, input.Body.Name, opts)
		return driveMutationResult(ctx, deps, outcome, err, http.StatusOK)
	})

	transfer := driveWriteOperation("transferDriveItems", http.MethodPost, driveItemsPath+"/transfer", "Move or copy Drive items in the authenticated Workspace")
	transfer.Description = "Validates the selection and destination. Optional per-item expected_write_etag preconditions fail the whole batch with 412 version_conflict if any targeted file changed remotely. Optional UUID Idempotency-Key replays the 200 or S3 202 response for 24 hours. S3 transfers return a durable job. If local storage interrupts publication, committed items are indexed before returning drive_partial_mutation."
	transfer.Errors = append(transfer.Errors, http.StatusPreconditionFailed)
	transfer.Responses = driveMutationResponses[drive.TransferResult](api, http.StatusOK, "TransferResult")
	transfer.Middlewares = huma.Middlewares{driveMutationHeadersMiddleware(api, false)}
	huma.Register(api, transfer, func(ctx context.Context, input *transferDriveItemsInput) (*driveMutationOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		if prob := validateExpectedWriteETags(ctx, input.Body.ItemIDs, input.Body.ExpectedWriteETag); prob != nil {
			return nil, prob
		}
		opts, err := driveMutationIdempotencyOptions[drive.TransferResult](
			ctx, deps, principal, http.MethodPost, driveItemsPath+"/transfer", input.IdempotencyKey,
			struct {
				DestinationID     string            `json:"destination_id,omitempty"`
				ItemIDs           []string          `json:"item_ids"`
				Operation         string            `json:"operation"`
				ExpectedWriteETag map[string]string `json:"expected_write_etag,omitempty"`
			}{
				DestinationID:     input.Body.DestinationID,
				ItemIDs:           input.Body.ItemIDs,
				Operation:         input.Body.Operation,
				ExpectedWriteETag: nonEmptyStringMap(input.Body.ExpectedWriteETag),
			},
			http.StatusOK,
			"Idempotency-Key was already used with a different Drive transfer request.",
		)
		if err != nil {
			return nil, err
		}
		opts.ExpectedWriteETags = input.Body.ExpectedWriteETag
		outcome, err := svc.TransferWithOptions(ctx, principal.WorkspaceID, input.Body.DestinationID, input.Body.ItemIDs, input.Body.Operation == "copy", opts)
		return driveMutationResult(ctx, deps, outcome, err, http.StatusOK)
	})

	registerDriveJobs(api, deps)
}

func driveWriteOperation(id, method, path, summary string) huma.Operation {
	op := accountOperation(id, method, path, summary, "Drive")
	op.Errors = append(op.Errors, http.StatusForbidden, http.StatusNotFound, http.StatusConflict, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	return op
}

func driveWriteOutput(ctx context.Context, deps Dependencies, item drive.Item, err error) (*driveItemOutput, error) {
	if err != nil {
		return nil, mapDriveError(ctx, deps, err)
	}
	return &driveItemOutput{CacheControl: "private, no-store", Body: item}, nil
}

func driveRequest(ctx context.Context, deps Dependencies) (*drive.Service, *authctx.Principal, error) {
	principal, err := requirePrincipal(ctx)
	if err != nil {
		return nil, nil, err
	}
	if deps.Drive != nil {
		if svc := deps.Drive(); svc != nil {
			return svc, principal, nil
		}
	}
	return nil, nil, mapDriveError(ctx, deps, drive.ErrUnavailable)
}

func mapDriveError(ctx context.Context, deps Dependencies, err error) error {
	var problem *Problem
	var conflict *drive.MutationConflict
	var sourceName *drive.TransferNameError
	switch {
	case errors.As(err, &problem) && !errors.Is(err, drive.ErrPartialMutation):
		if problem.RequestID == "" {
			problem.RequestID = logging.RequestIDFromContext(ctx)
		}
		return problem
	case errors.As(err, &conflict) && !errors.Is(err, drive.ErrPartialMutation):
		problem = NewProblem(http.StatusPreconditionFailed, "version_conflict", "The item changed in storage.")
		if conflict.ItemID != "" {
			problem.WithExtension("item_id", conflict.ItemID)
		}
		if conflict.Name != "" {
			problem.WithExtension("existing_name", conflict.Name)
		}
		if conflict.CurrentETag != "" {
			problem.WithExtension("etag", conflict.CurrentETag).
				WithExtension("current_etag", conflict.CurrentETag).
				WithHeader("ETag", conflict.CurrentETag)
		}
		if !conflict.ModifiedAt.IsZero() {
			problem.WithExtension("updated_at", conflict.ModifiedAt)
		}
	case errors.Is(err, authctx.ErrUnauthenticated):
		return mapAuthError(ctx, deps.Logger, err)
	case errors.Is(err, drive.ErrReadOnly):
		problem = NewProblem(http.StatusForbidden, "storage_read_only", "Drive storage for this Workspace is read-only")
	case errors.Is(err, drive.ErrInvalidRecursiveOptions):
		problem = NewProblem(http.StatusUnprocessableEntity, "invalid_drive_view", "Recursive Drive listing cannot be combined with parent_id, non-folder views, folders_only, or custom sort/order")
	case errors.Is(err, drive.ErrInvalidView):
		problem = NewProblem(http.StatusUnprocessableEntity, "invalid_drive_view", "Recent and Starred cannot be restricted to a folder or folders only")
	case errors.Is(err, drive.ErrInvalidTrashFolder):
		problem = NewProblem(http.StatusUnprocessableEntity, "invalid_trash_folder", "Name a folder path inside the Workspace, such as Notes")
	case errors.Is(err, drive.ErrInvalidSearch):
		problem = NewProblem(http.StatusUnprocessableEntity, "invalid_drive_search", "Invalid Drive search parameters")
	case errors.Is(err, drive.ErrInvalidTag):
		problem = NewProblem(http.StatusUnprocessableEntity, "invalid_tag", "Choose valid tag names (letters, numbers, hyphens, underscores, and / segments; not all-numeric)")
	case errors.Is(err, drive.ErrTooManyTags):
		problem = NewProblem(http.StatusUnprocessableEntity, "too_many_tags", "An item can carry at most 50 explicit tags")
	case errors.Is(err, drive.ErrNoteFolderMarkdown):
		problem = NewProblem(http.StatusUnprocessableEntity, "note_folder_markdown", "Markdown files inside a Note Folder are tagged in Notes")
	case errors.Is(err, drive.ErrPartialMutation):
		if deps.Logger != nil {
			logging.FromContext(ctx, deps.Logger).ErrorContext(ctx, "Drive mutation partly committed", "error", err)
		}
		problem = NewProblem(http.StatusInternalServerError, "drive_partial_mutation", "Some changes were saved. Check the affected folders before retrying.")
	case errors.As(err, &sourceName):
		if errors.Is(sourceName, drive.ErrNameTaken) {
			problem = NewProblem(http.StatusConflict, "source_name_conflict",
				fmt.Sprintf("The source contains a name that matches %q across filesystems. Rename one before copying.", sourceName.Path))
		} else {
			problem = NewProblem(http.StatusUnprocessableEntity, "invalid_source_name",
				fmt.Sprintf("Rename %q to a cross-platform filename before transferring it.", sourceName.Path))
		}
	case errors.Is(err, drive.ErrInvalidName):
		problem = NewProblem(http.StatusUnprocessableEntity, "invalid_name", "Choose a filename that works across Windows, macOS, and Linux")
	case errors.Is(err, drive.ErrNotFolder):
		problem = NewProblem(http.StatusUnprocessableEntity, "not_a_folder", "Choose a folder")
	case errors.Is(err, drive.ErrInvalidSelection):
		problem = NewProblem(http.StatusUnprocessableEntity, "invalid_selection", "Select distinct items without including their descendants")
	case errors.Is(err, drive.ErrInvalidDestination):
		problem = NewProblem(http.StatusConflict, "invalid_destination", "Choose a different destination folder")
	case errors.Is(err, drive.ErrStorageBusy):
		problem = NewProblem(http.StatusConflict, "storage_job_conflict", "Check Activity & Uploads for the current storage operation.")
	case errors.Is(err, drive.ErrProtectedNotes):
		problem = NewProblem(http.StatusConflict, "protected_notes", err.Error())
	case errors.Is(err, drive.ErrNameTaken):
		problem = NewProblem(http.StatusConflict, "already_exists", "An item with this name already exists in the destination")
	case errors.Is(err, drive.ErrDestinationChanged):
		problem = NewProblem(http.StatusConflict, "destination_changed", "The destination folder changed while the copy was being prepared. Choose a destination again.")
	case errors.Is(err, drive.ErrSourceChanged):
		problem = NewProblem(http.StatusConflict, "source_changed", "An item changed while it was being copied. Try again.")
	case errors.Is(err, drive.ErrTrashItemMissing):
		problem = NewProblem(http.StatusNotFound, "trash_item_missing", "This item is no longer in Trash storage.")
	case errors.Is(err, drive.ErrUnsafePath), errors.Is(err, drive.ErrNotFound):
		problem = NewProblem(http.StatusNotFound, "not_found", "Drive item not found")
	case errors.Is(err, drive.ErrIndexing):
		problem = NewProblem(http.StatusServiceUnavailable, "drive_indexing", "Drive is indexing this Workspace").
			WithHeader("Retry-After", "1")
	case errors.Is(err, drive.ErrUnavailable):
		problem = NewProblem(http.StatusServiceUnavailable, "storage_unavailable", "Drive storage is unavailable")
	case errors.Is(err, drive.ErrInvalidRecursiveCursor):
		problem = NewProblem(http.StatusBadRequest, "invalid_cursor", "Invalid recursive listing cursor")
		problem.Errors = []FieldError{{Location: "query.cursor", Message: "invalid recursive listing cursor", Code: "invalid_cursor"}}
	case errors.Is(err, pagination.ErrInvalidCursor), errors.Is(err, pagination.ErrInvalidLimit):
		return mapAuthError(ctx, deps.Logger, err)
	default:
		if deps.Logger != nil {
			logging.FromContext(ctx, deps.Logger).ErrorContext(ctx, "Drive request failed", "error", err)
		}
		problem = NewProblem(http.StatusInternalServerError, "internal_error", "could not complete the Drive request")
	}
	problem.RequestID = logging.RequestIDFromContext(ctx)
	return problem
}

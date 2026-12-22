package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/notemeta"
)

const notesBasePath = "/api/v1/notes"

type noteFoldersOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         drive.NoteFolderList
}

type listNotesInput struct {
	View     string   `query:"view" enum:"all,recent" doc:"Optional note view. Recent lists live, non-trashed notes sorted strictly by modified_at descending without pin boosting."`
	Tag      []string `query:"tag,explode" maxItems:"20" required:"false" doc:"Repeatable tag filter with OR semantics; matches notes carrying any specified inline or YAML tag or a nested descendant. Case-insensitive."`
	ParentID string   `query:"parent_id" doc:"Optional Workspace Notes folder or descendant ID."`
	Pinned   bool     `query:"pinned" doc:"List only pinned notes."`
	Preview  bool     `query:"preview" doc:"Include a bounded Markdown prefix for each available note."`
	Direct   bool     `query:"direct" doc:"List only notes directly in the selected folder."`
	Sort     string   `query:"sort" default:"modified" enum:"modified,name,created" doc:"Sort order for the default view (pins come first). Created sorts by the time Outpost first indexed the file."`
	Cursor   string   `query:"cursor" maxLength:"4096" doc:"Opaque pagination cursor."`
	Limit    int      `query:"limit" default:"50" minimum:"1" maximum:"200"`
}

type listNotesOutput struct {
	CacheControl string `header:"Cache-Control"`
	LatestSeq    string `header:"X-Outpost-Latest-Seq" doc:"Latest workspace_changes sequence number visible in this listing snapshot."`
	Body         drive.NoteList
}

type noteBatchInput struct {
	Body struct {
		ItemIDs []string `json:"item_ids" minItems:"1" maxItems:"100" nullable:"false" doc:"Note IDs to read, in the order to return them. Duplicates are read once."`
	}
}

type noteBatchOutput struct {
	CacheControl string `header:"Cache-Control"`
	LatestSeq    string `header:"X-Outpost-Latest-Seq" doc:"Latest workspace_changes sequence number visible before these notes were read."`
	Body         drive.NoteBatch
}

type getNoteInput struct {
	ID string `path:"id" doc:"Shared Drive/Notes item ID."`
}

type noteDocumentOutput struct {
	CacheControl string `header:"Cache-Control"`
	ETag         string `header:"ETag"`
	Body         drive.NoteDocument
}

type createNoteInput struct {
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key, retained for 24 hours."`
	Body           struct {
		ParentID         string `json:"parent_id,omitempty" doc:"Optional destination folder. Defaults to the Workspace Notes folder, or the Drive root when drive_destination is true."`
		Name             string `json:"name,omitempty" doc:"Optional .md filename. Defaults to auto-numbered Untitled.md."`
		AutoNumber       bool   `json:"auto_number,omitempty" doc:"Number the filename when a collision exists."`
		Content          string `json:"content,omitempty" doc:"Optional initial UTF-8 Markdown content."`
		DriveDestination bool   `json:"drive_destination,omitempty" doc:"Allow a visible Drive folder outside the Workspace Notes tree when recovering standalone Markdown."`
		TemplateID       string `json:"template_id,omitempty" maxLength:"64" doc:"Optional Markdown template ID in the configured Templates folder. Use in place of content."`
		TimeZone         string `json:"time_zone,omitempty" maxLength:"128" doc:"IANA time zone for template placeholders. Defaults to UTC."`
	}
}

type saveNoteInput struct {
	ID      string `path:"id" doc:"Shared Drive/Notes item ID."`
	IfMatch string `header:"If-Match" required:"false" doc:"Required strong ETag of the loaded note version."`
	Body    struct {
		Content string `json:"content" doc:"Complete UTF-8 Markdown content to write verbatim."`
	}
}

type renameNoteInput struct {
	ID      string `path:"id" doc:"Shared Drive/Notes item ID."`
	IfMatch string `header:"If-Match" required:"false" doc:"Optional strong ETag guard to prevent adopting an unseen external edit."`
	Body    struct {
		Name string `json:"name" minLength:"1" doc:"Target .md filename within the same folder."`
	}
}

type noteSaveOutput struct {
	CacheControl string `header:"Cache-Control"`
	ETag         string `header:"ETag"`
	Body         drive.NoteSaveResult
}

type noteRenameOutput struct {
	CacheControl string `header:"Cache-Control"`
	ETag         string `header:"ETag"`
	Body         drive.NoteRenameResult
}

type listNoteTagsInput struct {
	Sort   string `query:"sort" default:"name" enum:"name,count" doc:"Tag ordering: name (alphabetical path) or count (most-used descending, tie-broken alphabetically by path)."`
	Cursor string `query:"cursor" maxLength:"4096" doc:"Opaque pagination cursor."`
	Limit  int    `query:"limit" default:"50" minimum:"1" maximum:"200"`
}

type noteTagsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         drive.NoteTagList
}

type noteMetadataOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         notemeta.Metadata
}

func registerNotes(api huma.API, deps Dependencies) {
	registerNotesSearch(api, deps)
	registerNotePropertySuggestions(api, deps)
	registerNoteFolderMutations(api, deps)
	registerNoteAttachments(api, deps)
	registerNoteLinks(api, deps)
	registerScratchpad(api, deps)
	registerInsertTemplate(api, deps)

	tagsOp := accountOperation("listNoteTags", http.MethodGet, notesBasePath+"/tags", "List nested Note tags and counts", "Notes")
	tagsOp.Errors = append(tagsOp.Errors, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	huma.Register(api, tagsOp, func(ctx context.Context, input *listNoteTagsInput) (*noteTagsOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		tags, err := svc.ListNoteTags(ctx, principal.WorkspaceID, drive.NoteTagListOptions{
			Sort: input.Sort, Cursor: input.Cursor, Limit: input.Limit,
		})
		if err != nil {
			return nil, mapNoteError(ctx, deps, err)
		}
		return &noteTagsOutput{CacheControl: "private, no-store", Body: tags}, nil
	})

	metadataOp := accountOperation("getNoteMetadata", http.MethodGet, notesBasePath+"/{id}/metadata", "Read indexed Note metadata", "Notes")
	metadataOp.Errors = append(metadataOp.Errors, http.StatusNotFound, http.StatusServiceUnavailable)
	huma.Register(api, metadataOp, func(ctx context.Context, input *getNoteInput) (*noteMetadataOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		metadata, err := svc.GetNoteMetadata(ctx, principal.WorkspaceID, input.ID)
		if err != nil {
			return nil, mapNoteError(ctx, deps, err)
		}
		return &noteMetadataOutput{CacheControl: "private, no-store", Body: metadata}, nil
	})

	foldersOp := accountOperation("listNoteFolders", http.MethodGet, notesBasePath+"/folders", "Get the Workspace Notes folder and availability", "Notes")
	foldersOp.Errors = append(foldersOp.Errors, http.StatusServiceUnavailable)
	huma.Register(api, foldersOp, func(ctx context.Context, _ *struct{}) (*noteFoldersOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		folders, err := svc.ListNoteFolders(ctx, principal.WorkspaceID)
		if err != nil {
			return nil, mapNoteError(ctx, deps, err)
		}
		return &noteFoldersOutput{CacheControl: "private, no-store", Body: folders}, nil
	})

	listOp := accountOperation("listNotes", http.MethodGet, notesBasePath, "List Markdown notes in the Workspace Notes tree", "Notes")
	listOp.Errors = append(listOp.Errors, http.StatusNotFound, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	huma.Register(api, listOp, func(ctx context.Context, input *listNotesInput) (*listNotesOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		listing, err := svc.ListNotes(ctx, principal.WorkspaceID, drive.NoteListOptions{
			View: input.View, ParentID: input.ParentID, Tags: input.Tag, Pinned: input.Pinned, Direct: input.Direct, Preview: input.Preview, Sort: input.Sort, Cursor: input.Cursor, Limit: input.Limit,
		})
		if err != nil {
			return nil, mapNoteError(ctx, deps, err)
		}
		return &listNotesOutput{
			CacheControl: "private, no-store",
			LatestSeq:    strconv.FormatInt(listing.LatestSeq, 10),
			Body:         listing,
		}, nil
	})

	batchOp := accountOperation("getNotesBatch", http.MethodPost, notesBasePath+"/batch", "Read the full content of several Markdown notes", "Notes")
	batchOp.Description = "Returns notes in request order with their content, pin state, title, tags and headings. " +
		"A response carries at most 8 MiB of note content: notes past that budget are listed in truncated_ids to request again. " +
		"The first note returned is always whole, up to the 10 MiB note limit, so each request makes progress. " +
		"IDs that are not readable Markdown notes in this Workspace are listed in missing_ids."
	batchOp.Errors = append(batchOp.Errors, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	huma.Register(api, batchOp, func(ctx context.Context, input *noteBatchInput) (*noteBatchOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		batch, err := svc.GetNotesBatch(ctx, principal.WorkspaceID, input.Body.ItemIDs)
		if err != nil {
			return nil, mapNoteError(ctx, deps, err)
		}
		return &noteBatchOutput{
			CacheControl: "private, no-store",
			LatestSeq:    strconv.FormatInt(batch.LatestSeq, 10),
			Body:         batch,
		}, nil
	})

	createOp := accountOperation("createNote", http.MethodPost, notesBasePath, "Create a Markdown note in the Workspace Notes tree", "Notes")
	createOp.DefaultStatus = http.StatusCreated
	createOp.MaxBodyBytes = drive.MaxNoteBytes + (64 << 10)
	createOp.Errors = append(createOp.Errors, http.StatusNotFound, http.StatusConflict, http.StatusRequestEntityTooLarge, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	huma.Register(api, createOp, func(ctx context.Context, input *createNoteInput) (*noteDocumentOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		accounts, err := availableAuth(deps)
		if err != nil {
			return nil, err
		}
		var key string
		if input.IdempotencyKey != "" {
			parsed, valid := httpx.ParseIdempotencyKey([]string{input.IdempotencyKey})
			if !valid {
				p := NewProblem(http.StatusUnprocessableEntity, "invalid_idempotency_key", "Supply one Idempotency-Key in UUID format.")
				p.RequestID = logging.RequestIDFromContext(ctx)
				return nil, p
			}
			key = parsed
		}
		if key != "" && (deps.Store == nil || deps.Store() == nil || deps.Crypto == nil || deps.Crypto() == nil) {
			return nil, mapNoteError(ctx, deps, drive.ErrUnavailable)
		}

		options := drive.NoteCreateOptions{
			AutoNumber:       input.Body.AutoNumber,
			DriveDestination: input.Body.DriveDestination,
			Before: func(ctx context.Context, q *sqlcgen.Queries) (*drive.NoteDocument, error) {
				if err := accounts.AuthorizeMutation(ctx, q, principal, false, false); err != nil {
					return nil, mapAuthError(ctx, deps.Logger, err)
				}
				return nil, nil
			},
		}
		if input.Body.TemplateID != "" {
			if input.Body.Content != "" {
				return nil, mapNoteError(ctx, deps, NewProblem(http.StatusUnprocessableEntity, "template_with_content", "Choose a template or provide initial Markdown content."))
			}
			now, err := noteLocalTime(deps.Clock.Now(), input.Body.TimeZone)
			if err != nil {
				return nil, mapNoteError(ctx, deps, err)
			}
			settingsSvc, err := availableSettings(deps)
			if err != nil {
				return nil, err
			}
			prefs, err := settingsSvc.Preferences(ctx, principal.WorkspaceID)
			if err != nil {
				return nil, mapSettingsError(ctx, deps.Logger, err)
			}
			options.Template = drive.NoteTemplate{ID: input.Body.TemplateID, FolderID: prefs.NotesTemplatesFolderID, At: now}
		}
		if key != "" {
			rawReq, _ := json.Marshal(input.Body)
			sum := sha256.Sum256(rawReq)
			hash := hex.EncodeToString(sum[:])
			cacheKey := httpx.IdempotencyKey{
				WorkspaceID: principal.WorkspaceID, Method: http.MethodPost, Path: notesBasePath, Key: key,
			}
			authorize := options.Before
			options.Before = func(ctx context.Context, q *sqlcgen.Queries) (*drive.NoteDocument, error) {
				if _, err := authorize(ctx, q); err != nil {
					return nil, err
				}
				return replayNoteCreate(ctx, deps, q, principal.UserID, cacheKey, hash)
			}
			options.Remember = func(ctx context.Context, q *sqlcgen.Queries, doc drive.NoteDocument) error {
				return rememberNoteCreate(ctx, deps, q, cacheKey, principal.UserID, hash, doc)
			}
		}

		doc, err := svc.CreateNote(ctx, principal.WorkspaceID, input.Body.ParentID, input.Body.Name, []byte(input.Body.Content), options)
		if err != nil {
			return nil, mapNoteError(ctx, deps, err)
		}
		return &noteDocumentOutput{CacheControl: "private, no-store", ETag: doc.ETag, Body: doc}, nil
	})

	getOp := accountOperation("getNote", http.MethodGet, notesBasePath+"/{id}", "Read a Markdown note or standalone Drive Markdown file", "Notes")
	getOp.Errors = append(getOp.Errors, http.StatusNotFound, http.StatusRequestEntityTooLarge, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	huma.Register(api, getOp, func(ctx context.Context, input *getNoteInput) (*noteDocumentOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		doc, err := svc.GetNote(ctx, principal.WorkspaceID, input.ID)
		if err != nil {
			return nil, mapNoteError(ctx, deps, err)
		}
		return &noteDocumentOutput{CacheControl: "private, no-store", ETag: doc.ETag, Body: doc}, nil
	})

	saveOp := accountOperation("saveNote", http.MethodPut, notesBasePath+"/{id}", "Conditionally save Markdown note content against the live Storage Backend version", "Notes")
	saveOp.MaxBodyBytes = drive.MaxNoteBytes + (64 << 10)
	saveOp.Errors = append(saveOp.Errors, http.StatusNotFound, http.StatusPreconditionFailed, http.StatusRequestEntityTooLarge, http.StatusUnprocessableEntity, http.StatusPreconditionRequired, http.StatusServiceUnavailable)
	huma.Register(api, saveOp, func(ctx context.Context, input *saveNoteInput) (*noteSaveOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		accounts, err := availableAuth(deps)
		if err != nil {
			return nil, err
		}
		if input.IfMatch == "" {
			p := NewProblem(http.StatusPreconditionRequired, "if_match_required", "Send the current strong ETag in If-Match to save a note.")
			p.RequestID = logging.RequestIDFromContext(ctx)
			return nil, p
		}
		if !strongUploadETag(input.IfMatch) {
			p := NewProblem(http.StatusUnprocessableEntity, "invalid_if_match", "Supply one strong ETag in If-Match.")
			p.RequestID = logging.RequestIDFromContext(ctx)
			return nil, p
		}
		result, err := svc.SaveNoteContent(ctx, principal.WorkspaceID, input.ID, input.IfMatch, []byte(input.Body.Content),
			func(ctx context.Context, q *sqlcgen.Queries) error {
				return accounts.AuthorizeMutation(ctx, q, principal, false, false)
			})
		if err != nil {
			return nil, mapNoteError(ctx, deps, err)
		}
		return &noteSaveOutput{CacheControl: "private, no-store", ETag: result.ETag, Body: result}, nil
	})

	renameOp := accountOperation("renameNote", http.MethodPatch, notesBasePath+"/{id}", "Rename a Markdown note and update incoming links", "Notes")
	renameOp.Errors = append(renameOp.Errors, http.StatusNotFound, http.StatusConflict, http.StatusPreconditionFailed, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	huma.Register(api, renameOp, func(ctx context.Context, input *renameNoteInput) (*noteRenameOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		accounts, err := availableAuth(deps)
		if err != nil {
			return nil, err
		}
		if input.IfMatch != "" && !strongUploadETag(input.IfMatch) {
			p := NewProblem(http.StatusUnprocessableEntity, "invalid_if_match", "Supply one strong ETag in If-Match.")
			p.RequestID = logging.RequestIDFromContext(ctx)
			return nil, p
		}
		result, err := svc.RenameNote(ctx, principal.WorkspaceID, input.ID, input.Body.Name, input.IfMatch,
			func(ctx context.Context, q *sqlcgen.Queries) error {
				return accounts.AuthorizeMutation(ctx, q, principal, false, false)
			})
		if err != nil {
			return nil, mapNoteError(ctx, deps, err)
		}
		return &noteRenameOutput{CacheControl: "private, no-store", ETag: result.ETag, Body: result}, nil
	})
}

type scratchpadOutput struct {
	CacheControl string `header:"Cache-Control"`
	ETag         string `header:"ETag"`
	Body         drive.ScratchpadDocument
}

type saveScratchpadInput struct {
	IfMatch string `header:"If-Match" required:"false" doc:"Required strong ETag of the loaded Scratchpad version."`
	Body    struct {
		Content string `json:"content" doc:"Complete UTF-8 Markdown Scratchpad content to write verbatim."`
	}
}

type appendScratchpadInput struct {
	IdempotencyKey string `header:"Idempotency-Key" required:"true" doc:"Required UUID retry key, retained for 24 hours."`
	Body           struct {
		Text string `json:"text" minLength:"1" doc:"Non-empty UTF-8 Markdown text to append to the Scratchpad."`
	}
}

func registerScratchpad(api huma.API, deps Dependencies) {
	getOp := accountOperation("getScratchpad", http.MethodGet, notesBasePath+"/scratchpad", "Read the Workspace's private Scratchpad", "Notes")
	getOp.Errors = append(getOp.Errors, http.StatusRequestEntityTooLarge, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	huma.Register(api, getOp, func(ctx context.Context, _ *struct{}) (*scratchpadOutput, error) {
		svc, p, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		doc, err := svc.GetScratchpad(ctx, p.WorkspaceID)
		if err != nil {
			return nil, mapNoteError(ctx, deps, err)
		}
		return &scratchpadOutput{CacheControl: "private, no-store", ETag: doc.ETag, Body: doc}, nil
	})

	saveOp := accountOperation("saveScratchpad", http.MethodPut, notesBasePath+"/scratchpad", "Conditionally save the Workspace's private Scratchpad", "Notes")
	saveOp.MaxBodyBytes = drive.MaxNoteBytes + (64 << 10)
	saveOp.Errors = append(saveOp.Errors, http.StatusForbidden, http.StatusPreconditionFailed, http.StatusRequestEntityTooLarge, http.StatusUnprocessableEntity, http.StatusPreconditionRequired, http.StatusServiceUnavailable)
	huma.Register(api, saveOp, func(ctx context.Context, input *saveScratchpadInput) (*scratchpadOutput, error) {
		svc, p, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		accounts, err := availableAuth(deps)
		if err != nil {
			return nil, err
		}
		if input.IfMatch == "" {
			prob := NewProblem(http.StatusPreconditionRequired, "if_match_required", "Send the current strong ETag in If-Match to save the Scratchpad.")
			prob.RequestID = logging.RequestIDFromContext(ctx)
			return nil, prob
		}
		if !strongUploadETag(input.IfMatch) {
			prob := NewProblem(http.StatusUnprocessableEntity, "invalid_if_match", "Supply one strong ETag in If-Match.")
			prob.RequestID = logging.RequestIDFromContext(ctx)
			return nil, prob
		}
		doc, err := svc.SaveScratchpad(ctx, p.WorkspaceID, input.IfMatch, []byte(input.Body.Content),
			func(ctx context.Context, q *sqlcgen.Queries) error {
				if err := accounts.AuthorizeMutation(ctx, q, p, false, false); err != nil {
					return mapAuthError(ctx, deps.Logger, err)
				}
				return nil
			})
		if err != nil {
			return nil, mapNoteError(ctx, deps, err)
		}
		return &scratchpadOutput{CacheControl: "private, no-store", ETag: doc.ETag, Body: doc}, nil
	})

	appendOp := accountOperation("appendScratchpad", http.MethodPost, notesBasePath+"/scratchpad/append", "Append text to the Workspace's private Scratchpad", "Notes")
	appendOp.Description = "Atomically appends non-empty UTF-8 Markdown text to the Workspace's private Scratchpad under the server lock, inserting a newline separator when existing content is non-empty and does not end with a newline. Requires a UUID Idempotency-Key header retained for 24 hours."
	appendOp.MaxBodyBytes = drive.MaxNoteBytes + (64 << 10)
	appendOp.Errors = append(appendOp.Errors, http.StatusForbidden, http.StatusConflict, http.StatusRequestEntityTooLarge, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	appendOp.Middlewares = huma.Middlewares{func(hc huma.Context, next func(huma.Context)) {
		r, _ := humachi.Unwrap(hc)
		if r != nil {
			key, valid := httpx.ParseIdempotencyKey(r.Header.Values("Idempotency-Key"))
			if !valid || key == "" {
				p := NewProblem(http.StatusUnprocessableEntity, "invalid_idempotency_key", "Supply one Idempotency-Key in UUID format.")
				p.RequestID = logging.RequestIDFromContext(hc.Context())
				_ = huma.WriteErr(api, hc, p.Status, p.Detail, p)
				return
			}
		}
		next(hc)
	}}
	huma.Register(api, appendOp, func(ctx context.Context, input *appendScratchpadInput) (*scratchpadOutput, error) {
		svc, p, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		accounts, err := availableAuth(deps)
		if err != nil {
			return nil, err
		}
		key, valid := httpx.ParseIdempotencyKey([]string{input.IdempotencyKey})
		if !valid || key == "" {
			prob := NewProblem(http.StatusUnprocessableEntity, "invalid_idempotency_key", "Supply one Idempotency-Key in UUID format.")
			prob.RequestID = logging.RequestIDFromContext(ctx)
			return nil, prob
		}
		if deps.Store == nil || deps.Store() == nil || deps.Crypto == nil || deps.Crypto() == nil {
			return nil, mapNoteError(ctx, deps, drive.ErrUnavailable)
		}

		rawReq, err := json.Marshal(input.Body)
		if err != nil {
			return nil, err
		}
		sum := sha256.Sum256(rawReq)
		hash := hex.EncodeToString(sum[:])
		cacheKey := httpx.IdempotencyKey{
			WorkspaceID: p.WorkspaceID,
			Method:      http.MethodPost,
			Path:        notesBasePath + "/scratchpad/append",
			Key:         key,
		}

		doc, err := svc.AppendScratchpad(ctx, p.WorkspaceID, input.Body.Text, drive.ScratchpadAppendOptions{
			Authorize: func(ctx context.Context, q *sqlcgen.Queries) error {
				if err := accounts.AuthorizeMutation(ctx, q, p, false, false); err != nil {
					return mapAuthError(ctx, deps.Logger, err)
				}
				return nil
			},
			Before: func(ctx context.Context, q *sqlcgen.Queries) (*drive.ScratchpadDocument, error) {
				return replayScratchpadAppend(ctx, deps, q, p.UserID, cacheKey, hash)
			},
			Remember: func(ctx context.Context, q *sqlcgen.Queries, doc drive.ScratchpadDocument) error {
				return rememberScratchpadAppend(ctx, deps, q, cacheKey, p.UserID, hash, doc)
			},
		})
		if err != nil {
			return nil, mapNoteError(ctx, deps, err)
		}
		return &scratchpadOutput{CacheControl: "private, no-store", ETag: doc.ETag, Body: doc}, nil
	})
}

func mapNoteError(ctx context.Context, deps Dependencies, err error) error {
	var problem *Problem
	var conflict *drive.UploadConflict
	switch {
	case errors.As(err, &problem) && !errors.Is(err, drive.ErrPartialMutation):
		if problem.RequestID == "" {
			problem.RequestID = logging.RequestIDFromContext(ctx)
		}
		return problem
	case errors.As(err, &conflict) && conflict.Stale && !errors.Is(err, drive.ErrPartialMutation):
		p := NewProblem(http.StatusPreconditionFailed, "version_conflict", "This note changed in storage.")
		if conflict.Name != "" {
			p.WithExtension("existing_name", conflict.Name)
		}
		if conflict.ETag != "" {
			p.WithExtension("etag", conflict.ETag).
				WithExtension("current_etag", conflict.ETag).
				WithExtension("updated_at", conflict.ModifiedAt).
				WithHeader("ETag", conflict.ETag)
		}
		p.RequestID = logging.RequestIDFromContext(ctx)
		return p
	case errors.Is(err, drive.ErrWikilinkUnavailable):
		p := NewProblem(http.StatusConflict, "wikilink_unavailable", "This link already resolves, is ambiguous, or cannot create a Note at its destination.")
		p.RequestID = logging.RequestIDFromContext(ctx)
		return p
	case errors.Is(err, drive.ErrUnknownNoteView):
		p := NewProblem(http.StatusUnprocessableEntity, "invalid_note_view", "Choose a valid note view (all or recent).")
		p.RequestID = logging.RequestIDFromContext(ctx)
		return p
	case errors.Is(err, drive.ErrInvalidNoteView):
		p := NewProblem(http.StatusUnprocessableEntity, "invalid_note_view", "Recent view cannot be combined with folder, pinned, tag, or non-modified sort filters.")
		p.RequestID = logging.RequestIDFromContext(ctx)
		return p
	case errors.Is(err, drive.ErrInvalidNoteTag):
		p := NewProblem(http.StatusUnprocessableEntity, "invalid_note_tag", "Supply a valid Note tag.")
		p.RequestID = logging.RequestIDFromContext(ctx)
		return p
	case errors.Is(err, drive.ErrEmptyScratchpadAppend):
		p := NewProblem(http.StatusUnprocessableEntity, "validation_failed", "Supply non-empty Markdown text to append to the Scratchpad.")
		p.RequestID = logging.RequestIDFromContext(ctx)
		return p
	case errors.Is(err, drive.ErrNoteTooLarge):
		p := NewProblem(http.StatusRequestEntityTooLarge, "note_too_large", "This Markdown file exceeds the editable size limit.")
		p.RequestID = logging.RequestIDFromContext(ctx)
		return p
	case errors.Is(err, drive.ErrNotMarkdown):
		p := NewProblem(http.StatusUnprocessableEntity, "not_markdown", "Only Markdown (.md) files can be opened in the note editor.")
		p.RequestID = logging.RequestIDFromContext(ctx)
		return p
	case errors.Is(err, drive.ErrNoteTemplateNotFound):
		p := NewProblem(http.StatusNotFound, "note_template_not_found", "Choose an available Markdown file in the configured Templates folder.")
		p.RequestID = logging.RequestIDFromContext(ctx)
		return p
	case errors.Is(err, drive.ErrInvalidUTF8):
		p := NewProblem(http.StatusUnprocessableEntity, "invalid_utf8", "This Markdown file contains non-UTF-8 bytes and cannot be edited here.")
		p.RequestID = logging.RequestIDFromContext(ctx)
		return p
	case errors.Is(err, drive.ErrNoNoteFolder):
		p := NewProblem(http.StatusConflict, "no_note_folder", "The Workspace Notes folder is unavailable.")
		p.RequestID = logging.RequestIDFromContext(ctx)
		return p
	case errors.Is(err, drive.ErrContentChanged):
		p := NewProblem(http.StatusConflict, "content_changed", "The note changed while it was being read. Try again.")
		p.RequestID = logging.RequestIDFromContext(ctx)
		return p
	default:
		return mapDriveError(ctx, deps, err)
	}
}

func replayNoteCreate(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, userID string, cacheKey httpx.IdempotencyKey, hash string) (*drive.NoteDocument, error) {
	replay, err := idempotencyEngine(deps).LoadReplay(ctx, q, httpx.ReplayRequest{
		UserID:      userID,
		Key:         cacheKey,
		RequestHash: hash,
		ReuseDetail: "Idempotency-Key was already used with a different note request.",
	})
	if err != nil || replay == nil {
		return nil, err
	}
	var doc drive.NoteDocument
	if err := json.Unmarshal(replay.Body, &doc); err != nil {
		return nil, err
	}
	return &doc, nil
}

func rememberNoteCreate(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, cacheKey httpx.IdempotencyKey, userID, hash string, doc drive.NoteDocument) error {
	raw, err := json.Marshal(doc)
	if err != nil {
		return err
	}
	return idempotencyEngine(deps).Remember(ctx, q, httpx.RememberRequest{
		UserID:      userID,
		Key:         cacheKey,
		RequestHash: hash,
		Status:      http.StatusCreated,
		Body:        raw,
	})
}

func replayScratchpadAppend(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, userID string, cacheKey httpx.IdempotencyKey, hash string) (*drive.ScratchpadDocument, error) {
	replay, err := idempotencyEngine(deps).LoadReplay(ctx, q, httpx.ReplayRequest{
		UserID:      userID,
		Key:         cacheKey,
		RequestHash: hash,
		ReuseDetail: "Idempotency-Key was already used with a different Scratchpad append request.",
	})
	if err != nil || replay == nil {
		return nil, err
	}
	var doc drive.ScratchpadDocument
	if err := json.Unmarshal(replay.Body, &doc); err != nil {
		return nil, err
	}
	return &doc, nil
}

func rememberScratchpadAppend(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, cacheKey httpx.IdempotencyKey, userID, hash string, doc drive.ScratchpadDocument) error {
	raw, err := json.Marshal(doc)
	if err != nil {
		return err
	}
	return idempotencyEngine(deps).Remember(ctx, q, httpx.RememberRequest{
		UserID:      userID,
		Key:         cacheKey,
		RequestHash: hash,
		Status:      http.StatusOK,
		Body:        raw,
	})
}

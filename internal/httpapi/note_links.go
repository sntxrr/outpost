package httpapi

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
)

type resolveWikilinkInput struct {
	ID     string `path:"id" doc:"Shared Drive/Notes item ID of the referring Note."`
	Target string `query:"target" required:"true" minLength:"1" maxLength:"4096" doc:"Wikilink text inside the brackets. May include a heading and display label."`
}

type wikilinkOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         drive.WikilinkResolution
}

type createWikilinkInput struct {
	ID   string `path:"id" doc:"Shared Drive/Notes item ID of the referring Note."`
	Body struct {
		Target string `json:"target" minLength:"1" maxLength:"4096" doc:"Wikilink text inside the brackets."`
	}
}

type wikilinkSuggestionsInput struct {
	ID string `path:"id" doc:"Shared Drive/Notes item ID of the referring Note."`
	Q  string `query:"q" maxLength:"4096" doc:"Filename, path, alias, or a Note target followed by a partial heading."`
}

type wikilinkSuggestionsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         drive.WikilinkSuggestions
}

type relatedNotesOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         drive.RelatedNoteLinks
}

type resolveItemLinkInput struct {
	Body struct {
		Kind         string `json:"kind" enum:"contact,email,task,event,file,note" doc:"Target Pillar kind (contact, email, task, event, file, or note)."`
		TargetID     string `json:"target_id" minLength:"1" maxLength:"128" doc:"Target resource ID (cnt_, msg_, drf_, tsk_/T- ref, evt_, or itm_)."`
		FallbackKey  string `json:"fallback_key,omitempty" maxLength:"512" doc:"Optional durable fallback key: normalized Email Message-ID (?mid=) or Calendar event UID (?uid=)."`
		RecurrenceID string `json:"recurrence_id,omitempty" maxLength:"35" doc:"Optional Calendar occurrence RECURRENCE-ID (?occ=)."`
		Date         string `json:"date,omitempty" maxLength:"10" doc:"Optional Calendar occurrence civil date YYYY-MM-DD (?date=)."`
	}
}

type resolveItemLinkOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         tasks.ItemLinkResolution
}

func checkItemLinkPillarEnabled(ctx context.Context, deps Dependencies, kind string) error {
	var enabled bool
	var label string
	switch kind {
	case tasks.LinkKindEmail:
		enabled = deps.Mail != nil && deps.Mail() != nil
		label = "Email"
	case tasks.LinkKindEvent:
		enabled = deps.Calendar != nil && deps.Calendar() != nil
		label = "Calendar"
	case tasks.LinkKindContact:
		enabled = deps.Contacts != nil && deps.Contacts() != nil
		label = "Contacts"
	case tasks.LinkKindFile:
		enabled = deps.Drive != nil && deps.Drive() != nil
		label = "Drive"
	case tasks.LinkKindNote:
		enabled = deps.Drive != nil && deps.Drive() != nil
		label = "Notes"
	case tasks.LinkKindTask:
		enabled = deps.Tasks != nil && deps.Tasks() != nil
		label = "Tasks"
	default:
		return nil
	}
	if !enabled {
		p := NewProblem(http.StatusServiceUnavailable, "pillar_disabled", label+" is turned off in this Workspace.")
		p.RequestID = logging.RequestIDFromContext(ctx)
		return p
	}
	return nil
}

func registerNoteLinks(api huma.API, deps Dependencies) {
	resolveItem := accountOperation("resolveItemLink", http.MethodPost, notesBasePath+"/resolve-item-link", "Resolve an Outpost Item Link across Workspace Pillars", "Notes")
	resolveItem.Description = "Resolves an outpost-item:// cross-Pillar link within the authenticated Workspace, reusing Email Message-ID and Calendar UID healing logic and returning live/trashed/deleted status, canonical URI, and Pillar route metadata. Unknown or foreign Workspace IDs return status=deleted with no metadata."
	resolveItem.Errors = append(resolveItem.Errors, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	huma.Register(api, resolveItem, func(ctx context.Context, input *resolveItemLinkInput) (*resolveItemLinkOutput, error) {
		principal, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		if err := checkItemLinkPillarEnabled(ctx, deps, input.Body.Kind); err != nil {
			return nil, err
		}
		if deps.Store == nil || deps.Store() == nil {
			p := NewProblem(http.StatusServiceUnavailable, "service_unavailable", "Item link resolution is unavailable.")
			p.RequestID = logging.RequestIDFromContext(ctx)
			return nil, p
		}
		if input.Body.Kind == tasks.LinkKindFile || input.Body.Kind == tasks.LinkKindNote {
			if deps.Drive != nil {
				if dSvc := deps.Drive(); dSvc != nil {
					dSvc.TouchWorkspace(principal.WorkspaceID)
				}
			}
		}
		var now time.Time
		if deps.Clock != nil {
			now = deps.Clock.Now()
		}
		result, err := tasks.ResolveItemLink(ctx, deps.Store(), principal.WorkspaceID, tasks.ResolveItemLinkParams{
			Kind:         input.Body.Kind,
			TargetID:     input.Body.TargetID,
			FallbackKey:  input.Body.FallbackKey,
			RecurrenceID: input.Body.RecurrenceID,
			Date:         input.Body.Date,
			Now:          now,
		})
		if err != nil {
			if errors.Is(err, tasks.ErrValidation) {
				p := NewProblem(http.StatusUnprocessableEntity, "validation_failed", "Supply a valid item link kind and target_id.")
				p.RequestID = logging.RequestIDFromContext(ctx)
				return nil, p
			}
			p := NewProblem(http.StatusInternalServerError, "internal_error", "Could not resolve the linked item.")
			p.RequestID = logging.RequestIDFromContext(ctx)
			return nil, p
		}
		return &resolveItemLinkOutput{CacheControl: "private, no-store", Body: result}, nil
	})
	related := accountOperation("getRelatedNoteLinks", http.MethodGet, notesBasePath+"/{id}/related", "Read linked backlinks and outgoing links for a Note", "Notes")
	related.Errors = append(related.Errors, http.StatusNotFound, http.StatusServiceUnavailable)
	huma.Register(api, related, func(ctx context.Context, input *getNoteInput) (*relatedNotesOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		result, err := svc.RelatedNoteLinks(ctx, principal.WorkspaceID, input.ID)
		if err != nil {
			return nil, mapNoteError(ctx, deps, err)
		}
		return &relatedNotesOutput{CacheControl: "private, no-store", Body: result}, nil
	})

	resolve := accountOperation("resolveWikilink", http.MethodGet, notesBasePath+"/{id}/wikilink", "Resolve a wikilink from a registered Note", "Notes")
	resolve.Errors = append(resolve.Errors, http.StatusNotFound, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	huma.Register(api, resolve, func(ctx context.Context, input *resolveWikilinkInput) (*wikilinkOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		result, err := svc.ResolveWikilink(ctx, principal.WorkspaceID, input.ID, input.Target)
		if err != nil {
			return nil, mapNoteError(ctx, deps, err)
		}
		return &wikilinkOutput{CacheControl: "private, no-store", Body: result}, nil
	})

	suggest := accountOperation("suggestWikilinks", http.MethodGet, notesBasePath+"/{id}/wikilink-suggestions", "Suggest wikilink targets and headings", "Notes")
	suggest.Errors = append(suggest.Errors, http.StatusNotFound, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	huma.Register(api, suggest, func(ctx context.Context, input *wikilinkSuggestionsInput) (*wikilinkSuggestionsOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		result, err := svc.SuggestWikilinks(ctx, principal.WorkspaceID, input.ID, input.Q)
		if err != nil {
			return nil, mapNoteError(ctx, deps, err)
		}
		return &wikilinkSuggestionsOutput{CacheControl: "private, no-store", Body: result}, nil
	})

	create := accountOperation("createWikilinkNote", http.MethodPost, notesBasePath+"/{id}/wikilink", "Create the missing Note named by a wikilink", "Notes")
	create.DefaultStatus = http.StatusCreated
	create.Errors = append(create.Errors, http.StatusNotFound, http.StatusConflict, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	huma.Register(api, create, func(ctx context.Context, input *createWikilinkInput) (*noteDocumentOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		accounts, err := availableAuth(deps)
		if err != nil {
			return nil, err
		}
		doc, err := svc.CreateWikilinkNote(ctx, principal.WorkspaceID, input.ID, input.Body.Target,
			func(ctx context.Context, q *sqlcgen.Queries) error {
				return accounts.AuthorizeMutation(ctx, q, principal, false, false)
			})
		if err != nil {
			return nil, mapNoteError(ctx, deps, err)
		}
		return &noteDocumentOutput{CacheControl: "private, no-store", ETag: doc.ETag, Body: doc}, nil
	})
}

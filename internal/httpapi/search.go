package httpapi

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/search"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
)

type workspaceSearchInput struct {
	Query    string `query:"q" maxLength:"1024" doc:"Search query using each pillar's terms and filters, including #tag / -#tag shorthand. Start with in:mail (in:email), in:drive, in:notes, in:calendar, in:contacts, in:tasks, or mail:, drive:, notes:, calendar:, contacts:, tasks: to search only that pillar. Unscoped tag queries automatically scope to Notes, Tasks, and Drive. Typing a T- reference (such as T-12 or t-012) pins that Task first."`
	Kinds    string `query:"kinds" maxLength:"128" required:"false" doc:"Optional comma-separated list of kinds to search: note, file, event, email, contact, task. When supplied, limit may be up to 10 per kind (or up to 20 when selecting a single kind)."`
	Limit    int    `query:"limit" default:"5" minimum:"1" maximum:"20" doc:"Maximum number of results per pillar (default 5; max 5 without kinds, max 10 per kind with multiple kinds, max 20 for a single kind)."`
	Timezone string `query:"timezone" maxLength:"128" required:"false" doc:"Optional browser IANA timezone fallback for date-sensitive Tasks filters when calendar_timezone is unset."`
}

type workspaceSearchResults struct {
	Calendar []calendarSearchHit   `json:"calendar" nullable:"false" maxItems:"20" doc:"Calendar series and exception matches in relevance order."`
	Contacts []contactSearchHit    `json:"contacts" nullable:"false" maxItems:"20" doc:"Contact matches in relevance order."`
	Drive    []drive.SearchHit     `json:"drive" nullable:"false" maxItems:"20" doc:"Drive matches in relevance order, with duplicates of returned Notes removed."`
	Mail     []mail.MailSearchHit  `json:"mail" nullable:"false" maxItems:"20" doc:"Email matches in relevance order. Trash and Spam are left out unless the query names them."`
	Notes    []drive.NoteSearchHit `json:"notes" nullable:"false" maxItems:"20" doc:"Registered Note matches in relevance order."`
	Tasks    []tasks.TaskSearchHit `json:"tasks" nullable:"false" maxItems:"20" doc:"Task and Subtask matches in relevance order, with exact T- references pinned first."`
}

type workspaceSearchOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         workspaceSearchResults
}

func registerWorkspaceSearch(api huma.API, deps Dependencies) {
	wsSearch := search.NewWorkspaceSearch(search.WorkspaceSearchDeps{
		Mail:       deps.Mail,
		Drive:      deps.Drive,
		Calendar:   deps.Calendar,
		Contacts:   deps.Contacts,
		Tasks:      deps.Tasks,
		Embeddings: deps.Embeddings,
	})
	op := accountOperation("searchWorkspace", http.MethodGet, "/api/v1/search", "Search Email, Drive, Notes, Calendar, Contacts and Tasks in the authenticated Workspace", "Search")
	op.Description = "Returns relevance-ranked matches per available pillar with plain-text excerpts and highlight spans. Default limit is 5 per pillar (up to 10 per kind with kinds, or 20 for a single kind). Use a leading in:mail (in:email), in:drive, in:notes, in:calendar, in:contacts, in:tasks token or mail:, drive:, notes:, calendar:, contacts:, tasks: prefix to select a pillar, or pass kinds (note,file,event,email,contact,task) to filter result types. Unscoped queries carrying #tag, -#tag, tag:, or -tag: filters automatically restrict fan-out to Notes, Tasks, and Drive. Typing a T- reference pins that exact Task first. Paginate with the dedicated pillar search endpoint."
	op.Errors = []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusUnprocessableEntity, http.StatusServiceUnavailable}
	huma.Register(api, op, func(ctx context.Context, input *workspaceSearchInput) (*workspaceSearchOutput, error) {
		principal, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		selectedApps, maxLimit, err := parseWorkspaceSearchKinds(input.Kinds)
		if err != nil {
			return nil, err
		}
		if input.Limit > maxLimit {
			return nil, NewProblem(http.StatusUnprocessableEntity, "validation_failed",
				fmt.Sprintf("limit %d exceeds maximum %d for the selected search scope", input.Limit, maxLimit))
		}

		res, err := wsSearch.Search(ctx, principal.WorkspaceID, search.WorkspaceSearchParams{
			Query:       input.Query,
			AllowedApps: search.AllApps(),
			Apps:        selectedApps,
			Limit:       input.Limit,
			Timezone:    input.Timezone,
		})
		if err != nil {
			return nil, mapWorkspaceSearchError(ctx, deps, err)
		}

		return &workspaceSearchOutput{
			CacheControl: "private, no-store",
			Body: workspaceSearchResults{
				Calendar: calendarSearchResultsFromDomain(calendar.SearchResults{Page: pagination.Page[calendar.SearchHit]{Items: res.Calendar}}).Items,
				Contacts: contactSearchResultsFromDomain(contacts.SearchResults{Page: pagination.Page[contacts.SearchHit]{Items: res.Contacts}}).Items,
				Drive:    res.Drive,
				Mail:     res.Mail,
				Notes:    res.Notes,
				Tasks:    res.Tasks,
			},
		}, nil
	})
}

func mapWorkspaceSearchError(ctx context.Context, deps Dependencies, err error) error {
	var appErr *search.AppError
	if errors.As(err, &appErr) {
		if errors.Is(err, search.ErrServiceUnavailable) {
			switch appErr.App {
			case search.AppMail:
				return NewProblem(http.StatusServiceUnavailable, "service_unavailable", "Email is unavailable")
			case search.AppTasks:
				return NewProblem(http.StatusServiceUnavailable, "service_unavailable", "Tasks is unavailable")
			case search.AppDrive, search.AppNotes:
				return mapDriveError(ctx, deps, drive.ErrUnavailable)
			case search.AppCalendar:
				return NewProblem(http.StatusServiceUnavailable, "service_unavailable", "Calendar storage unavailable.")
			case search.AppContacts:
				return NewProblem(http.StatusServiceUnavailable, "service_unavailable", "Storage unavailable")
			default:
				return NewProblem(http.StatusServiceUnavailable, "service_unavailable", "search services unavailable")
			}
		}
		switch appErr.App {
		case search.AppMail:
			return mailSearchError(appErr.Err)
		case search.AppCalendar:
			return calendarError(ctx, deps, appErr.Err)
		case search.AppContacts:
			return contactsError(ctx, deps, appErr.Err)
		case search.AppTasks:
			return tasksSearchError(appErr.Err)
		case search.AppDrive:
			return mapDriveError(ctx, deps, appErr.Err)
		case search.AppNotes:
			return mapNoteError(ctx, deps, appErr.Err)
		}
	}
	if errors.Is(err, search.ErrInvalidApp) || errors.Is(err, search.ErrInvalidLimit) || errors.Is(err, search.ErrCursorRequiresSingleApp) {
		return NewProblem(http.StatusUnprocessableEntity, "validation_failed", err.Error())
	}
	return err
}

func parseWorkspaceSearchKinds(raw string) ([]search.App, int, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, 5, nil
	}
	seen := make(map[search.App]bool)
	var apps []search.App
	for part := range strings.SplitSeq(trimmed, ",") {
		app, ok := search.ParseKind(part)
		if !ok {
			return nil, 0, NewProblem(http.StatusUnprocessableEntity, "validation_failed",
				fmt.Sprintf("unknown search kind %q; valid kinds are note, file, event, email, contact, task", strings.TrimSpace(part)))
		}
		if !seen[app] {
			seen[app] = true
			apps = append(apps, app)
		}
	}
	if len(apps) == 1 {
		return apps, 20, nil
	}
	return apps, 10, nil
}

// mailSearchError maps an Email search failure without leaking details.
func mailSearchError(err error) error {
	if errors.Is(err, mail.ErrInvalidSearch) {
		return NewProblem(http.StatusUnprocessableEntity, "validation_failed", "Invalid Email search")
	}
	return err
}

// tasksSearchError maps a Tasks search failure without leaking details.
func tasksSearchError(err error) error {
	if errors.Is(err, tasks.ErrValidation) {
		return NewProblem(http.StatusUnprocessableEntity, "validation_failed", err.Error())
	}
	return err
}

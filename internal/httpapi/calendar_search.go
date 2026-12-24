package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

type calendarSearchInput struct {
	Cursor     string `query:"cursor" maxLength:"256"`
	Limit      int    `query:"limit" minimum:"1" maximum:"200" default:"50"`
	Query      string `query:"q" maxLength:"1024" doc:"Search event summaries, locations, attendees and descriptions. Supports prefixes, quoted phrases and exclusions."`
	CalendarID string `query:"calendar_id" maxLength:"64" doc:"Restrict results to this Calendar."`
	Start      string `query:"start" maxLength:"10" doc:"First date of an optional Calendar range (YYYY-MM-DD). Requires end."`
	End        string `query:"end" maxLength:"10" doc:"Exclusive end date (YYYY-MM-DD), at most 93 days after start. Requires start."`
	Timezone   string `query:"timezone" maxLength:"128" default:"UTC" doc:"IANA time zone in which range dates are interpreted."`
}

type calendarSearchHit struct {
	ID               string               `json:"id"`
	CalendarID       string               `json:"calendar_id"`
	Calendar         string               `json:"calendar"`
	CalendarTrashID  string               `json:"calendar_trash_id,omitempty" doc:"Trashed local Calendar bundle ID when this match belongs to a trashed Calendar."`
	Start            string               `json:"start" doc:"Start of the matched occurrence or series."`
	RecurrenceID     string               `json:"recurrence_id,omitempty" doc:"Original instance start, even when an exception moved to a different date."`
	SummaryHighlight fts.HighlightedText  `json:"summary_highlight"`
	Snippet          *fts.HighlightedText `json:"snippet,omitempty"`
	Trashed          bool                 `json:"trashed,omitempty" doc:"True when this match came from Calendar Trash (via in:trash)."`
	DeletedAt        string               `json:"deleted_at,omitempty" doc:"UTC timestamp when the event was moved to Trash."`
}

type calendarSearchResults struct {
	pagination.Page[calendarSearchHit]
	Incomplete bool `json:"incomplete" doc:"An imported series could not be expanded fully while filtering this page."`
}

type calendarSearchOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         calendarSearchResults
}

func registerCalendarSearch(api huma.API, deps Dependencies) {
	op := calendarOperation("searchCalendar", http.MethodGet, "/api/v1/calendar/search", "Search events in the authenticated Workspace")
	huma.Register(api, op, func(ctx context.Context, in *calendarSearchInput) (*calendarSearchOutput, error) {
		svc, principal, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.Search(ctx, principal.WorkspaceID, calendar.SearchParams{
			Cursor:     in.Cursor,
			Limit:      in.Limit,
			Query:      in.Query,
			CalendarID: in.CalendarID,
			Start:      in.Start,
			End:        in.End,
			Timezone:   in.Timezone,
		})
		return &calendarSearchOutput{privateCalendar, calendarSearchResultsFromDomain(res)}, calendarError(ctx, deps, err)
	})
}

func calendarSearchResultsFromDomain(res calendar.SearchResults) calendarSearchResults {
	items := make([]calendarSearchHit, 0, len(res.Items))
	for _, hit := range res.Items {
		items = append(items, calendarSearchHit{
			ID:               hit.ID,
			CalendarID:       hit.CalendarID,
			Calendar:         hit.Calendar,
			CalendarTrashID:  hit.CalendarTrashID,
			Start:            hit.Start,
			RecurrenceID:     hit.RecurrenceID,
			SummaryHighlight: hit.SummaryHighlight,
			Snippet:          hit.Snippet,
			Trashed:          hit.Trashed,
			DeletedAt:        hit.DeletedAt,
		})
	}
	return calendarSearchResults{
		Page: pagination.Page[calendarSearchHit]{
			Items:      items,
			NextCursor: res.NextCursor,
			HasMore:    res.HasMore,
		},
		Incomplete: res.Incomplete,
	}
}

package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	agenda "github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const calendarTrashPath = "/api/v1/calendar/trash"
const calendarCollectionTrashPath = calendarTrashPath + "/calendars"

type calendarTrashListInput struct {
	Cursor string `query:"cursor" maxLength:"256"`
	Limit  int    `query:"limit" minimum:"1" maximum:"200" default:"50"`
}

type CalendarTrashItemResource struct {
	ID              string `json:"id"`
	CalendarID      string `json:"calendar_id"`
	CalendarName    string `json:"calendar_name"`
	CalendarColor   string `json:"calendar_color"`
	CalendarTrashID string `json:"calendar_trash_id,omitempty"`
	TrashKind       string `json:"trash_kind,omitempty" enum:"event,occurrence,following"`
	ParentEventID   string `json:"parent_event_id,omitempty"`
	RecurrenceID    string `json:"recurrence_id,omitempty"`
	Summary         string `json:"summary"`
	StartsAt        string `json:"starts_at"`
	EndsAt          string `json:"ends_at,omitempty"`
	AllDay          bool   `json:"all_day,omitempty"`
	Recurring       bool   `json:"recurring,omitempty"`
	Location        string `json:"location,omitempty"`
	Description     string `json:"description,omitempty"`
	DeletedAt       string `json:"deleted_at"`
}

type CalendarCollectionTrashSummaryResource struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Slug       string `json:"slug"`
	Color      string `json:"color"`
	Hidden     bool   `json:"hidden"`
	DAVExposed bool   `json:"dav_exposed"`
	EventCount int64  `json:"event_count"`
	DeletedAt  string `json:"deleted_at"`
}

type CalendarCollectionTrashDetailResource struct {
	CalendarCollectionTrashSummaryResource
	Events []CalendarTrashItemResource `json:"events" nullable:"false"`
}

type calendarTrashListBody struct {
	pagination.Page[CalendarTrashItemResource]
	RetentionDays int `json:"retention_days" doc:"Days trashed events are kept before automatic permanent deletion."`
}

type calendarTrashListOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         calendarTrashListBody
}

type CalendarTrashIDInput struct {
	ID string `path:"id" maxLength:"64"`
}

type restoreCalendarTrashInput struct {
	CalendarTrashIDInput
	CalendarID string `query:"calendar_id" maxLength:"64" doc:"Optional writable destination Calendar ID when restoring an event whose original Calendar was deleted."`
}

type calendarCollectionTrashListBody struct {
	pagination.Page[CalendarCollectionTrashSummaryResource]
	RetentionDays int `json:"retention_days" doc:"Days trashed Calendars are kept before automatic permanent deletion."`
}

type calendarCollectionTrashListOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         calendarCollectionTrashListBody
}

type calendarCollectionTrashDetailOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         CalendarCollectionTrashDetailResource
}

type calendarCollectionTrashRestoreOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		Calendar       CalendarResource `json:"calendar"`
		RestoredEvents int              `json:"restored_events"`
	}
}

type calendarEmptyTrashOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		DeletedCount int64 `json:"deleted_count"`
	}
}

func calendarTrashItemFromDomain(item agenda.TrashEventItem) CalendarTrashItemResource {
	return CalendarTrashItemResource{
		ID:              item.ID,
		CalendarID:      item.CalendarID,
		CalendarName:    item.CalendarName,
		CalendarColor:   item.CalendarColor,
		CalendarTrashID: item.CalendarTrashID,
		TrashKind:       item.TrashKind,
		ParentEventID:   item.ParentEventID,
		RecurrenceID:    item.RecurrenceID,
		Summary:         item.Summary,
		StartsAt:        item.StartsAt,
		EndsAt:          item.EndsAt,
		AllDay:          item.AllDay,
		Recurring:       item.Recurring,
		Location:        item.Location,
		Description:     item.Description,
		DeletedAt:       item.DeletedAt,
	}
}

func calendarCollectionTrashSummaryFromDomain(item agenda.TrashCalendarSummary) CalendarCollectionTrashSummaryResource {
	return CalendarCollectionTrashSummaryResource{
		ID:         item.ID,
		Name:       item.Name,
		Slug:       item.Slug,
		Color:      item.Color,
		Hidden:     item.Hidden,
		DAVExposed: item.DAVExposed,
		EventCount: item.EventCount,
		DeletedAt:  item.DeletedAt,
	}
}

func registerCalendarTrash(api huma.API, deps Dependencies) {
	huma.Register(api, calendarOperation("listCalendarTrash", http.MethodGet, calendarTrashPath, "List trashed Calendar events"), func(ctx context.Context, in *calendarTrashListInput) (*calendarTrashListOutput, error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.ListTrash(ctx, p.WorkspaceID, in.Cursor, in.Limit)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		items := make([]CalendarTrashItemResource, 0, len(res.Items))
		for _, item := range res.Items {
			items = append(items, calendarTrashItemFromDomain(item))
		}
		return &calendarTrashListOutput{
			CacheControl: privateCalendar,
			Body: calendarTrashListBody{
				Page: pagination.Page[CalendarTrashItemResource]{
					Items:      items,
					NextCursor: res.NextCursor,
					HasMore:    res.HasMore,
				},
				RetentionDays: res.RetentionDays,
			},
		}, nil
	})

	huma.Register(api, calendarOperation("restoreCalendarTrashItem", http.MethodPost, calendarTrashPath+"/{id}/restore", "Restore a trashed Calendar event"), func(ctx context.Context, in *restoreCalendarTrashInput) (*calendarEventOutput, error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		detail, err := svc.RestoreTrashEventToCalendar(ctx, p, in.ID, in.CalendarID)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return calendarEventResponseOutput(detail), nil
	})

	delOp := calendarOperation("deleteCalendarTrashItem", http.MethodDelete, calendarTrashPath+"/{id}", "Permanently delete a trashed Calendar event")
	delOp.DefaultStatus = http.StatusNoContent
	huma.Register(api, delOp, func(ctx context.Context, in *CalendarTrashIDInput) (*struct{}, error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.PermanentDeleteTrashEvent(ctx, p, in.ID); err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return &struct{}{}, nil
	})

	huma.Register(api, calendarOperation("listCalendarCollectionTrash", http.MethodGet, calendarCollectionTrashPath, "List trashed local Calendar bundles"), func(ctx context.Context, in *calendarTrashListInput) (*calendarCollectionTrashListOutput, error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.ListTrashCalendars(ctx, p.WorkspaceID, in.Cursor, in.Limit)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		items := make([]CalendarCollectionTrashSummaryResource, 0, len(res.Items))
		for _, item := range res.Items {
			items = append(items, calendarCollectionTrashSummaryFromDomain(item))
		}
		return &calendarCollectionTrashListOutput{
			CacheControl: privateCalendar,
			Body: calendarCollectionTrashListBody{
				Page: pagination.Page[CalendarCollectionTrashSummaryResource]{
					Items:      items,
					NextCursor: res.NextCursor,
					HasMore:    res.HasMore,
				},
				RetentionDays: res.RetentionDays,
			},
		}, nil
	})

	huma.Register(api, calendarOperation("getCalendarCollectionTrashItem", http.MethodGet, calendarCollectionTrashPath+"/{id}", "Get a trashed local Calendar bundle's read-only details"), func(ctx context.Context, in *CalendarTrashIDInput) (*calendarCollectionTrashDetailOutput, error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		detail, err := svc.GetTrashCalendar(ctx, p.WorkspaceID, in.ID)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		events := make([]CalendarTrashItemResource, 0, len(detail.Events))
		for _, item := range detail.Events {
			events = append(events, calendarTrashItemFromDomain(item))
		}
		return &calendarCollectionTrashDetailOutput{
			CacheControl: privateCalendar,
			Body: CalendarCollectionTrashDetailResource{
				CalendarCollectionTrashSummaryResource: calendarCollectionTrashSummaryFromDomain(detail.TrashCalendarSummary),
				Events:                                 events,
			},
		}, nil
	})

	huma.Register(api, calendarOperation("restoreCalendarCollectionTrashItem", http.MethodPost, calendarCollectionTrashPath+"/{id}/restore", "Atomically restore a trashed local Calendar bundle"), func(ctx context.Context, in *CalendarTrashIDInput) (*calendarCollectionTrashRestoreOutput, error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		origin := agenda.OriginUser(p.UserID, agenda.InvitationOptions{})
		restored, err := svc.RestoreTrashCalendar(ctx, p, origin, in.ID)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		out := &calendarCollectionTrashRestoreOutput{CacheControl: privateCalendar}
		out.Body.Calendar = calendarJSON(restored.Calendar).Body
		out.Body.RestoredEvents = restored.RestoredEvents
		return out, nil
	})

	delCalOp := calendarOperation("deleteCalendarCollectionTrashItem", http.MethodDelete, calendarCollectionTrashPath+"/{id}", "Permanently delete a trashed local Calendar bundle")
	delCalOp.DefaultStatus = http.StatusNoContent
	huma.Register(api, delCalOp, func(ctx context.Context, in *CalendarTrashIDInput) (*struct{}, error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.PermanentDeleteTrashCalendar(ctx, p, in.ID); err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return &struct{}{}, nil
	})

	huma.Register(api, calendarOperation("emptyCalendarTrash", http.MethodPost, calendarTrashPath+"/empty", "Permanently delete all trashed Calendar events and Calendars"), func(ctx context.Context, _ *struct{}) (*calendarEmptyTrashOutput, error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		count, err := svc.EmptyTrash(ctx, p)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		out := &calendarEmptyTrashOutput{CacheControl: privateCalendar}
		out.Body.DeletedCount = count
		return out, nil
	})
}

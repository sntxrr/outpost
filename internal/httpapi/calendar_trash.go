package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const calendarTrashPath = "/api/v1/calendar/trash"

type calendarTrashListInput struct {
	Cursor string `query:"cursor" maxLength:"256"`
	Limit  int    `query:"limit" minimum:"1" maximum:"200" default:"50"`
}

type CalendarTrashItemResource struct {
	ID            string `json:"id"`
	CalendarID    string `json:"calendar_id"`
	CalendarName  string `json:"calendar_name"`
	CalendarColor string `json:"calendar_color"`
	Summary       string `json:"summary"`
	StartsAt      string `json:"starts_at"`
	EndsAt        string `json:"ends_at,omitempty"`
	AllDay        bool   `json:"all_day,omitempty"`
	Recurring     bool   `json:"recurring,omitempty"`
	Location      string `json:"location,omitempty"`
	Description   string `json:"description,omitempty"`
	DeletedAt     string `json:"deleted_at"`
}

type calendarTrashListBody struct {
	pagination.Page[CalendarTrashItemResource]
	RetentionDays int `json:"retention_days" doc:"Days trashed events are kept before automatic permanent deletion."`
}

type calendarTrashListOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         calendarTrashListBody
}

type calendarTrashIDInput struct {
	ID string `path:"id" maxLength:"64"`
}

type calendarEmptyTrashOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		DeletedCount int64 `json:"deleted_count"`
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
			items = append(items, CalendarTrashItemResource{
				ID:            item.ID,
				CalendarID:    item.CalendarID,
				CalendarName:  item.CalendarName,
				CalendarColor: item.CalendarColor,
				Summary:       item.Summary,
				StartsAt:      item.StartsAt,
				EndsAt:        item.EndsAt,
				AllDay:        item.AllDay,
				Recurring:     item.Recurring,
				Location:      item.Location,
				Description:   item.Description,
				DeletedAt:     item.DeletedAt,
			})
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

	huma.Register(api, calendarOperation("restoreCalendarTrashItem", http.MethodPost, calendarTrashPath+"/{id}/restore", "Restore a trashed Calendar event"), func(ctx context.Context, in *calendarTrashIDInput) (*calendarEventOutput, error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		detail, err := svc.RestoreTrashEvent(ctx, p, in.ID)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return calendarEventResponseOutput(detail), nil
	})

	delOp := calendarOperation("deleteCalendarTrashItem", http.MethodDelete, calendarTrashPath+"/{id}", "Permanently delete a trashed Calendar event")
	delOp.DefaultStatus = http.StatusNoContent
	huma.Register(api, delOp, func(ctx context.Context, in *calendarTrashIDInput) (*struct{}, error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.PermanentDeleteTrashEvent(ctx, p, in.ID); err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return &struct{}{}, nil
	})

	huma.Register(api, calendarOperation("emptyCalendarTrash", http.MethodPost, calendarTrashPath+"/empty", "Permanently delete all trashed Calendar events"), func(ctx context.Context, _ *struct{}) (*calendarEmptyTrashOutput, error) {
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

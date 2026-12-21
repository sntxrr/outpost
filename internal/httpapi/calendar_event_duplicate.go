package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

func registerCalendarEventDuplicate(api huma.API, deps Dependencies) {
	op := calendarOperation("duplicateCalendarEvent", http.MethodPost, eventsPath+"/{id}/duplicate", "Duplicate an event or whole series into a local Calendar")
	op.DefaultStatus = http.StatusCreated
	op.Middlewares = huma.Middlewares{transactionalCreation(deps, false, false)}
	huma.Register(api, op, func(ctx context.Context, in *struct {
		CalendarConditional
		IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key, retained for 24 hours."`
		Body           struct {
			CalendarID string `json:"calendar_id"`
		}
	}) (*calendarEventOutput, error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		detail, err := svc.DuplicateEventDetailTx(ctx, q, calendar.OriginImport(), p.WorkspaceID, in.ID, in.IfMatch, in.Body.CalendarID)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return calendarEventResponseOutput(detail), nil
	})
}

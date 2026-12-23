package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	agenda "github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const calendarsPath = "/api/v1/calendars"
const eventsPath = "/api/v1/calendar/events"

type CalendarResource struct {
	ID               string `json:"id"`
	Name             string `json:"name"`
	Slug             string `json:"slug"`
	Color            string `json:"color" doc:"Local display color as #RRGGBB."`
	Hidden           bool   `json:"hidden" doc:"Whether this Calendar is hidden in the User's views."`
	ReadOnly         bool   `json:"read_only" doc:"Whether this Calendar rejects local event mutations."`
	DAVExposed       bool   `json:"dav_exposed" doc:"Whether this Calendar is available to DAV clients."`
	SyncConnectionID string `json:"sync_connection_id,omitempty"`
	Order            int64  `json:"order" doc:"Display order shared with native Calendar clients. Lower values appear first."`
	ETag             string `json:"etag"`
}

type CalendarEventResource struct {
	ID                string          `json:"id"`
	CalendarID        string          `json:"calendar_id"`
	Summary           string          `json:"summary"`
	Start             string          `json:"start" doc:"All-day date, floating wall time, or RFC3339 UTC instant."`
	StartZone         string          `json:"start_zone,omitempty" doc:"Source time zone if the start could not be converted to an instant."`
	End               string          `json:"end" doc:"Exclusive end as an all-day date, floating wall time, or RFC3339 UTC instant. For a timed event without a duration, equals start."`
	EndZone           string          `json:"end_zone,omitempty" doc:"Source time zone if the end could not be converted to an instant."`
	EditableStart     bool            `json:"editable_start"`
	Recurring         bool            `json:"recurring"`
	RecurrenceID      string          `json:"recurrence_id,omitempty" doc:"Original instance start in the occurrence feed, even for moved exceptions."`
	OccurrenceDetails *agenda.Details `json:"occurrence_details,omitempty"`
	Participation     string          `json:"participation,omitempty" enum:"accepted,tentative,declined,needs_action" doc:"For an invitation on a synced Calendar or received by email: the account's response to the event or occurrence."`
	HasGuests         bool            `json:"has_guests" required:"false" doc:"Whether the event or occurrence has at least one attendee other than the User. For a 1-on-1 received invitation whose organizer is not listed as an attendee, has_guests is false while participation is non-empty; clients distinguishing solo Events from Received Invitations must check both has_guests and participation."`
	ETag              string          `json:"etag"`
}

type CalendarEventDocument struct {
	CalendarEventResource
	ICalendar            string                      `json:"icalendar"`
	Recurrence           *agenda.RecurrenceRule      `json:"recurrence,omitempty"`
	RecurrenceSummary    string                      `json:"recurrence_summary,omitempty"`
	SyncState            string                      `json:"sync_state,omitempty" enum:"pending,failed" doc:"On a synced Calendar: the latest local change is waiting to upload, or its last upload failed and will be retried."`
	SyncDetail           string                      `json:"sync_detail,omitempty" doc:"Why the last upload failed."`
	AttendeeStatuses     []agenda.AttendeeStatus     `json:"attendee_statuses,omitempty" doc:"Attendee participation statuses for the event or the requested recurrence_id occurrence."`
	CanCounter           bool                        `json:"can_counter" doc:"Whether the User can propose a new time for this invitation."`
	CounterBlockedReason string                      `json:"counter_blocked_reason,omitempty" doc:"Why proposing a new time is unavailable for this invitation."`
	FollowingTaskCount   int64                       `json:"following_task_count,omitempty" doc:"Number of active Tasks following this event."`
	LinkedEmail          *agenda.LinkedEmailResource `json:"linked_email,omitempty" doc:"Optional private Outpost-only link back to a source Mail message. Strictly local to Outpost and never exported or synced externally."`
	agenda.Details
}

type calendarOutput struct {
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	Body         CalendarResource
}

type calendarEventOutput struct {
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	Body         CalendarEventDocument
}

type calendarName struct {
	Name  string `json:"name" minLength:"1" maxLength:"128"`
	Color string `json:"color,omitempty" pattern:"^#[0-9a-fA-F]{6}$" doc:"Display colour. Omit it to take the next palette colour no other Calendar uses."`
}

type calendarPatch struct {
	DAVExposed *bool   `json:"dav_exposed,omitempty"`
	Name       *string `json:"name,omitempty" minLength:"1" maxLength:"128"`
	Color      *string `json:"color,omitempty" pattern:"^#[0-9a-fA-F]{6}$"`
	Hidden     *bool   `json:"hidden,omitempty"`
}

type CalendarPath struct {
	ID string `path:"id"`
}
type CalendarConditional struct {
	CalendarPath
	IfMatch string `header:"If-Match" required:"false"`
}
type CalendarPageInput struct {
	After string `query:"after" maxLength:"256"`
	Limit int    `query:"limit" minimum:"1" maximum:"200" default:"50"`
}
type calendarPage[T any] struct {
	CacheControl string `header:"Cache-Control"`
	Body         pagination.Page[T]
}

type CalendarEventConditional struct {
	CalendarConditional
	Scope        string `query:"scope" enum:"series,occurrence,following" doc:"Required for changing a recurring event."`
	RecurrenceID string `query:"recurrence_id" maxLength:"64" doc:"Original occurrence identity from the occurrence list. Required for occurrence and following scopes."`
}

// CalendarInvitationQuery asks a create, edit, or delete to email the event's
// attendees.
type CalendarInvitationQuery struct {
	SendInvitationsFrom string   `query:"send_invitations_from" maxLength:"64" doc:"Email the attendees from this Sending Identity (sid_...): an invitation to new attendees, an update to the others when the title, time, place, repeat or guest list changes, and a cancellation to removed attendees, or to everyone when the event is deleted. Omit to save without emailing anyone. Only for events you organize on a local Calendar; a synced Calendar's provider emails its own attendees. An event that already names its organizer is emailed from that address."`
	SendInvitationsTo   []string `query:"send_invitations_to,explode" maxItems:"500" doc:"With send_invitations_from, email only these attendees: the ones the User was shown. Omit to email every attendee the change concerns."`
}

func (q CalendarInvitationQuery) toOptions() agenda.InvitationOptions {
	return agenda.InvitationOptions{
		SendFrom: q.SendInvitationsFrom,
		SendTo:   q.SendInvitationsTo,
	}
}

func readCalendarCursor(after string, prefix id.Prefix) (pagination.Cursor, error) {
	return agenda.ReadCursor(after, prefix)
}

const privateCalendar = "private, no-store"

func calendarJSON(row sqlcgen.Calendar) *calendarOutput {
	tag := calendarETag(row.ID, row.Version)
	return &calendarOutput{ETag: tag, CacheControl: privateCalendar, Body: CalendarResource{
		ID: row.ID, Name: row.Name, Slug: row.Slug, Color: row.Color, Hidden: row.Hidden, Order: row.DavOrder, ETag: tag,
		ReadOnly: row.ReadOnly, SyncConnectionID: row.SyncConnectionID.String, DAVExposed: row.DavExposed,
	}}
}

func eventSummaryResource(s agenda.EventSummary) CalendarEventResource {
	return CalendarEventResource{
		ID: s.ID, CalendarID: s.CalendarID, Summary: s.Summary, Start: s.Start,
		StartZone: s.StartZone, End: s.End, EndZone: s.EndZone, EditableStart: s.EditableStart,
		Recurring: s.Recurring, RecurrenceID: s.RecurrenceID, OccurrenceDetails: s.OccurrenceDetails,
		Participation: s.Participation, HasGuests: s.HasGuests, ETag: s.ETag,
	}
}

func eventJSON(row sqlcgen.CalendarEvent) *calendarEventOutput {
	tag := calendarETag(row.ID, row.Version)
	payload, err := agenda.Inspect(row.Ical)
	if err != nil {
		payload.Details = agenda.Details{WallStart: row.StartsAt, Availability: "busy", Attendees: []string{}}
	}
	end, zone := row.EndsAt, row.UnresolvedEndZone
	if end == "" {
		end, zone = payload.End, payload.EndZone
		if end == "" {
			end, zone = row.StartsAt, row.UnresolvedStartZone
		}
	}
	return &calendarEventOutput{ETag: tag, CacheControl: privateCalendar, Body: CalendarEventDocument{
		CalendarEventResource: CalendarEventResource{ID: row.ID, CalendarID: row.CalendarID, Summary: row.Summary, Start: row.StartsAt, StartZone: row.UnresolvedStartZone, End: end, EndZone: zone, EditableStart: row.EditableStart, Recurring: row.Recurring, ETag: tag},
		ICalendar:             row.Ical, Details: payload.Details, Recurrence: payload.Recurrence, RecurrenceSummary: payload.RecurrenceSummary,
	}}
}

func calendarETag(id string, version int64) string {
	return agenda.CollectionETag(id, version)
}

func calendarMatch(match, current string) error {
	return agenda.CheckETag(match, current)
}

func calendarError(ctx context.Context, deps Dependencies, err error) error {
	if err == nil {
		return nil
	}
	err = agenda.MapError(err)
	if _, ok := err.(*Problem); ok {
		return err
	}
	return mapAuthError(ctx, deps.Logger, err)
}

func calendarFieldsError(err error) error {
	return agenda.FieldsError(err)
}

func calendarService(ctx context.Context, deps Dependencies) (*agenda.Service, *authctx.Principal, error) {
	p, err := requirePrincipal(ctx)
	if err != nil {
		return nil, nil, err
	}
	if deps.Calendar != nil {
		if svc := deps.Calendar(); svc != nil {
			return svc, p, nil
		}
	}
	return nil, nil, NewProblem(503, "service_unavailable", "Calendar storage unavailable.")
}

func requireCalendarService(deps Dependencies) (*agenda.Service, error) {
	if deps.Calendar != nil {
		if svc := deps.Calendar(); svc != nil {
			return svc, nil
		}
	}
	return nil, NewProblem(503, "service_unavailable", "Calendar storage unavailable.")
}

func calendarOperation(name, method, path, summary string) huma.Operation {
	op := accountOperation(name, method, path, summary, "Calendar")
	op.Errors = []int{400, 401, 403, 404, 409, 412, 413, 422, 428, 500, 503}
	return op
}

func registerCalendar(api huma.API, deps Dependencies) {
	registerCalendars(api, deps)
	registerCalendarEvents(api, deps)
	registerCalendarOccurrences(api, deps)
	registerCalendarReminders(api, deps)
	registerCalendarSearch(api, deps)
	registerCalendarOccurrenceLookup(api, deps)
	registerCalendarEventDuplicate(api, deps)
	registerCalendarEventResponse(api, deps)
	registerMailInvitations(api, deps)
	registerMailAccountRemovalPreview(api, deps)
	registerBirthdayOccurrences(api, deps)
	registerCalendarImport(api, deps)
	registerCalendarExport(api, deps)
	registerCalendarTrash(api, deps)
}

func registerCalendars(api huma.API, deps Dependencies) {
	huma.Register(api, calendarOperation("listCalendars", http.MethodGet, calendarsPath, "List Calendars"), func(ctx context.Context, in *CalendarPageInput) (*calendarPage[CalendarResource], error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		page, err := svc.ListCalendars(ctx, p.WorkspaceID, in.After, in.Limit)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		items := make([]CalendarResource, 0, len(page.Items))
		for _, row := range page.Items {
			items = append(items, calendarJSON(row).Body)
		}
		return &calendarPage[CalendarResource]{
			CacheControl: privateCalendar,
			Body: pagination.Page[CalendarResource]{
				Items:      items,
				NextCursor: page.NextCursor,
				HasMore:    page.HasMore,
			},
		}, nil
	})
	create := calendarOperation("createCalendar", http.MethodPost, calendarsPath, "Create a local Calendar")
	create.DefaultStatus = http.StatusCreated
	create.Middlewares = huma.Middlewares{transactionalCreation(deps, false, false)}
	huma.Register(api, create, func(ctx context.Context, in *struct {
		IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key, retained for 24 hours."`
		Body           calendarName
	}) (*calendarOutput, error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		row, err := svc.CreateCalendarTx(ctx, q, p.WorkspaceID, in.Body.Name, in.Body.Color)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return calendarJSON(row), nil
	})
	huma.Register(api, calendarOperation("getCalendar", http.MethodGet, calendarsPath+"/{id}", "Read a Calendar"), func(ctx context.Context, in *CalendarPath) (*calendarOutput, error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		row, err := svc.GetCalendar(ctx, p.WorkspaceID, in.ID)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return calendarJSON(row), nil
	})
	huma.Register(api, calendarOperation("renameCalendar", http.MethodPatch, calendarsPath+"/{id}", "Update a Calendar's local display or DAV settings"), func(ctx context.Context, in *struct {
		CalendarConditional
		Body calendarPatch
	}) (*calendarOutput, error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		row, err := svc.UpdateCalendar(ctx, p, in.ID, in.IfMatch, agenda.CalendarPatch{
			Name:       in.Body.Name,
			Color:      in.Body.Color,
			Hidden:     in.Body.Hidden,
			DAVExposed: in.Body.DAVExposed,
		})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return calendarJSON(row), nil
	})
	remove := calendarOperation("deleteCalendar", http.MethodDelete, calendarsPath+"/{id}", "Move a local Calendar and its events to Trash")
	remove.DefaultStatus = http.StatusNoContent
	huma.Register(api, remove, func(ctx context.Context, in *CalendarConditional) (*struct{}, error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		origin := agenda.OriginUser(p.UserID, agenda.InvitationOptions{})
		if err := svc.DeleteCalendar(ctx, p, origin, in.ID, in.IfMatch); err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return &struct{}{}, nil
	})
}

// OptionalLinkedEmailID distinguishes an omitted linked_email_id field on PATCH
// from an explicit null or empty string (which clears the private link) or a
// non-empty Mail message ID (msg_...).
type OptionalLinkedEmailID struct {
	Set   bool
	Value string
}

func (o *OptionalLinkedEmailID) UnmarshalJSON(data []byte) error {
	o.Set = true
	if string(data) == "null" {
		o.Value = ""
		return nil
	}
	var s string
	if err := json.Unmarshal(data, &s); err != nil {
		return err
	}
	o.Value = strings.TrimSpace(s)
	return nil
}

func (OptionalLinkedEmailID) Schema(_ huma.Registry) *huma.Schema {
	maxLen := 64
	return &huma.Schema{
		Type:        huma.TypeString,
		Nullable:    true,
		MaxLength:   &maxLen,
		Description: "Optional private Outpost-only Mail message ID (msg_...) to link to this event. Omit to keep the existing link; pass null or empty string to clear it. Never serialized into iCalendar or shared externally.",
	}
}

type createCalendarEventInput struct {
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key, retained for 24 hours."`
	CalendarInvitationQuery
	Body struct {
		CalendarID    string `json:"calendar_id"`
		ICalendar     string `json:"icalendar,omitempty"`
		LinkedEmailID string `json:"linked_email_id,omitempty" maxLength:"64" doc:"Optional private Outpost-only Mail message ID (msg_...) to link to this event. Never serialized into iCalendar or shared externally."`
		agenda.Fields
	}
}

func registerCalendarEvents(api huma.API, deps Dependencies) {
	huma.Register(api, calendarOperation("listCalendarEvents", http.MethodGet, eventsPath, "List Agenda events by start date (UTC for resolved times)"), func(ctx context.Context, in *CalendarPageInput) (*calendarPage[CalendarEventResource], error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		page, err := svc.ListEvents(ctx, p.WorkspaceID, in.After, in.Limit)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		items := make([]CalendarEventResource, 0, len(page.Items))
		for _, item := range page.Items {
			items = append(items, eventSummaryResource(item))
		}
		return &calendarPage[CalendarEventResource]{
			CacheControl: privateCalendar,
			Body: pagination.Page[CalendarEventResource]{
				Items:      items,
				NextCursor: page.NextCursor,
				HasMore:    page.HasMore,
			},
		}, nil
	})
	create := calendarOperation("createCalendarEvent", http.MethodPost, eventsPath, "Create an event in a local Calendar")
	create.DefaultStatus = http.StatusCreated
	create.Middlewares = huma.Middlewares{transactionalCreation(deps, false, false)}
	huma.Register(api, create, func(ctx context.Context, in *createCalendarEventInput) (*calendarEventOutput, error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		origin := agenda.OriginUser(p.UserID, in.CalendarInvitationQuery.toOptions())
		detail, err := svc.CreateEventWithLinkTx(ctx, q, origin, p.WorkspaceID, in.Body.CalendarID, in.Body.ICalendar, in.Body.Fields, in.Body.LinkedEmailID)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return calendarEventResponseOutput(detail), nil
	})
	huma.Register(api, calendarOperation("getCalendarEvent", http.MethodGet, eventsPath+"/{id}", "Read an event and its canonical iCalendar"), func(ctx context.Context, in *struct {
		CalendarPath
		RecurrenceID string `query:"recurrence_id" required:"false" maxLength:"64" doc:"Optional occurrence identity. When supplied, participation and attendee_statuses reflect that occurrence."`
	}) (*calendarEventOutput, error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		detail, err := svc.GetEvent(ctx, p.WorkspaceID, in.ID, in.RecurrenceID)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return calendarEventResponseOutput(detail), nil
	})
	huma.Register(api, calendarOperation("editCalendarEvent", http.MethodPatch, eventsPath+"/{id}", "Edit an event at the selected recurrence scope"), func(ctx context.Context, in *struct {
		CalendarEventConditional
		CalendarInvitationQuery
		Body struct {
			agenda.Fields
			CalendarID    *string               `json:"calendar_id,omitempty" doc:"Move the event to this local Calendar."`
			LinkedEmailID OptionalLinkedEmailID `json:"linked_email_id,omitempty"`
		}
	}) (*calendarEventOutput, error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		origin := agenda.OriginUser(p.UserID, in.CalendarInvitationQuery.toOptions())
		detail, err := svc.EditEventWithLink(ctx, p, origin, in.ID, in.IfMatch, agenda.EventScope{
			Scope:        in.Scope,
			RecurrenceID: in.RecurrenceID,
		}, in.Body.Fields, in.Body.CalendarID, agenda.LinkedEmailPatch{
			Set:       in.Body.LinkedEmailID.Set,
			MessageID: in.Body.LinkedEmailID.Value,
		})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return calendarEventResponseOutput(detail), nil
	})
	remove := calendarOperation("deleteCalendarEvent", http.MethodDelete, eventsPath+"/{id}", "Delete an event at the selected recurrence scope")
	remove.DefaultStatus = http.StatusNoContent
	huma.Register(api, remove, func(ctx context.Context, in *struct {
		CalendarEventConditional
		CalendarInvitationQuery
		FollowingTasksAction string `query:"following_tasks_action" required:"false" enum:"keep,delete" doc:"How to handle Tasks following this event when deleting the whole event or series: keep (default, detaches Tasks and keeps their last due date) or delete (moves following Tasks to Trash). Ignored for single-occurrence or following-occurrences deletes."`
	}) (*struct {
		TrashID string `header:"X-Outpost-Trash-Id" doc:"Calendar Trash entry ID created by this delete, when the deleted event or partial recurrence moved to Calendar Trash."`
	}, error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		origin := agenda.OriginUser(p.UserID, in.CalendarInvitationQuery.toOptions())
		res, err := svc.DeleteEventWithResult(ctx, p, origin, in.ID, in.IfMatch, agenda.EventScope{
			Scope:        in.Scope,
			RecurrenceID: in.RecurrenceID,
		}, agenda.EventFollowAction(in.FollowingTasksAction))
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return &struct {
			TrashID string `header:"X-Outpost-Trash-Id" doc:"Calendar Trash entry ID created by this delete, when the deleted event or partial recurrence moved to Calendar Trash."`
		}{TrashID: res.TrashID}, nil
	})
}

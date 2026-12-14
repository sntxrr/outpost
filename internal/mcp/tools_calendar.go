package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/search"
)

const (
	defaultCalendarListDays = 30
	maxCalendarWindowDays   = 90
	maxCalendarFilterPages  = 20
)

func init() {
	registerToolSet(registerCalendarTools)
}

func registerCalendarTools(r *ToolRegistrar) {
	deps := r.Deps()

	AddTool(r, ToolSpec{
		Name: "list_calendars",
		App:  "calendar",
		Tier: "read",
	}, &sdkmcp.Tool{
		Name:        "list_calendars",
		Title:       "List Calendars",
		Description: "List Calendars in the Workspace, including local, synced, and read-only feed Calendars.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "List Calendars",
			ReadOnlyHint:    true,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  true,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in ListCalendarsInput) (*sdkmcp.CallToolResult, ListCalendarsOutput, error) {
		return handleListCalendars(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "list_events",
		App:  "calendar",
		Tier: "read",
	}, &sdkmcp.Tool{
		Name:        "list_events",
		Title:       "List Calendar Events",
		Description: "List expanded Calendar event occurrences over a date window (default today + 30 days, capped at 90 days maximum recurrence expansion). Event summaries are wrapped as untrusted external content.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "List Calendar Events",
			ReadOnlyHint:    true,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  true,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in ListEventsInput) (*sdkmcp.CallToolResult, ListEventsOutput, error) {
		return handleListEvents(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "get_event",
		App:  "calendar",
		Tier: "read",
	}, &sdkmcp.Tool{
		Name:        "get_event",
		Title:       "Get Calendar Event",
		Description: "Read full Calendar event details (including recurrence, attendees, and participation). Wraps summary and description as untrusted external content and strips linked_email when Email: Read is disabled.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Get Calendar Event",
			ReadOnlyHint:    true,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  true,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in GetEventInput) (*sdkmcp.CallToolResult, GetEventOutput, error) {
		return handleGetEvent(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "create_event",
		App:  "calendar",
		Tier: "write",
	}, &sdkmcp.Tool{
		Name:        "create_event",
		Title:       "Create Calendar Event",
		Description: "Create a personal attendee-free Calendar event on a writable local or synced Calendar. Rejects any attempt to add attendees.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Create Calendar Event",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  false,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in CreateEventInput) (*sdkmcp.CallToolResult, EventMutationOutput, error) {
		return handleCreateEvent(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "update_event",
		App:  "calendar",
		Tier: "write",
	}, &sdkmcp.Tool{
		Name:        "update_event",
		Title:       "Update Calendar Event",
		Description: "Update or move a personal attendee-free Calendar event under a required etag and optional recurrence scope (series, occurrence, following). Rejects edits, moves, or recurring changes on attendee-bearing events across local and synced Calendars.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Update Calendar Event",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  false,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in UpdateEventInput) (*sdkmcp.CallToolResult, EventMutationOutput, error) {
		return handleUpdateEvent(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "trash_event",
		App:  "calendar",
		Tier: "delete",
	}, &sdkmcp.Tool{
		Name:        "trash_event",
		Title:       "Trash Calendar Event",
		Description: "Soft-delete a personal attendee-free Calendar event (or recurring occurrence/series) to restorable Calendar Trash under a required etag. Rejects attendee-bearing events across local and synced Calendars.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Trash Calendar Event",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(true),
			IdempotentHint:  false,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in TrashEventInput) (*sdkmcp.CallToolResult, TrashEventOutput, error) {
		return handleTrashEvent(ctx, deps, in)
	})
}

// ListCalendarsInput defines arguments for list_calendars.
type ListCalendarsInput struct {
	Cursor string `json:"cursor,omitempty" jsonschema:"Opaque pagination cursor from a previous list_calendars call."`
	Limit  int    `json:"limit,omitempty" jsonschema:"Maximum Calendars to return (default 25, max 50)."`
}

// CalendarItem is the structured MCP representation of a Calendar.
type CalendarItem struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Slug     string `json:"slug"`
	Color    string `json:"color"`
	Hidden   bool   `json:"hidden"`
	ReadOnly bool   `json:"read_only"`
	Synced   bool   `json:"synced"`
	ETag     string `json:"etag"`
}

// ListCalendarsOutput is the structured response for list_calendars.
type ListCalendarsOutput struct {
	Calendars  []CalendarItem `json:"calendars"`
	NextCursor string         `json:"next_cursor,omitempty"`
	HasMore    bool           `json:"has_more"`
}

// ListEventsInput defines arguments for list_events.
type ListEventsInput struct {
	StartDate  string `json:"start_date,omitempty" jsonschema:"Inclusive start date (YYYY-MM-DD) in the Workspace timezone. Defaults to today."`
	EndDate    string `json:"end_date,omitempty" jsonschema:"Inclusive end date (YYYY-MM-DD) in the Workspace timezone. Defaults to start_date + 30 days; maximum recurrence expansion window is 90 days."`
	Days       int    `json:"days,omitempty" jsonschema:"Optional window length in days (1-90) when end_date is omitted."`
	CalendarID string `json:"calendar_id,omitempty" jsonschema:"Optional Calendar ID (cal_...) filter."`
	Timezone   string `json:"timezone,omitempty" jsonschema:"Optional IANA timezone override (defaults to Workspace calendar_timezone or UTC)."`
	Cursor     string `json:"cursor,omitempty" jsonschema:"Opaque pagination cursor from a previous list_events call."`
	Limit      int    `json:"limit,omitempty" jsonschema:"Maximum occurrences to return (default 25, max 50)."`
}

// CalendarEventListItem represents one expanded Calendar occurrence in list_events.
type CalendarEventListItem struct {
	ID            string        `json:"id"`
	CalendarID    string        `json:"calendar_id"`
	Summary       UntrustedText `json:"summary"`
	Start         string        `json:"start"`
	StartZone     string        `json:"start_zone,omitempty"`
	End           string        `json:"end"`
	EndZone       string        `json:"end_zone,omitempty"`
	Recurring     bool          `json:"recurring"`
	RecurrenceID  string        `json:"recurrence_id,omitempty"`
	Participation string        `json:"participation,omitempty"`
	ETag          string        `json:"etag"`
}

// ListEventsOutput is the structured response for list_events.
type ListEventsOutput struct {
	StartDate     string                  `json:"start_date"`
	EndDate       string                  `json:"end_date"`
	Timezone      string                  `json:"timezone"`
	Events        []CalendarEventListItem `json:"events"`
	Incomplete    bool                    `json:"incomplete,omitempty"`
	NextCursor    string                  `json:"next_cursor,omitempty"`
	HasMore       bool                    `json:"has_more"`
	Truncated     bool                    `json:"truncated"`
	TotalBytes    int                     `json:"total_bytes"`
	ReturnedBytes int                     `json:"returned_bytes"`
}

// TrimToBudget sheds trailing events until ListEventsOutput fits within budget.
func (o *ListEventsOutput) TrimToBudget(budget int) bool {
	if o == nil || budget <= 0 {
		return false
	}
	origRaw, err := json.Marshal(o)
	if err != nil {
		return false
	}
	origBytes := len(origRaw)
	if origBytes <= budget {
		o.TotalBytes = origBytes
		o.ReturnedBytes = origBytes
		return true
	}
	o.Truncated = true
	o.HasMore = true
	o.NextCursor = ""
	o.TotalBytes = origBytes
	for len(o.Events) > 0 {
		o.Events = o.Events[:len(o.Events)-1]
		raw, err := json.Marshal(o)
		if err != nil {
			return false
		}
		o.ReturnedBytes = len(raw)
		if len(raw) <= budget {
			if finalRaw, ferr := json.Marshal(o); ferr == nil {
				o.ReturnedBytes = len(finalRaw)
				if len(finalRaw) <= budget {
					return true
				}
			}
		}
	}
	return false
}

// GetEventInput defines arguments for get_event.
type GetEventInput struct {
	ID           string `json:"id" jsonschema:"Calendar event ID (evt_...)."`
	RecurrenceID string `json:"recurrence_id,omitempty" jsonschema:"Optional occurrence identity for recurring events."`
}

// CalendarRecurrenceItem mirrors a Calendar event's recurrence rule.
type CalendarRecurrenceItem struct {
	Frequency string   `json:"frequency"`
	Interval  int      `json:"interval,omitempty"`
	Weekdays  []string `json:"weekdays,omitempty"`
	MonthlyBy string   `json:"monthly_by,omitempty"`
	Count     int      `json:"count,omitempty"`
	Until     string   `json:"until,omitempty"`
}

// CalendarLinkedEmailItem exposes a Calendar event's private linked email when
// Email: Read is enabled (stripped otherwise).
type CalendarLinkedEmailItem struct {
	MessageID       string         `json:"message_id"`
	Status          string         `json:"status"`
	Subject         UntrustedText  `json:"subject"`
	Sender          *UntrustedText `json:"sender,omitempty"`
	SentAt          *string        `json:"sent_at,omitempty"`
	MessageIDHeader *string        `json:"message_id_header,omitempty"`
	ThreadID        *string        `json:"thread_id,omitempty"`
	AccountID       *string        `json:"account_id,omitempty"`
	FolderID        *string        `json:"folder_id,omitempty"`
}

// CalendarEventDetail is the structured MCP representation of a Calendar event.
type CalendarEventDetail struct {
	ID                string                   `json:"id"`
	CalendarID        string                   `json:"calendar_id"`
	UID               string                   `json:"uid"`
	Summary           UntrustedText            `json:"summary"`
	Description       UntrustedText            `json:"description"`
	Start             string                   `json:"start"`
	StartZone         string                   `json:"start_zone,omitempty"`
	End               string                   `json:"end"`
	EndZone           string                   `json:"end_zone,omitempty"`
	WallStart         string                   `json:"wall_start"`
	WallEnd           string                   `json:"wall_end,omitempty"`
	Timezone          string                   `json:"timezone,omitempty"`
	EndTimezone       string                   `json:"end_timezone,omitempty"`
	Location          *UntrustedText           `json:"location,omitempty"`
	URL               string                   `json:"url,omitempty"`
	ConferenceURL     string                   `json:"conference_url,omitempty"`
	Availability      string                   `json:"availability"`
	Recurring         bool                     `json:"recurring"`
	Recurrence        *CalendarRecurrenceItem  `json:"recurrence,omitempty"`
	RecurrenceSummary string                   `json:"recurrence_summary,omitempty"`
	Organizer         string                   `json:"organizer,omitempty"`
	Attendees         []string                 `json:"attendees"`
	HasAttendees      bool                     `json:"has_attendees"`
	Participation     string                   `json:"participation,omitempty"`
	SyncState         string                   `json:"sync_state,omitempty"`
	LinkedEmail       *CalendarLinkedEmailItem `json:"linked_email,omitempty"`
	ETag              string                   `json:"etag"`
}

// GetEventOutput is the structured response for get_event.
type GetEventOutput struct {
	Event         CalendarEventDetail `json:"event"`
	Truncated     bool                `json:"truncated"`
	TotalBytes    int                 `json:"total_bytes"`
	ReturnedBytes int                 `json:"returned_bytes"`
}

// CalendarRecurrenceInputArg specifies a Calendar event recurrence rule.
type CalendarRecurrenceInputArg struct {
	Frequency string   `json:"frequency" jsonschema:"Repeat frequency: none, daily, weekly, monthly, or yearly."`
	Interval  int      `json:"interval,omitempty" jsonschema:"Repeat interval (defaults to 1, max 999)."`
	Weekdays  []string `json:"weekdays,omitempty" jsonschema:"Two-letter weekdays (SU, MO, TU, WE, TH, FR, SA) for daily or weekly rules."`
	MonthlyBy string   `json:"monthly_by,omitempty" jsonschema:"Monthly repeat mode: date or weekday."`
	Count     int      `json:"count,omitempty" jsonschema:"Maximum number of occurrences (mutually exclusive with until)."`
	Until     string   `json:"until,omitempty" jsonschema:"Inclusive recurrence end date (YYYY-MM-DD, mutually exclusive with count)."`
}

// CreateEventInput defines arguments for create_event.
type CreateEventInput struct {
	CalendarID    string                      `json:"calendar_id" jsonschema:"Writable destination Calendar ID (cal_...)."`
	Summary       string                      `json:"summary" jsonschema:"Event title (1-255 chars)."`
	Start         string                      `json:"start" jsonschema:"Start date (YYYY-MM-DD for all-day) or local wall time (YYYY-MM-DDTHH:MM:SS for timed)."`
	End           *string                     `json:"end,omitempty" jsonschema:"Optional exclusive end date (YYYY-MM-DD) or local wall time (YYYY-MM-DDTHH:MM:SS)."`
	Timezone      *string                     `json:"timezone,omitempty" jsonschema:"Optional IANA timezone for timed events."`
	Location      *string                     `json:"location,omitempty" jsonschema:"Optional location string."`
	URL           *string                     `json:"url,omitempty" jsonschema:"Optional HTTP/HTTPS event URL."`
	ConferenceURL *string                     `json:"conference_url,omitempty" jsonschema:"Optional HTTP/HTTPS video conference URL."`
	Description   *string                     `json:"description,omitempty" jsonschema:"Optional event description."`
	Availability  *string                     `json:"availability,omitempty" jsonschema:"Availability: busy (default) or free."`
	Recurrence    *CalendarRecurrenceInputArg `json:"recurrence,omitempty" jsonschema:"Optional recurrence rule."`
	Attendees     []string                    `json:"attendees,omitempty" jsonschema:"Disallowed over MCP; passing attendees is rejected by OriginMCP."`
}

// UpdateEventInput defines arguments for update_event.
type UpdateEventInput struct {
	ID                    string                      `json:"id" jsonschema:"Calendar event ID (evt_...)."`
	ETag                  string                      `json:"etag" jsonschema:"Required current ETag of the event for optimistic concurrency."`
	Scope                 string                      `json:"scope,omitempty" jsonschema:"Recurrence scope for recurring events: series, occurrence, or following."`
	RecurrenceID          string                      `json:"recurrence_id,omitempty" jsonschema:"Original occurrence identity from list_events; required when scope is occurrence or following."`
	DestinationCalendarID *string                     `json:"destination_calendar_id,omitempty" jsonschema:"Optional writable Calendar ID (cal_...) to move the event into."`
	Summary               *string                     `json:"summary,omitempty" jsonschema:"Updated event title."`
	Start                 *string                     `json:"start,omitempty" jsonschema:"Updated start date or local wall time."`
	End                   *string                     `json:"end,omitempty" jsonschema:"Updated exclusive end date or local wall time (empty clears)."`
	Timezone              *string                     `json:"timezone,omitempty" jsonschema:"Updated IANA timezone (empty means floating time)."`
	Location              *string                     `json:"location,omitempty" jsonschema:"Updated location (empty clears)."`
	URL                   *string                     `json:"url,omitempty" jsonschema:"Updated HTTP/HTTPS event URL (empty clears)."`
	ConferenceURL         *string                     `json:"conference_url,omitempty" jsonschema:"Updated HTTP/HTTPS conference URL (empty clears)."`
	Description           *string                     `json:"description,omitempty" jsonschema:"Updated description (empty clears)."`
	Availability          *string                     `json:"availability,omitempty" jsonschema:"Updated availability: busy or free."`
	Recurrence            *CalendarRecurrenceInputArg `json:"recurrence,omitempty" jsonschema:"Replace recurrence rule (frequency='none' clears)."`
	Attendees             []string                    `json:"attendees,omitempty" jsonschema:"Disallowed over MCP; attendee-bearing writes are rejected by OriginMCP."`
}

// EventMutationOutput is the structured response for create_event and update_event.
type EventMutationOutput struct {
	Event CalendarEventDetail `json:"event"`
}

// TrashEventInput defines arguments for trash_event.
type TrashEventInput struct {
	ID           string `json:"id" jsonschema:"Calendar event ID (evt_...)."`
	ETag         string `json:"etag" jsonschema:"Required current ETag of the event for optimistic concurrency."`
	Scope        string `json:"scope,omitempty" jsonschema:"Recurrence scope for recurring events: series, occurrence, or following."`
	RecurrenceID string `json:"recurrence_id,omitempty" jsonschema:"Original occurrence identity; required when scope is occurrence or following."`
}

// TrashEventOutput is the structured response for trash_event.
type TrashEventOutput struct {
	ID     string `json:"id"`
	Status string `json:"status"`
}

func handleListCalendars(ctx context.Context, deps Dependencies, in ListCalendarsInput) (*sdkmcp.CallToolResult, ListCalendarsOutput, error) {
	principal, _, calSvc, err := requireCalendarContext(ctx, deps)
	if err != nil {
		return nil, ListCalendarsOutput{}, err
	}
	limit, err := NormalizeListLimit(in.Limit)
	if err != nil {
		return nil, ListCalendarsOutput{}, err
	}
	page, err := calSvc.ListCalendars(ctx, principal.WorkspaceID, strings.TrimSpace(in.Cursor), limit)
	if err != nil {
		return nil, ListCalendarsOutput{}, mapCalendarToolError(err)
	}
	items := make([]CalendarItem, 0, len(page.Items))
	for _, row := range page.Items {
		items = append(items, CalendarItem{
			ID:       row.ID,
			Name:     row.Name,
			Slug:     row.Slug,
			Color:    row.Color,
			Hidden:   row.Hidden,
			ReadOnly: row.ReadOnly,
			Synced:   row.SyncConnectionID.Valid && strings.TrimSpace(row.SyncConnectionID.String) != "",
			ETag:     calendar.CollectionETag(row.ID, row.Version),
		})
	}
	out := ListCalendarsOutput{
		Calendars: items,
		HasMore:   page.HasMore,
	}
	if page.NextCursor != nil {
		out.NextCursor = *page.NextCursor
	}
	return nil, out, nil
}

func handleListEvents(ctx context.Context, deps Dependencies, in ListEventsInput) (*sdkmcp.CallToolResult, ListEventsOutput, error) {
	principal, _, calSvc, err := requireCalendarContext(ctx, deps)
	if err != nil {
		return nil, ListEventsOutput{}, err
	}
	limit, err := NormalizeListLimit(in.Limit)
	if err != nil {
		return nil, ListEventsOutput{}, err
	}
	tz, loc, err := resolveWorkspaceTimezone(ctx, deps, principal.WorkspaceID, in.Timezone)
	if err != nil {
		return nil, ListEventsOutput{}, err
	}

	now := time.Now()
	if deps.Clock != nil {
		now = deps.Clock.Now()
	}
	todayStr := now.In(loc).Format(time.DateOnly)
	todayTime, _ := time.Parse(time.DateOnly, todayStr)

	startTime := todayTime
	if raw := strings.TrimSpace(in.StartDate); raw != "" {
		parsed, perr := time.Parse(time.DateOnly, raw)
		if perr != nil || parsed.Year() < 1 {
			return nil, ListEventsOutput{}, NewToolInputError("start_date must be a valid YYYY-MM-DD date")
		}
		startTime = parsed
	}

	var endTime time.Time
	if raw := strings.TrimSpace(in.EndDate); raw != "" {
		parsed, perr := time.Parse(time.DateOnly, raw)
		if perr != nil || parsed.Year() < 1 {
			return nil, ListEventsOutput{}, NewToolInputError("end_date must be a valid YYYY-MM-DD date")
		}
		if parsed.Before(startTime) {
			return nil, ListEventsOutput{}, NewToolInputError("end_date must not be before start_date")
		}
		if parsed.After(startTime.AddDate(0, 0, maxCalendarWindowDays-1)) {
			return nil, ListEventsOutput{}, NewToolInputErrorf("calendar recurrence expansion window must not exceed %d days", maxCalendarWindowDays)
		}
		endTime = parsed
	} else {
		days := in.Days
		if days == 0 {
			days = defaultCalendarListDays
		}
		if days < 1 || days > maxCalendarWindowDays {
			return nil, ListEventsOutput{}, NewToolInputErrorf("days must be between 1 and %d", maxCalendarWindowDays)
		}
		endTime = startTime.AddDate(0, 0, days-1)
	}

	calendarFilter := strings.TrimSpace(in.CalendarID)
	if calendarFilter != "" {
		if _, err := calSvc.GetCalendar(ctx, principal.WorkspaceID, calendarFilter); err != nil {
			return nil, ListEventsOutput{}, mapCalendarToolError(err)
		}
	}

	startStr := startTime.Format(time.DateOnly)
	endStr := endTime.Format(time.DateOnly)
	exclusiveEndStr := endTime.AddDate(0, 0, 1).Format(time.DateOnly)

	out := ListEventsOutput{
		StartDate: startStr,
		EndDate:   endStr,
		Timezone:  tz,
		Events:    []CalendarEventListItem{},
	}

	after := strings.TrimSpace(in.Cursor)
	if calendarFilter == "" {
		page, err := calSvc.ListOccurrences(ctx, principal.WorkspaceID, startStr, exclusiveEndStr, tz, after, limit)
		if err != nil {
			return nil, ListEventsOutput{}, mapCalendarToolError(err)
		}
		out.Incomplete = page.Incomplete
		out.HasMore = page.HasMore
		if page.NextCursor != nil {
			out.NextCursor = *page.NextCursor
		}
		for _, ev := range page.Items {
			out.Events = append(out.Events, shapeCalendarListItem(ev))
		}
	} else {
		// Paginate occurrence expansion while filtering to one Calendar so callers
		// get up to limit matching occurrences with a valid continuation cursor.
		for pages := 0; pages < maxCalendarFilterPages && len(out.Events) < limit; pages++ {
			remaining := limit - len(out.Events)
			page, err := calSvc.ListOccurrences(ctx, principal.WorkspaceID, startStr, exclusiveEndStr, tz, after, remaining)
			if err != nil {
				return nil, ListEventsOutput{}, mapCalendarToolError(err)
			}
			if page.Incomplete {
				out.Incomplete = true
			}
			for _, ev := range page.Items {
				if ev.CalendarID != calendarFilter {
					continue
				}
				out.Events = append(out.Events, shapeCalendarListItem(ev))
			}
			if !page.HasMore || page.NextCursor == nil || *page.NextCursor == "" {
				out.HasMore = false
				out.NextCursor = ""
				break
			}
			after = *page.NextCursor
			out.HasMore = true
			out.NextCursor = after
		}
	}

	if raw, err := json.Marshal(out); err == nil {
		out.TotalBytes = len(raw)
		out.ReturnedBytes = len(raw)
	}
	return nil, out, nil
}

func handleGetEvent(ctx context.Context, deps Dependencies, in GetEventInput) (*sdkmcp.CallToolResult, GetEventOutput, error) {
	principal, grant, calSvc, err := requireCalendarContext(ctx, deps)
	if err != nil {
		return nil, GetEventOutput{}, err
	}
	eventID := strings.TrimSpace(in.ID)
	if eventID == "" {
		return nil, GetEventOutput{}, NewToolInputError("id is required")
	}
	detail, err := calSvc.GetEvent(ctx, principal.WorkspaceID, eventID, strings.TrimSpace(in.RecurrenceID))
	if err != nil {
		return nil, GetEventOutput{}, mapCalendarToolError(err)
	}
	shaped, meta, err := shapeCalendarEventDetail(detail, grant.Effective)
	if err != nil {
		return nil, GetEventOutput{}, mapCalendarToolError(err)
	}
	return nil, GetEventOutput{
		Event:         shaped,
		Truncated:     meta.Truncated,
		TotalBytes:    meta.TotalBytes,
		ReturnedBytes: meta.ReturnedBytes,
	}, nil
}

func handleCreateEvent(ctx context.Context, deps Dependencies, in CreateEventInput) (*sdkmcp.CallToolResult, EventMutationOutput, error) {
	principal, grant, calSvc, err := requireCalendarContext(ctx, deps)
	if err != nil {
		return nil, EventMutationOutput{}, err
	}
	if deps.Store == nil || deps.Store() == nil {
		return nil, EventMutationOutput{}, search.ErrServiceUnavailable
	}
	calID := strings.TrimSpace(in.CalendarID)
	if calID == "" {
		return nil, EventMutationOutput{}, NewToolInputError("calendar_id is required")
	}
	summary := strings.TrimSpace(in.Summary)
	if summary == "" {
		return nil, EventMutationOutput{}, NewToolInputError("summary is required")
	}
	start := strings.TrimSpace(in.Start)
	if start == "" {
		return nil, EventMutationOutput{}, NewToolInputError("start is required")
	}

	fields := calendar.Fields{
		Summary:       &summary,
		Start:         &start,
		End:           in.End,
		Timezone:      in.Timezone,
		Location:      in.Location,
		URL:           in.URL,
		ConferenceURL: in.ConferenceURL,
		Description:   in.Description,
		Availability:  in.Availability,
		Recurrence:    convertCalendarRecurrenceInput(in.Recurrence),
		Attendees:     in.Attendees,
	}

	origin := calendar.OriginMCP(principal.UserID)
	var row sqlcgen.CalendarEvent
	err = deps.Store().WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := authorizeMCPMutationTx(ctx, deps, q, principal); err != nil {
			return err
		}
		var txErr error
		row, txErr = calSvc.CreateEventTx(ctx, q, origin, principal.WorkspaceID, calID, "", fields)
		return txErr
	})
	if err != nil {
		return nil, EventMutationOutput{}, mapCalendarToolError(err)
	}
	shaped, _, err := shapeCalendarEventDetail(calendar.EventDetail{Row: row}, grant.Effective)
	if err != nil {
		return nil, EventMutationOutput{}, mapCalendarToolError(err)
	}
	return nil, EventMutationOutput{Event: shaped}, nil
}

func handleUpdateEvent(ctx context.Context, deps Dependencies, in UpdateEventInput) (*sdkmcp.CallToolResult, EventMutationOutput, error) {
	principal, grant, calSvc, err := requireCalendarContext(ctx, deps)
	if err != nil {
		return nil, EventMutationOutput{}, err
	}
	eventID := strings.TrimSpace(in.ID)
	if eventID == "" {
		return nil, EventMutationOutput{}, NewToolInputError("id is required")
	}
	etag := strings.TrimSpace(in.ETag)
	if etag == "" {
		return nil, EventMutationOutput{}, NewToolInputError("etag is required for update_event")
	}

	fields := calendar.Fields{
		Summary:       in.Summary,
		Start:         in.Start,
		End:           in.End,
		Timezone:      in.Timezone,
		Location:      in.Location,
		URL:           in.URL,
		ConferenceURL: in.ConferenceURL,
		Description:   in.Description,
		Availability:  in.Availability,
		Recurrence:    convertCalendarRecurrenceInput(in.Recurrence),
		Attendees:     in.Attendees,
	}
	scope := calendar.EventScope{
		Scope:        strings.TrimSpace(in.Scope),
		RecurrenceID: strings.TrimSpace(in.RecurrenceID),
	}

	row, err := calSvc.EditEvent(ctx, principal, calendar.OriginMCP(principal.UserID), eventID, etag, scope, fields, in.DestinationCalendarID)
	if err != nil {
		return nil, EventMutationOutput{}, mapCalendarToolError(err)
	}
	shaped, _, err := shapeCalendarEventDetail(calendar.EventDetail{Row: row}, grant.Effective)
	if err != nil {
		return nil, EventMutationOutput{}, mapCalendarToolError(err)
	}
	return nil, EventMutationOutput{Event: shaped}, nil
}

func handleTrashEvent(ctx context.Context, deps Dependencies, in TrashEventInput) (*sdkmcp.CallToolResult, TrashEventOutput, error) {
	principal, _, calSvc, err := requireCalendarContext(ctx, deps)
	if err != nil {
		return nil, TrashEventOutput{}, err
	}
	eventID := strings.TrimSpace(in.ID)
	if eventID == "" {
		return nil, TrashEventOutput{}, NewToolInputError("id is required")
	}
	etag := strings.TrimSpace(in.ETag)
	if etag == "" {
		return nil, TrashEventOutput{}, NewToolInputError("etag is required for trash_event")
	}
	scope := calendar.EventScope{
		Scope:        strings.TrimSpace(in.Scope),
		RecurrenceID: strings.TrimSpace(in.RecurrenceID),
	}
	if err := calSvc.DeleteEvent(ctx, principal, calendar.OriginMCP(principal.UserID), eventID, etag, scope); err != nil {
		return nil, TrashEventOutput{}, mapCalendarToolError(err)
	}
	return nil, TrashEventOutput{
		ID:     eventID,
		Status: "trashed",
	}, nil
}

func requireCalendarContext(ctx context.Context, deps Dependencies) (*authctx.Principal, auth.MCPGrant, *calendar.Service, error) {
	principal, ok := PrincipalFromContext(ctx)
	if !ok {
		return nil, auth.MCPGrant{}, nil, NewToolInputError("unauthenticated")
	}
	grant, ok := GrantFromContext(ctx)
	if !ok {
		return nil, auth.MCPGrant{}, nil, auth.ErrMCPPermissionDenied
	}
	if deps.Calendar == nil || deps.Calendar() == nil {
		return nil, auth.MCPGrant{}, nil, search.ErrServiceUnavailable
	}
	return principal, grant, deps.Calendar(), nil
}

func convertCalendarRecurrenceInput(in *CalendarRecurrenceInputArg) *calendar.RecurrenceRule {
	if in == nil {
		return nil
	}
	return &calendar.RecurrenceRule{
		Frequency: in.Frequency,
		Interval:  in.Interval,
		Weekdays:  in.Weekdays,
		MonthlyBy: in.MonthlyBy,
		Count:     in.Count,
		Until:     in.Until,
	}
}

func shapeCalendarListItem(ev calendar.EventSummary) CalendarEventListItem {
	summary, _ := TruncateTextUTF8(ev.Summary, maxSearchExcerptBytes)
	return CalendarEventListItem{
		ID:            ev.ID,
		CalendarID:    ev.CalendarID,
		Summary:       WrapUntrustedText("calendar_summary", summary),
		Start:         ev.Start,
		StartZone:     ev.StartZone,
		End:           ev.End,
		EndZone:       ev.EndZone,
		Recurring:     ev.Recurring,
		RecurrenceID:  ev.RecurrenceID,
		Participation: ev.Participation,
		ETag:          ev.ETag,
	}
}

func shapeCalendarEventDetail(detail calendar.EventDetail, perms auth.MCPPermissions) (CalendarEventDetail, TruncationMeta, error) {
	row := detail.Row
	payload, err := calendar.Inspect(row.Ical)
	if err != nil {
		return CalendarEventDetail{}, TruncationMeta{}, err
	}
	end, endZone := calendar.CalendarEnd(row.StartsAt, row.UnresolvedStartZone, row.EndsAt, row.UnresolvedEndZone, row.Ical)

	summaryText, _ := TruncateTextUTF8(row.Summary, maxSearchExcerptBytes)
	descWrapped, descMeta := WrapUntrustedTruncatedText("calendar_description", payload.Description, DefaultTextCapBytes)
	var locationWrapped *UntrustedText
	if strings.TrimSpace(payload.Location) != "" {
		locText, _ := TruncateTextUTF8(payload.Location, maxSearchExcerptBytes)
		w := WrapUntrustedText("calendar_location", locText)
		locationWrapped = &w
	}

	attendees := make([]string, len(payload.Attendees))
	copy(attendees, payload.Attendees)

	var rec *CalendarRecurrenceItem
	if payload.Recurrence != nil {
		var weekdays []string
		if len(payload.Recurrence.Weekdays) > 0 {
			weekdays = make([]string, len(payload.Recurrence.Weekdays))
			copy(weekdays, payload.Recurrence.Weekdays)
		}
		rec = &CalendarRecurrenceItem{
			Frequency: payload.Recurrence.Frequency,
			Interval:  payload.Recurrence.Interval,
			Weekdays:  weekdays,
			MonthlyBy: payload.Recurrence.MonthlyBy,
			Count:     payload.Recurrence.Count,
			Until:     payload.Recurrence.Until,
		}
	}

	var linkedEmail *CalendarLinkedEmailItem
	if detail.LinkedEmail != nil && perms.Mail.Read {
		le := detail.LinkedEmail
		subjText, _ := TruncateTextUTF8(le.Subject, maxSearchExcerptBytes)
		item := &CalendarLinkedEmailItem{
			MessageID:       le.MessageID,
			Status:          le.Status,
			Subject:         WrapUntrustedText("email_subject", subjText),
			SentAt:          le.SentAt,
			MessageIDHeader: le.MessageIDHeader,
			ThreadID:        le.ThreadID,
			AccountID:       le.AccountID,
			FolderID:        le.FolderID,
		}
		if le.Sender != nil && *le.Sender != "" {
			senderText, _ := TruncateTextUTF8(*le.Sender, maxSearchExcerptBytes)
			wrappedSender := WrapUntrustedText("email_header", senderText)
			item.Sender = &wrappedSender
		}
		linkedEmail = item
	}

	return CalendarEventDetail{
		ID:                row.ID,
		CalendarID:        row.CalendarID,
		UID:               row.Uid,
		Summary:           WrapUntrustedText("calendar_summary", summaryText),
		Description:       descWrapped,
		Start:             row.StartsAt,
		StartZone:         row.UnresolvedStartZone,
		End:               end,
		EndZone:           endZone,
		WallStart:         payload.WallStart,
		WallEnd:           payload.WallEnd,
		Timezone:          payload.Timezone,
		EndTimezone:       payload.EndTimezone,
		Location:          locationWrapped,
		URL:               payload.URL,
		ConferenceURL:     payload.ConferenceURL,
		Availability:      payload.Availability,
		Recurring:         row.Recurring,
		Recurrence:        rec,
		RecurrenceSummary: payload.RecurrenceSummary,
		Organizer:         payload.Organizer,
		Attendees:         attendees,
		HasAttendees:      len(attendees) > 0 || len(detail.AttendeeStatuses) > 0,
		Participation:     detail.Participation,
		SyncState:         detail.SyncState,
		LinkedEmail:       linkedEmail,
		ETag:              calendar.CollectionETag(row.ID, row.Version),
	}, descMeta, nil
}

func mapCalendarToolError(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, auth.ErrMCPPermissionDenied) {
		return err
	}
	if errors.Is(err, auth.ErrMCPDisabled) || errors.Is(err, auth.ErrMCPUserDisabled) || errors.Is(err, authctx.ErrUnauthenticated) {
		return auth.ErrMCPPermissionDenied
	}
	switch {
	case errors.Is(err, calendar.ErrMCPAttendeesForbidden):
		return NewToolInputError(calendar.ErrMCPAttendeesForbidden.Error())
	case errors.Is(err, calendar.ErrRecurring):
		return NewToolInputError(calendar.ErrRecurring.Error())
	case errors.Is(err, calendar.ErrOccurrenceNotFound):
		return NewToolInputError(calendar.ErrOccurrenceNotFound.Error())
	case errors.Is(err, calendar.ErrSeriesSplit):
		return NewToolInputError(calendar.ErrSeriesSplit.Error())
	case errors.Is(err, calendar.ErrDeleteStandaloneEvent):
		return NewToolInputError(calendar.ErrDeleteStandaloneEvent.Error())
	case errors.Is(err, calendar.ErrInvalidOrigin):
		return NewToolInputError(calendar.ErrInvalidOrigin.Error())
	}
	return err
}

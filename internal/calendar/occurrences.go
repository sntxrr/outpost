package calendar

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const occurrenceSourceBatch = 16

// OccurrencePage is a cursor-paginated page of expanded Calendar occurrences.
type OccurrencePage struct {
	pagination.Page[EventSummary]
	Incomplete bool
}

// ListOccurrences expands Calendar occurrences overlapping [start, end) in
// timezone, populating occurrence-scoped participation for invited events.
func (s *Service) ListOccurrences(ctx context.Context, workspaceID, start, end, timezone, after string, limit int) (OccurrencePage, error) {
	window, err := NewOccurrenceWindow(start, end, timezone)
	if err != nil {
		return OccurrencePage{}, httpx.NewProblem(422, "invalid_calendar_range", err.Error())
	}
	cursor, err := ReadCursor(after, id.PrefixEvent)
	if err != nil {
		return OccurrencePage{}, err
	}
	var rows []sqlcgen.CalendarEvent
	var addresses map[string]string
	var received map[string]string
	var localWritable map[string]bool
	var workspaceSelf map[string]bool
	err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		rows, err = q.ListCalendarOccurrenceSources(ctx, sqlcgen.ListCalendarOccurrenceSourcesParams{
			WorkspaceID:  workspaceID,
			AfterID:      cursor.ID,
			ResumeSeries: cursor.ID != "" && cursor.Timestamp != "end",
			// The indexed projection may be UTC, a floating wall time, or a legacy
			// end. The exact overlap test uses canonical data and the viewer zone
			// below.
			LatestStart: window.End.AddDate(0, 0, 2).Format(time.DateOnly),
			EarliestEnd: window.Start.AddDate(0, 0, -2).Format(time.DateOnly),
			PageSize:    occurrenceSourceBatch + 1,
		})
		if err != nil {
			return err
		}
		addresses, received, localWritable, err = occurrenceAttendeeAddressesTx(ctx, q, workspaceID, rows)
		if err != nil {
			return err
		}
		limitRows := min(len(rows), occurrenceSourceBatch)
		for _, row := range rows[:limitRows] {
			if containsFoldASCII(row.Ical, "ATTENDEE") {
				workspaceSelf, err = s.workspaceSelfAddressesTx(ctx, q, workspaceID)
				return err
			}
		}
		return nil
	})
	if err != nil {
		return OccurrencePage{}, MapError(err)
	}
	page, err := projectOccurrencePage(ctx, window, rows, addresses, received, localWritable, workspaceSelf, cursor, limit)
	return page, MapError(err)
}

func occurrenceAttendeeAddressesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, rows []sqlcgen.CalendarEvent) (map[string]string, map[string]string, map[string]bool, error) {
	if len(rows) == 0 {
		return nil, nil, nil, nil
	}
	byCalendar := make(map[string]string)
	localWritable := make(map[string]bool)
	byEvent := make(map[string]string, len(rows))
	var received map[string]string
	limit := min(len(rows), occurrenceSourceBatch)
	for _, row := range rows[:limit] {
		address, seen := byCalendar[row.CalendarID]
		if !seen {
			var err error
			address, err = AccountAddressTx(ctx, q, workspaceID, row.CalendarID)
			if err != nil {
				return nil, nil, nil, err
			}
			byCalendar[row.CalendarID] = address
			cal, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: workspaceID, ID: row.CalendarID})
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return nil, nil, nil, err
			}
			if err == nil {
				localWritable[row.CalendarID] = !cal.ReadOnly && !cal.SyncConnectionID.Valid
			}
		}
		if containsFoldASCII(row.Ical, "ATTENDEE") {
			invited, err := q.GetCalendarEventInvitation(ctx, sqlcgen.GetCalendarEventInvitationParams{
				WorkspaceID: workspaceID,
				EventID:     row.ID,
			})
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return nil, nil, nil, err
			}
			if err == nil {
				if received == nil {
					received = make(map[string]string)
				}
				received[row.ID] = invited.AttendeeAddress
				if address == "" {
					address = invited.AttendeeAddress
				}
			}
		}
		if address != "" {
			byEvent[row.ID] = address
		}
	}
	return byEvent, received, localWritable, nil
}

// GetOccurrence finds one specific occurrence of eventID on date matching
// recurrenceID.
func (s *Service) GetOccurrence(ctx context.Context, workspaceID, eventID, dateStr, recurrenceID string) (EventSummary, error) {
	var (
		row       sqlcgen.CalendarEvent
		address   string
		eventSelf map[string]bool
		selfOpts  SelfMatchOptions
	)
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		row, err = q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{
			WorkspaceID: workspaceID,
			ID:          eventID,
		})
		if err != nil {
			return err
		}
		address, err = AccountAddressTx(ctx, q, row.WorkspaceID, row.CalendarID)
		if err != nil {
			return err
		}
		if containsFoldASCII(row.Ical, "ATTENDEE") {
			eventSelf, selfOpts, err = s.eventSelfContextTx(ctx, q, row.WorkspaceID, row.CalendarID, row.ID)
			if err != nil {
				return err
			}
		}
		if address == "" {
			invited, err := q.GetCalendarEventInvitation(ctx, sqlcgen.GetCalendarEventInvitationParams{
				WorkspaceID: row.WorkspaceID,
				EventID:     row.ID,
			})
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return err
			}
			if err == nil {
				address = invited.AttendeeAddress
			}
		}
		return nil
	})
	if err != nil {
		return EventSummary{}, MapError(err)
	}
	date, err := time.Parse(time.DateOnly, dateStr)
	if err != nil || date.Year() < 1 {
		return EventSummary{}, httpx.NewProblem(422, "invalid_calendar_range", "Supply the date of the occurrence as YYYY-MM-DD.")
	}
	occurrence, found, err := FindOccurrence(ctx, row.Ical, date, recurrenceID)
	if err != nil {
		return EventSummary{}, MapError(err)
	}
	if !found {
		return EventSummary{}, httpx.NewProblem(404, "not_found", "Calendar occurrence not found.")
	}
	item := OccurrenceSummary(row, occurrence)
	if address != "" {
		item.Participation = ParticipationForOccurrence(row.Ical, address, occurrence.RecurrenceID)
	}
	if containsFoldASCII(row.Ical, "ATTENDEE") {
		item.HasGuests = HasGuestsForOccurrenceWithSelf(row.Ical, occurrence.RecurrenceID, eventSelf, selfOpts)
	}
	return item, nil
}

// OccurrenceSummary projects one expanded Occurrence and its source row into
// an EventSummary.
func OccurrenceSummary(row sqlcgen.CalendarEvent, occurrence Occurrence) EventSummary {
	item := EventSummary{
		ID:            row.ID,
		CalendarID:    row.CalendarID,
		Summary:       occurrence.Summary,
		Start:         occurrence.Start,
		StartZone:     occurrence.StartZone,
		End:           occurrence.End,
		EndZone:       occurrence.EndZone,
		Recurring:     row.Recurring,
		EditableStart: row.EditableStart,
		ETag:          CollectionETag(row.ID, row.Version),
		RecurrenceID:  occurrence.RecurrenceID,
	}
	if occurrence.RecurrenceID != "" {
		details := occurrence.Details
		item.OccurrenceDetails = &details
	}
	return item
}

func projectOccurrencePage(ctx context.Context, window OccurrenceWindow, rows []sqlcgen.CalendarEvent, addresses, received map[string]string, localWritable map[string]bool, workspaceSelf map[string]bool, cursor pagination.Cursor, limit int) (OccurrencePage, error) {
	page := OccurrencePage{Page: pagination.Page[EventSummary]{Items: make([]EventSummary, 0, limit)}}
	position := cursor
	for i, row := range rows {
		if i == occurrenceSourceBatch || len(page.Items) == limit {
			page.HasMore = true
			break
		}
		expansion, err := ExpandOccurrences(ctx, row.Ical, window)
		if err != nil && ctx.Err() != nil {
			return page, ctx.Err()
		}
		page.Incomplete = page.Incomplete || err != nil || expansion.Incomplete
		participationFor := newParticipationLookup(row.Ical, addresses[row.ID])
		eventSelf := workspaceSelf
		invitedAddr, isReceived := received[row.ID]
		if isReceived {
			eventSelf = mergeSelfAddresses(workspaceSelf, invitedAddr)
		}
		hasGuestsFor := newOccurrenceHasGuestsLookup(row.Ical, eventSelf, SelfMatchOptions{
			ReceivedInvitation:     isReceived,
			AllowOrganizerFallback: localWritable[row.CalendarID] && !isReceived && len(eventSelf) == 0,
		})
		position = pagination.Cursor{ID: row.ID, Timestamp: "end"}
		for _, occurrence := range expansion.Occurrences {
			if row.ID == cursor.ID && occurrence.RecurrenceID <= cursor.Timestamp {
				continue
			}
			if len(page.Items) == limit {
				page.HasMore = true
				return occurrencePageCursor(page, position)
			}
			item := OccurrenceSummary(row, occurrence)
			if participationFor != nil {
				item.Participation = participationFor(occurrence.RecurrenceID)
			}
			if hasGuestsFor != nil {
				item.HasGuests = hasGuestsFor(occurrence.RecurrenceID)
			}
			page.Items = append(page.Items, item)
			position.Timestamp = occurrence.RecurrenceID
		}
		position.Timestamp = "end"
	}
	return occurrencePageCursor(page, position)
}

func occurrencePageCursor(page OccurrencePage, position pagination.Cursor) (OccurrencePage, error) {
	if page.HasMore {
		encoded, err := pagination.EncodeCursor(position)
		if err != nil {
			return page, err
		}
		page.NextCursor = &encoded
	}
	return page, nil
}

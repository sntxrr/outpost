package calendar

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strconv"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// EventSummary is one projected Calendar event item returned by Agenda and
// occurrence listings.
type EventSummary struct {
	ID                string
	CalendarID        string
	Summary           string
	Start             string
	StartZone         string
	End               string
	EndZone           string
	EditableStart     bool
	Recurring         bool
	RecurrenceID      string
	OccurrenceDetails *Details
	Participation     string
	HasGuests         bool
	ETag              string
}

// EventDetail is a full event read including canonical iCalendar, sync upload
// state, invitation participation status, attendee statuses, external-guest
// status, counter-proposal availability, active following-task count, and any
// private Outpost-only linked email.
type EventDetail struct {
	Row                  sqlcgen.CalendarEvent
	SyncState            string
	SyncDetail           string
	Participation        string
	AttendeeStatuses     []AttendeeStatus
	HasGuests            bool
	CanCounter           bool
	CounterBlockedReason string
	FollowingTaskCount   int64
	LinkedEmail          *LinkedEmailResource
}

// EventScope identifies the recurrence scope of an event edit or delete.
type EventScope struct {
	Scope        string
	RecurrenceID string
}

// CalendarEnd projects legacy events whose ends_at column is empty.
func CalendarEnd(start, startZone, end, zone, raw string) (string, string) {
	if end != "" {
		return end, zone
	}
	payload, err := Inspect(raw)
	if err != nil || payload.End == "" {
		return start, startZone
	}
	return payload.End, payload.EndZone
}

// ListEvents returns a cursor-paginated page of Agenda events ordered by start.
func (s *Service) ListEvents(ctx context.Context, workspaceID, after string, limit int) (pagination.Page[EventSummary], error) {
	cursor, err := ReadCursor(after, id.PrefixEvent)
	if err != nil {
		return pagination.Page[EventSummary]{}, err
	}
	var (
		rows          []sqlcgen.ListCalendarEventsRow
		workspaceSelf map[string]bool
	)
	err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		rows, err = q.ListCalendarEvents(ctx, sqlcgen.ListCalendarEventsParams{
			WorkspaceID: workspaceID,
			AfterStart:  cursor.Timestamp,
			AfterID:     cursor.ID,
			PageSize:    int64(limit + 1),
		})
		if err != nil {
			return err
		}
		for _, row := range rows {
			if row.ProjectionIcal != "" && containsFoldASCII(row.ProjectionIcal, "ATTENDEE") {
				workspaceSelf, err = s.workspaceSelfAddressesTx(ctx, q, workspaceID)
				return err
			}
		}
		return nil
	})
	if err != nil {
		return pagination.Page[EventSummary]{}, MapError(err)
	}
	items := make([]EventSummary, 0, len(rows))
	for _, row := range rows {
		end, zone := CalendarEnd(row.StartsAt, row.UnresolvedStartZone, row.EndsAt, row.UnresolvedEndZone, row.ProjectionIcal)
		hasGuests := false
		if row.ProjectionIcal != "" && containsFoldASCII(row.ProjectionIcal, "ATTENDEE") {
			eventSelf := workspaceSelf
			isReceived := row.InvitedAttendeeAddress != ""
			if isReceived {
				eventSelf = mergeSelfAddresses(workspaceSelf, row.InvitedAttendeeAddress)
			}
			isLocalWritable := !row.CalendarReadOnly && !row.CalendarSyncConnectionID.Valid
			hasGuests = HasGuestsWithSelf(row.ProjectionIcal, eventSelf, SelfMatchOptions{
				ReceivedInvitation:     isReceived,
				AllowOrganizerFallback: isLocalWritable && !isReceived && len(eventSelf) == 0,
			})
		}
		items = append(items, EventSummary{
			ID:            row.ID,
			CalendarID:    row.CalendarID,
			Summary:       row.Summary,
			Start:         row.StartsAt,
			StartZone:     row.UnresolvedStartZone,
			End:           end,
			EndZone:       zone,
			EditableStart: row.EditableStart,
			Recurring:     row.Recurring,
			HasGuests:     hasGuests,
			ETag:          CollectionETag(row.ID, row.Version),
		})
	}
	page, err := pagination.BuildPage(items, limit, func(row EventSummary) pagination.Cursor {
		return pagination.Cursor{Timestamp: row.Start, ID: row.ID}
	})
	return page, MapError(err)
}

// GetEvent reads an event along with its provider sync state, invitation
// participation status, and attendee statuses in one read transaction. When
// recurrenceID is non-empty, participation and attendee statuses reflect that
// occurrence (reading a matching RECURRENCE-ID override first and falling back
// to the series master).
func (s *Service) GetEvent(ctx context.Context, workspaceID, eventID, recurrenceID string) (EventDetail, error) {
	var out EventDetail
	recurrenceID = strings.TrimSpace(recurrenceID)
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: workspaceID, ID: eventID})
		if err != nil {
			return err
		}
		if recurrenceID != "" {
			if _, err := recurrenceKeyTime(recurrenceID); err != nil {
				return httpx.NewProblem(422, "invalid_recurrence_scope", "Supply a valid occurrence identity.")
			}
		}
		out.Row = row
		out.SyncState, out.SyncDetail, err = s.outbox.EventSyncStateTx(ctx, q, workspaceID, row.ID)
		if err != nil {
			return err
		}
		out.Participation, err = EventParticipationForOccurrenceTx(ctx, q, row, recurrenceID)
		if err != nil {
			return err
		}
		if err := s.HydrateEventGuestsTx(ctx, q, row, recurrenceID, &out); err != nil {
			return err
		}
		out.CanCounter, out.CounterBlockedReason, err = eventCounterAvailabilityTx(ctx, q, row, recurrenceID)
		if err != nil {
			return err
		}
		if hook := s.getEventFollowHook(); hook != nil {
			out.FollowingTaskCount, err = hook.CountFollowingTasksTx(ctx, q, workspaceID, row)
			if err != nil {
				return err
			}
		}
		out.LinkedEmail, err = resolveEventEmailLinkTx(ctx, q, workspaceID, row.ID)
		return err
	})
	return out, MapError(err)
}

// CreateEventTx builds and inserts a new Calendar event inside the caller's
// write transaction (such as the transactional creation middleware).
func (s *Service) CreateEventTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspaceID, calendarID, rawICal string, fields Fields) (sqlcgen.CalendarEvent, error) {
	detail, err := s.CreateEventWithLinkTx(ctx, q, origin, workspaceID, calendarID, rawICal, fields, "")
	return detail.Row, err
}

// CreateEventWithLinkTx builds and inserts a new Calendar event and optionally
// attaches a private Outpost-only Linked Email inside the caller's write
// transaction. The linked email is never written into the event's iCalendar.
func (s *Service) CreateEventWithLinkTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspaceID, calendarID, rawICal string, fields Fields, linkedEmailID string) (EventDetail, error) {
	if err := origin.Validate(); err != nil {
		return EventDetail{}, err
	}
	if !origin.AllowsReadOnlyCalendar() {
		if err := RequireWritableCalendarTx(ctx, q, workspaceID, calendarID); err != nil {
			return EventDetail{}, MapError(err)
		}
	}
	entityID, err := id.New(id.PrefixEvent)
	if err != nil {
		return EventDetail{}, MapError(err)
	}
	payload, err := Create(rawICal, entityID, fields, s.clock.Now())
	if err != nil {
		return EventDetail{}, FieldsError(err)
	}
	row, err := s.InsertEventTx(ctx, q, origin, workspaceID, calendarID, entityID, "", payload)
	if err != nil {
		return EventDetail{}, MapError(err)
	}
	var linked *LinkedEmailResource
	if trimmed := strings.TrimSpace(linkedEmailID); trimmed != "" {
		if err := applyEventEmailLinkTx(ctx, q, s.clock.Now(), workspaceID, row.ID, LinkedEmailPatch{
			Set:       true,
			MessageID: trimmed,
		}); err != nil {
			return EventDetail{}, MapError(err)
		}
		linked, err = resolveEventEmailLinkTx(ctx, q, workspaceID, row.ID)
		if err != nil {
			return EventDetail{}, MapError(err)
		}
	}
	detail := EventDetail{Row: row, LinkedEmail: linked}
	if err := s.HydrateEventGuestsTx(ctx, q, row, "", &detail); err != nil {
		return EventDetail{}, MapError(err)
	}
	return detail, nil
}

// EditEvent edits an event at the selected recurrence scope with ETag matching
// and optional move to destinationCalendarID.
func (s *Service) EditEvent(ctx context.Context, p *authctx.Principal, origin Origin, eventID, ifMatch string, scope EventScope, fields Fields, destinationCalendarID *string) (sqlcgen.CalendarEvent, error) {
	detail, err := s.EditEventWithLink(ctx, p, origin, eventID, ifMatch, scope, fields, destinationCalendarID, LinkedEmailPatch{})
	return detail.Row, err
}

// EditEventWithLink edits an event at the selected recurrence scope with ETag
// matching, optional Calendar move, and optional private Linked Email update.
// A linked-email-only update bumps the local event version/ETag (for optimistic
// concurrency and SSE sync) without modifying iCalendar or pushing to external
// providers. For recurring events, changing or clearing the linked email
// requires scope="series".
func (s *Service) EditEventWithLink(ctx context.Context, p *authctx.Principal, origin Origin, eventID, ifMatch string, scope EventScope, fields Fields, destinationCalendarID *string, linkedEmail LinkedEmailPatch) (EventDetail, error) {
	if err := origin.Validate(); err != nil {
		return EventDetail{}, err
	}
	var out EventDetail
	err := s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		row, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: workspace, ID: eventID})
		if err != nil {
			return err
		}
		if !origin.AllowsReadOnlyCalendar() {
			if err := RequireWritableCalendarTx(ctx, q, workspace, row.CalendarID); err != nil {
				return err
			}
		}
		if err := CheckETag(ifMatch, CollectionETag(row.ID, row.Version)); err != nil {
			return err
		}
		if err := s.checkMCPAttendeesAllowedTx(ctx, q, origin, workspace, row.ID, row.Ical); err != nil {
			return err
		}
		if row.Recurring && scope.Scope == "" {
			return FieldsError(ErrRecurring)
		}
		if linkedEmail.Set && (scope.Scope == "occurrence" || scope.Scope == "following") {
			return httpx.NewProblem(422, "invalid_recurrence_scope", "Choose the entire series to change or remove the linked email.")
		}
		var result sqlcgen.CalendarEvent
		localLinkOnly := linkedEmail.Set && fields.empty() && destinationCalendarID == nil
		if localLinkOnly {
			if scope.RecurrenceID != "" {
				return httpx.NewProblem(422, "invalid_recurrence_scope", "Supply an occurrence identity for this or following occurrences only.")
			}
			if err := applyEventEmailLinkTx(ctx, q, s.clock.Now(), workspace, row.ID, linkedEmail); err != nil {
				return err
			}
			result, err = q.TouchCalendarEventVersion(ctx, sqlcgen.TouchCalendarEventVersionParams{
				WorkspaceID: workspace,
				ID:          row.ID,
			})
			if err != nil {
				return err
			}
			if err := s.RecordEventUpsertTx(ctx, q, result); err != nil {
				return err
			}
		} else {
			result, _, err = s.changeEventTx(ctx, q, origin, row, scope, &fields, destinationCalendarID, EventFollowActionKeep)
			if err != nil {
				return err
			}
			if linkedEmail.Set {
				if err := applyEventEmailLinkTx(ctx, q, s.clock.Now(), workspace, result.ID, linkedEmail); err != nil {
					return err
				}
			} else if scope.Scope == "following" && result.ID != row.ID {
				if err := copyEventEmailLinkTx(ctx, q, s.clock.Now(), workspace, row.ID, result.ID); err != nil {
					return err
				}
			}
		}
		out.Row = result
		detailRecurrenceID := ""
		if scope.Scope == "occurrence" {
			detailRecurrenceID = scope.RecurrenceID
		}
		out.SyncState, out.SyncDetail, err = s.outbox.EventSyncStateTx(ctx, q, workspace, result.ID)
		if err != nil {
			return err
		}
		out.Participation, err = EventParticipationForOccurrenceTx(ctx, q, result, detailRecurrenceID)
		if err != nil {
			return err
		}
		if err := s.HydrateEventGuestsTx(ctx, q, result, detailRecurrenceID, &out); err != nil {
			return err
		}
		out.CanCounter, out.CounterBlockedReason, err = eventCounterAvailabilityTx(ctx, q, result, scope.RecurrenceID)
		if err != nil {
			return err
		}
		out.LinkedEmail, err = resolveEventEmailLinkTx(ctx, q, workspace, result.ID)
		return err
	})
	return out, err
}

// DeleteEventResult reports the Calendar Trash ID created when a delete moved
// a whole event, whole series, single occurrence, or following tail to Trash.
type DeleteEventResult struct {
	TrashID string
}

// DeleteEvent deletes an event (or one/following occurrences of a recurring
// series) with ETag matching, defaulting following tasks to keep.
func (s *Service) DeleteEvent(ctx context.Context, p *authctx.Principal, origin Origin, eventID, ifMatch string, scope EventScope) error {
	return s.DeleteEventWithAction(ctx, p, origin, eventID, ifMatch, scope, EventFollowActionKeep)
}

// DeleteEventWithAction deletes an event (or one/following occurrences of a
// recurring series) with ETag matching and applies followAction to Tasks
// following the event on whole-event or whole-series deletes.
func (s *Service) DeleteEventWithAction(ctx context.Context, p *authctx.Principal, origin Origin, eventID, ifMatch string, scope EventScope, followAction EventFollowAction) error {
	_, err := s.DeleteEventWithResult(ctx, p, origin, eventID, ifMatch, scope, followAction)
	return err
}

// DeleteEventWithResult deletes an event (or one/following occurrences of a
// recurring series) with ETag matching and returns the created Calendar Trash
// ID when the deleted event or partial recurrence entered Calendar Trash.
func (s *Service) DeleteEventWithResult(ctx context.Context, p *authctx.Principal, origin Origin, eventID, ifMatch string, scope EventScope, followAction EventFollowAction) (DeleteEventResult, error) {
	var res DeleteEventResult
	if err := origin.Validate(); err != nil {
		return res, err
	}
	switch followAction {
	case "", EventFollowActionKeep:
		followAction = EventFollowActionKeep
	case EventFollowActionDelete:
	default:
		return res, httpx.NewProblem(422, "invalid_following_tasks_action", "following_tasks_action must be keep or delete.")
	}
	err := s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		row, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: workspace, ID: eventID})
		if err != nil {
			return err
		}
		if !origin.AllowsReadOnlyCalendar() {
			if err := RequireWritableCalendarTx(ctx, q, workspace, row.CalendarID); err != nil {
				return err
			}
		}
		if err := CheckETag(ifMatch, CollectionETag(row.ID, row.Version)); err != nil {
			return err
		}
		if err := s.checkMCPAttendeesAllowedTx(ctx, q, origin, workspace, row.ID, row.Ical); err != nil {
			return err
		}
		_, trashID, err := s.changeEventTx(ctx, q, origin, row, scope, nil, nil, followAction)
		res.TrashID = trashID
		return err
	})
	return res, err
}

// DuplicateEventTx duplicates an event or whole series into calendarID inside
// the caller's write transaction.
func (s *Service) DuplicateEventTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspaceID, sourceEventID, ifMatch, calendarID string) (sqlcgen.CalendarEvent, error) {
	detail, err := s.DuplicateEventDetailTx(ctx, q, origin, workspaceID, sourceEventID, ifMatch, calendarID)
	return detail.Row, err
}

// DuplicateEventDetailTx duplicates an event or whole series into calendarID
// inside the caller's write transaction and returns the hydrated EventDetail.
func (s *Service) DuplicateEventDetailTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspaceID, sourceEventID, ifMatch, calendarID string) (EventDetail, error) {
	if err := origin.Validate(); err != nil {
		return EventDetail{}, err
	}
	source, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: workspaceID, ID: sourceEventID})
	if err != nil {
		return EventDetail{}, MapError(err)
	}
	if err := CheckETag(ifMatch, CollectionETag(source.ID, source.Version)); err != nil {
		return EventDetail{}, err
	}
	if err := s.checkMCPAttendeesAllowedTx(ctx, q, origin, workspaceID, source.ID, source.Ical); err != nil {
		return EventDetail{}, err
	}
	if !origin.AllowsReadOnlyCalendar() {
		if err := RequireWritableCalendarTx(ctx, q, workspaceID, calendarID); err != nil {
			return EventDetail{}, MapError(err)
		}
	}
	entityID, err := id.New(id.PrefixEvent)
	if err != nil {
		return EventDetail{}, MapError(err)
	}
	payload, err := Duplicate(source.Ical, entityID)
	if err != nil {
		return EventDetail{}, FieldsError(err)
	}
	row, err := s.InsertEventTx(ctx, q, origin, workspaceID, calendarID, entityID, "", payload)
	if err != nil {
		return EventDetail{}, MapError(err)
	}
	detail, err := s.HydrateEventDetailTx(ctx, q, row, "")
	return detail, MapError(err)
}

func validateResponseScope(scope EventScope) (EventScope, error) {
	scope.Scope = strings.TrimSpace(scope.Scope)
	scope.RecurrenceID = strings.TrimSpace(scope.RecurrenceID)
	switch scope.Scope {
	case "", "series":
		if scope.RecurrenceID != "" {
			return EventScope{}, httpx.NewProblem(422, "invalid_recurrence_scope", "Supply an occurrence identity only when answering a single occurrence.")
		}
		scope.Scope = "series"
	case "occurrence":
		if scope.RecurrenceID == "" {
			return EventScope{}, httpx.NewProblem(422, "invalid_recurrence_scope", "Supply an occurrence identity when answering a single occurrence.")
		}
		if _, err := recurrenceKeyTime(scope.RecurrenceID); err != nil {
			return EventScope{}, httpx.NewProblem(422, "invalid_recurrence_scope", "Supply a valid occurrence identity.")
		}
		scope.RecurrenceID = utcInstant(scope.RecurrenceID)
	default:
		return EventScope{}, httpx.NewProblem(422, "invalid_recurrence_scope", "Choose occurrence or series when answering an invitation.")
	}
	return scope, nil
}

// RespondEventOptions carries optional hooks that run inside the same write
// transaction as RespondToEventWithOptions so callers can check and record
// idempotency responses atomically with the event mutation.
type RespondEventOptions struct {
	// LoadReplay runs as the very first step inside the write transaction —
	// before loading the event or checking If-Match / ETag — so retrying a
	// queued RSVP with a stale If-Match after a dropped response returns the
	// saved 200 instead of 412. When replayed is true, RespondToEventWithOptions
	// returns without modifying state or invoking Remember.
	LoadReplay func(ctx context.Context, q *sqlcgen.Queries) (replayed bool, err error)
	// Remember runs after the mutation and after building the post-mutation
	// EventDetail inside the same write transaction.
	Remember func(ctx context.Context, q *sqlcgen.Queries, detail EventDetail) error
}

// RespondToEvent answers an invitation on a synced Calendar or a local event
// saved from an email invitation, for the whole series (default) or a single
// occurrence.
func (s *Service) RespondToEvent(ctx context.Context, p *authctx.Principal, origin Origin, eventID, ifMatch, status string, scope EventScope) (EventDetail, error) {
	detail, _, err := s.RespondToEventWithOptions(ctx, p, origin, eventID, ifMatch, status, scope, RespondEventOptions{})
	return detail, err
}

// RespondToEventWithOptions is RespondToEvent with optional single-transaction
// pre-ETag idempotency replay/remember hooks. It returns the post-mutation
// EventDetail (empty when replayed) and whether LoadReplay short-circuited the
// transaction.
func (s *Service) RespondToEventWithOptions(ctx context.Context, p *authctx.Principal, origin Origin, eventID, ifMatch, status string, scope EventScope, opts RespondEventOptions) (EventDetail, bool, error) {
	if err := origin.Validate(); err != nil {
		return EventDetail{}, false, err
	}
	if origin.Kind() == OriginKindMCP {
		return EventDetail{}, false, ErrMCPAttendeesForbidden
	}
	var (
		out      EventDetail
		replayed bool
	)
	err := s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		if opts.LoadReplay != nil {
			hit, err := opts.LoadReplay(ctx, q)
			if err != nil {
				return err
			}
			if hit {
				replayed = true
				return nil
			}
		}
		row, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: workspace, ID: eventID})
		if err != nil {
			return err
		}
		if !origin.AllowsReadOnlyCalendar() {
			if err := RequireWritableCalendarTx(ctx, q, workspace, row.CalendarID); err != nil {
				return err
			}
		}
		if err := CheckETag(ifMatch, CollectionETag(row.ID, row.Version)); err != nil {
			return err
		}
		scope, err = validateResponseScope(scope)
		if err != nil {
			return err
		}
		if partstat, ok := participationStatus[status]; !ok || status == ParticipationNeedsAction || partstat == "" {
			return FieldsError(errors.New("choose accepted, tentative or declined"))
		}
		address, err := AccountAddressTx(ctx, q, workspace, row.CalendarID)
		if err != nil {
			return err
		}
		var result sqlcgen.CalendarEvent
		if address == "" {
			var invited bool
			result, address, invited, err = s.localInvitationAnswerTx(ctx, q, p.UserID, origin, row, scope, status)
			if err != nil {
				return err
			}
			if !invited {
				return httpx.NewProblem(409, "not_invited", "Only invitations on a synced Calendar or received by email can be answered.")
			}
		} else {
			if scope.Scope == "occurrence" {
				sel, err := readSeriesSelection(ctx, row.Ical, scope.RecurrenceID)
				if err != nil {
					return OccurrenceError(err)
				}
				source := sel.master
				if sel.effective != nil {
					source = *sel.effective
				}
				current := componentParticipation(source.event.Component, address)
				if current == "" {
					return httpx.NewProblem(409, "not_invited", "This Calendar's account is not invited to the event.")
				}
				if current == status {
					result = row
				} else {
					payload, err := respondOccurrence(ctx, row.Ical, address, scope.RecurrenceID, status)
					if errors.Is(err, ErrNotInvited) {
						return httpx.NewProblem(409, "not_invited", "This Calendar's account is not invited to the event.")
					}
					if err != nil {
						return OccurrenceError(err)
					}
					result, err = s.ReplaceEventTx(ctx, q, origin, row, row.CalendarID, payload)
					if err != nil {
						return err
					}
				}
			} else {
				payload, err := Respond(row.Ical, address, status)
				if errors.Is(err, ErrNotInvited) {
					return httpx.NewProblem(409, "not_invited", "This Calendar's account is not invited to the event.")
				}
				if err != nil {
					return FieldsError(err)
				}
				result, err = s.ReplaceEventTx(ctx, q, origin, row, row.CalendarID, payload)
				if err != nil {
					return err
				}
			}
		}
		out.Row = result
		out.SyncState, out.SyncDetail, err = s.outbox.EventSyncStateTx(ctx, q, workspace, result.ID)
		if err != nil {
			return err
		}
		out.Participation = ParticipationForOccurrence(result.Ical, address, scope.RecurrenceID)
		if err := s.HydrateEventGuestsTx(ctx, q, result, scope.RecurrenceID, &out); err != nil {
			return err
		}
		out.CanCounter, out.CounterBlockedReason, err = eventCounterAvailabilityTx(ctx, q, result, scope.RecurrenceID)
		if err != nil {
			return err
		}
		out.LinkedEmail, err = resolveEventEmailLinkTx(ctx, q, workspace, result.ID)
		if err != nil {
			return err
		}
		if opts.Remember != nil {
			if err := opts.Remember(ctx, q, out); err != nil {
				return err
			}
		}
		return nil
	})
	return out, replayed, err
}

// CounterEvent proposes a new time for a local Calendar event saved from an
// email invitation (whole series or a single occurrence), recording the
// attendee's PARTSTAT (tentative or declined) at the original time and queuing
// an immediate METHOD:COUNTER email to the organizer.
func (s *Service) CounterEvent(ctx context.Context, p *authctx.Principal, origin Origin, eventID, ifMatch string, proposal CounterProposal) (EventDetail, error) {
	if err := origin.Validate(); err != nil {
		return EventDetail{}, err
	}
	if origin.Kind() == OriginKindMCP {
		return EventDetail{}, ErrMCPAttendeesForbidden
	}
	var out EventDetail
	err := s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		row, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: workspace, ID: eventID})
		if err != nil {
			return err
		}
		if !origin.AllowsReadOnlyCalendar() {
			if err := RequireWritableCalendarTx(ctx, q, workspace, row.CalendarID); err != nil {
				return err
			}
		}
		if err := CheckETag(ifMatch, CollectionETag(row.ID, row.Version)); err != nil {
			return err
		}
		status, _, err := normalizeCounterStatus(proposal.Status)
		if err != nil {
			return FieldsError(err)
		}
		proposal.Status = status
		if rid := strings.TrimSpace(proposal.RecurrenceID); rid != "" {
			if _, err := recurrenceKeyTime(rid); err != nil {
				return httpx.NewProblem(422, "invalid_recurrence_scope", "Supply a valid occurrence identity.")
			}
			proposal.RecurrenceID = utcInstant(rid)
		}
		address, err := AccountAddressTx(ctx, q, workspace, row.CalendarID)
		if err != nil {
			return err
		}
		if address != "" {
			return httpx.NewProblem(409, "cannot_counter", "Proposing a new time isn't available for events on synced calendars.")
		}
		invited, err := q.GetCalendarEventInvitation(ctx, sqlcgen.GetCalendarEventInvitationParams{
			WorkspaceID: workspace,
			EventID:     row.ID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return httpx.NewProblem(409, "not_invited", "Only invitations received by email can be countered.")
		}
		if err != nil {
			return err
		}
		if strings.TrimSpace(invited.AccountSmtpHost) == "" {
			return httpx.NewProblem(422, "smtp_not_configured", "Set up sending for "+invited.AccountEmail+" in Mail settings to propose a new time.")
		}
		var refs []string
		_ = json.Unmarshal([]byte(invited.ReferencesJson), &refs)
		result, err := s.counterLocalInvitationTx(ctx, q, origin, p.UserID, row, invited.MailAccountID, invited.AttendeeAddress, proposal, invited.MessageIDHeader, refs)
		if err != nil {
			return err
		}
		out.Row = result
		out.SyncState, out.SyncDetail, err = s.outbox.EventSyncStateTx(ctx, q, workspace, result.ID)
		if err != nil {
			return err
		}
		out.Participation = ParticipationForOccurrence(result.Ical, invited.AttendeeAddress, proposal.RecurrenceID)
		if err := s.HydrateEventGuestsTx(ctx, q, result, proposal.RecurrenceID, &out); err != nil {
			return err
		}
		out.CanCounter, out.CounterBlockedReason, err = eventCounterAvailabilityTx(ctx, q, result, proposal.RecurrenceID)
		if err != nil {
			return err
		}
		out.LinkedEmail, err = resolveEventEmailLinkTx(ctx, q, workspace, result.ID)
		return err
	})
	return out, err
}

// InsertEventTx is the single transactional insert path for every Calendar
// event write. Entity rows, FTS5 triggers, provider outbox records, organizer
// emails, and workspace_changes rows all commit in the caller's transaction.
func (s *Service) InsertEventTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspaceID, calendarID, eventID, davName string, payload Payload) (sqlcgen.CalendarEvent, error) {
	if err := origin.Validate(); err != nil {
		return sqlcgen.CalendarEvent{}, err
	}
	return s.insertEventTxWithSession(ctx, q, origin, s.newOrganizerSession(workspaceID, origin), workspaceID, calendarID, eventID, davName, payload)
}

func (s *Service) insertEventTxWithSession(ctx context.Context, q *sqlcgen.Queries, origin Origin, org *organizerSession, workspaceID, calendarID, eventID, davName string, payload Payload) (sqlcgen.CalendarEvent, error) {
	return s.insertEventTxInternal(ctx, q, origin, org, workspaceID, calendarID, eventID, davName, payload, true)
}

func (s *Service) insertEventTxInternal(ctx context.Context, q *sqlcgen.Queries, origin Origin, org *organizerSession, workspaceID, calendarID, eventID, davName string, payload Payload, notifyFollow bool) (sqlcgen.CalendarEvent, error) {
	if !origin.AllowsReadOnlyCalendar() {
		if err := RequireWritableCalendarTx(ctx, q, workspaceID, calendarID); err != nil {
			return sqlcgen.CalendarEvent{}, err
		}
	}
	if err := s.checkMCPAttendeesAllowedTx(ctx, q, origin, workspaceID, "", payload.Raw); err != nil {
		return sqlcgen.CalendarEvent{}, err
	}
	messages, payload, err := org.writeTx(ctx, q, calendarID, "", "", "", payload)
	if err != nil {
		return sqlcgen.CalendarEvent{}, err
	}
	row, err := q.CreateCalendarEvent(ctx, sqlcgen.CreateCalendarEventParams{
		ID:                  eventID,
		WorkspaceID:         workspaceID,
		CalendarID:          calendarID,
		DavName:             sql.NullString{String: davName, Valid: davName != ""},
		Uid:                 payload.UID,
		Ical:                payload.Raw,
		Summary:             payload.Summary,
		StartsAt:            payload.Start,
		UnresolvedStartZone: payload.StartZone,
		EndsAt:              payload.End,
		UnresolvedEndZone:   payload.EndZone,
		EditableStart:       payload.EditableStart,
		Recurring:           payload.Recurring,
	})
	if err != nil {
		return row, err
	}
	if origin.PushesToProvider() {
		if err := s.outbox.OnEventUpsertTx(ctx, q, row); err != nil {
			return row, err
		}
	}
	if err := messages.queueTx(ctx, q, row.ID, EventVersionKey(row), row.Summary); err != nil {
		return row, err
	}
	if err := s.RecordEventUpsertTx(ctx, q, row); err != nil {
		return row, err
	}
	if notifyFollow {
		if hook := s.getEventFollowHook(); hook != nil {
			if err := hook.OnCalendarEventUpsertTx(ctx, q, origin, row); err != nil {
				return row, err
			}
		}
	}
	return row, nil
}

// ReplaceEventTx is the single transactional update path for every Calendar
// event write. Moving an event between Calendars removes it from the provider
// it leaves and uploads it to the destination provider inside the same
// transaction when origin pushes to providers.
func (s *Service) ReplaceEventTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, current sqlcgen.CalendarEvent, calendarID string, payload Payload) (sqlcgen.CalendarEvent, error) {
	if err := origin.Validate(); err != nil {
		return sqlcgen.CalendarEvent{}, err
	}
	return s.replaceEventTxWithSession(ctx, q, origin, s.newOrganizerSession(current.WorkspaceID, origin), current, calendarID, payload)
}

func (s *Service) replaceEventTxWithSession(ctx context.Context, q *sqlcgen.Queries, origin Origin, org *organizerSession, current sqlcgen.CalendarEvent, calendarID string, payload Payload) (sqlcgen.CalendarEvent, error) {
	return s.replaceEventTxInternal(ctx, q, origin, org, current, calendarID, payload, true)
}

func (s *Service) replaceEventTxInternal(ctx context.Context, q *sqlcgen.Queries, origin Origin, org *organizerSession, current sqlcgen.CalendarEvent, calendarID string, payload Payload, notifyFollow bool) (sqlcgen.CalendarEvent, error) {
	if !origin.AllowsReadOnlyCalendar() {
		if err := RequireWritableCalendarTx(ctx, q, current.WorkspaceID, current.CalendarID); err != nil {
			return sqlcgen.CalendarEvent{}, err
		}
	}
	if err := s.checkMCPAttendeesAllowedTx(ctx, q, origin, current.WorkspaceID, current.ID, current.Ical, payload.Raw); err != nil {
		return sqlcgen.CalendarEvent{}, err
	}
	if calendarID != current.CalendarID {
		if origin.AllowsReadOnlyCalendar() {
			if _, err := id.Parse(id.PrefixCalendar, calendarID); err != nil {
				return sqlcgen.CalendarEvent{}, httpx.NewProblem(422, "invalid_calendar_event", "Supply a valid Calendar ID.")
			}
			if _, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: current.WorkspaceID, ID: calendarID}); err != nil {
				return sqlcgen.CalendarEvent{}, err
			}
		} else if err := RequireWritableCalendarTx(ctx, q, current.WorkspaceID, calendarID); err != nil {
			return sqlcgen.CalendarEvent{}, err
		}
		taken, err := q.HasDAVCalendarEventName(ctx, sqlcgen.HasDAVCalendarEventNameParams{
			WorkspaceID: current.WorkspaceID,
			CalendarID:  calendarID,
			Name:        DAVEventName(current.ID, current.DavName),
		})
		if err != nil {
			return sqlcgen.CalendarEvent{}, err
		}
		if taken {
			return sqlcgen.CalendarEvent{}, httpx.NewProblem(409, "duplicate_event_name", "The destination Calendar already contains an event at this DAV URL.")
		}
		if origin.PushesToProvider() {
			if err := s.outbox.OnEventDeleteTx(ctx, q, current); err != nil {
				return sqlcgen.CalendarEvent{}, err
			}
		}
	}
	messages, payload, err := org.writeTx(ctx, q, calendarID, current.CalendarID, current.ID, current.Ical, payload)
	if err != nil {
		return sqlcgen.CalendarEvent{}, err
	}
	row, err := q.EditCalendarEvent(ctx, sqlcgen.EditCalendarEventParams{
		WorkspaceID:         current.WorkspaceID,
		ID:                  current.ID,
		CalendarID:          calendarID,
		Ical:                payload.Raw,
		Summary:             payload.Summary,
		StartsAt:            payload.Start,
		UnresolvedStartZone: payload.StartZone,
		EndsAt:              payload.End,
		UnresolvedEndZone:   payload.EndZone,
		EditableStart:       payload.EditableStart,
		Recurring:           payload.Recurring,
	})
	if err != nil {
		return row, err
	}
	if origin.PushesToProvider() {
		if err := s.outbox.OnEventUpsertTx(ctx, q, row); err != nil {
			return row, err
		}
	}
	if err := messages.queueTx(ctx, q, row.ID, EventVersionKey(row), row.Summary); err != nil {
		return row, err
	}
	if err := s.RecordEventUpsertTx(ctx, q, row); err != nil {
		return row, err
	}
	if notifyFollow {
		if hook := s.getEventFollowHook(); hook != nil {
			if err := hook.OnCalendarEventUpsertTx(ctx, q, origin, row); err != nil {
				return row, err
			}
		}
	}
	return row, nil
}

// DeleteEventTx is the single transactional delete path for every Calendar
// event deletion.
func (s *Service) DeleteEventTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, row sqlcgen.CalendarEvent) error {
	if err := origin.Validate(); err != nil {
		return err
	}
	return s.deleteEventTxWithSession(ctx, q, origin, s.newOrganizerSession(row.WorkspaceID, origin), row, EventFollowActionKeep)
}

func (s *Service) deleteEventTxWithSession(ctx context.Context, q *sqlcgen.Queries, origin Origin, org *organizerSession, row sqlcgen.CalendarEvent, followAction EventFollowAction) error {
	if !origin.AllowsReadOnlyCalendar() {
		if err := RequireWritableCalendarTx(ctx, q, row.WorkspaceID, row.CalendarID); err != nil {
			return err
		}
	}
	if err := s.checkMCPAttendeesAllowedTx(ctx, q, origin, row.WorkspaceID, row.ID, row.Ical); err != nil {
		return err
	}
	if err := org.deleteTx(ctx, q, row); err != nil {
		return err
	}
	if origin.PushesToProvider() {
		if err := s.outbox.OnEventDeleteTx(ctx, q, row); err != nil {
			return err
		}
	}
	if origin.TrashesOnDelete() {
		if err := s.snapshotEventTrashTx(ctx, q, row); err != nil {
			return err
		}
	}
	if err := q.DeleteCalendarEvent(ctx, sqlcgen.DeleteCalendarEventParams{WorkspaceID: row.WorkspaceID, ID: row.ID}); err != nil {
		return err
	}
	if err := s.RecordChangeTx(ctx, q, row.WorkspaceID, "event", row.ID, row.CalendarID, "", wsync.OpDelete); err != nil {
		return err
	}
	if hook := s.getEventFollowHook(); hook != nil {
		if err := hook.OnCalendarEventDeleteTx(ctx, q, origin, row, followAction); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) changeEventTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, row sqlcgen.CalendarEvent, scope EventScope, fields *Fields, destination *string, followAction EventFollowAction) (sqlcgen.CalendarEvent, string, error) {
	if scope.Scope == "" && row.Recurring {
		return row, "", FieldsError(ErrRecurring)
	}
	scoped := scope.Scope == "occurrence" || scope.Scope == "following"
	if scoped != (scope.RecurrenceID != "") {
		return row, "", httpx.NewProblem(422, "invalid_recurrence_scope", "Supply an occurrence identity for this or following occurrences only.")
	}
	calendarID := row.CalendarID
	if destination != nil {
		calendarID = *destination
	}
	org := s.newOrganizerSession(row.WorkspaceID, origin)
	wholeTrashID := func() string {
		if origin.TrashesOnDelete() {
			return row.ID
		}
		return ""
	}
	switch scope.Scope {
	case "occurrence":
		if calendarID != row.CalendarID {
			return row, "", httpx.NewProblem(422, "invalid_recurrence_scope", "Choose following occurrences or the whole series to move it to another Calendar.")
		}
		var snap *partialTrashSnapshot
		if fields == nil && origin.TrashesOnDelete() {
			// Best-effort snapshot before mutating: ChangeOccurrence below is
			// the authoritative check so an unexpected snapshot failure never
			// blocks a valid occurrence delete.
			if built, snapErr := prepareOccurrenceTrashSnapshot(ctx, row.Ical, scope.RecurrenceID); snapErr == nil {
				snap = built
			}
		}
		payload, err := ChangeOccurrence(ctx, row.Ical, scope.RecurrenceID, fields)
		if err != nil {
			if fields == nil && errors.Is(err, ErrDeleteStandaloneEvent) {
				return row, wholeTrashID(), s.deleteEventTxWithSession(ctx, q, origin, org, row, followAction)
			}
			return row, "", OccurrenceError(err)
		}
		updated, err := s.replaceEventTxWithSession(ctx, q, origin, org, row, calendarID, payload)
		if err != nil {
			return updated, "", err
		}
		if fields == nil && origin.TrashesOnDelete() && snap != nil {
			trashID, err := s.insertPartialTrashTx(ctx, q, row, *snap)
			if err != nil {
				return updated, "", err
			}
			return updated, trashID, nil
		}
		return updated, "", nil
	case "following":
		past, future, err := SplitSeries(ctx, row.Ical, scope.RecurrenceID, fields)
		if err != nil {
			return row, "", OccurrenceError(err)
		}
		if fields == nil {
			if past == nil {
				return row, wholeTrashID(), s.deleteEventTxWithSession(ctx, q, origin, org, row, EventFollowActionKeep)
			}
			var snap *partialTrashSnapshot
			if origin.TrashesOnDelete() && future != nil {
				if built, snapErr := prepareFollowingTrashSnapshot(ctx, row.Ical, past.Raw, *future, scope.RecurrenceID); snapErr == nil {
					snap = built
				} else {
					// Preserve the valid future tail in Trash even if re-attach
					// metadata could not be built (restorable via tail fallback).
					snap = &partialTrashSnapshot{
						Kind:         TrashKindFollowing,
						RecurrenceID: scope.RecurrenceID,
						Payload:      *future,
						Meta: partialTrashMeta{
							ParentUID:   future.UID,
							CanReattach: false,
						},
					}
				}
			}
			updated, err := s.replaceEventTxWithSession(ctx, q, origin, org, row, calendarID, *past)
			if err != nil {
				return updated, "", err
			}
			if origin.TrashesOnDelete() && snap != nil {
				trashID, err := s.insertPartialTrashTx(ctx, q, row, *snap)
				if err != nil {
					return updated, "", err
				}
				return updated, trashID, nil
			}
			return updated, "", nil
		}
		if past == nil {
			if future == nil {
				return row, wholeTrashID(), s.deleteEventTxWithSession(ctx, q, origin, org, row, EventFollowActionKeep)
			}
			updated, err := s.replaceEventTxWithSession(ctx, q, origin, org, row, calendarID, *future)
			return updated, "", err
		}
		if future == nil {
			updated, err := s.replaceEventTxWithSession(ctx, q, origin, org, row, calendarID, *past)
			return updated, "", err
		}
		if !origin.AllowsReadOnlyCalendar() {
			if err := RequireWritableCalendarTx(ctx, q, row.WorkspaceID, calendarID); err != nil {
				return row, "", err
			}
		}
		if err := s.checkMCPAttendeesAllowedTx(ctx, q, origin, row.WorkspaceID, row.ID, row.Ical, past.Raw, future.Raw); err != nil {
			return row, "", err
		}
		newID, err := id.New(id.PrefixEvent)
		if err != nil {
			return row, "", err
		}
		next, err := Duplicate(future.Raw, newID)
		if err != nil {
			return row, "", FieldsError(err)
		}
		pastRow, err := s.replaceEventTxInternal(ctx, q, origin, org, row, row.CalendarID, *past, false)
		if err != nil {
			return row, "", err
		}
		futureRow, err := s.insertEventTxInternal(ctx, q, origin, org, row.WorkspaceID, calendarID, newID, "", next, false)
		if err != nil {
			return row, "", err
		}
		if hook := s.getEventFollowHook(); hook != nil {
			if err := hook.OnCalendarEventSplitTx(ctx, q, origin, pastRow, futureRow); err != nil {
				return futureRow, "", err
			}
		}
		return futureRow, "", nil
	default:
		if fields == nil {
			return row, wholeTrashID(), s.deleteEventTxWithSession(ctx, q, origin, org, row, followAction)
		}
		payload, err := Patch(row.Ical, *fields, scope.Scope == "series")
		if err != nil {
			return row, "", FieldsError(err)
		}
		updated, err := s.replaceEventTxWithSession(ctx, q, origin, org, row, calendarID, payload)
		return updated, "", err
	}
}

// AccountAddressTx returns the address of the provider account behind a synced
// Calendar, or "" for a local Calendar.
func AccountAddressTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, calendarID string) (string, error) {
	address, err := q.GetCalendarAccountAddress(ctx, sqlcgen.GetCalendarAccountAddressParams{
		WorkspaceID: workspaceID,
		CalendarID:  sql.NullString{String: calendarID, Valid: true},
	})
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return address, err
}

// EventParticipationTx returns the synced account's (or local email
// invitation's) participation status for row, or "" when not invited.
func EventParticipationTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.CalendarEvent) (string, error) {
	return EventParticipationForOccurrenceTx(ctx, q, row, "")
}

// EventParticipationForOccurrenceTx returns the synced account's (or local
// email invitation's) participation status for row at recurrenceID, or "" when
// not invited.
func EventParticipationForOccurrenceTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.CalendarEvent, recurrenceID string) (string, error) {
	address, err := AccountAddressTx(ctx, q, row.WorkspaceID, row.CalendarID)
	if err != nil {
		return "", err
	}
	if address == "" {
		// A local copy saved from an email invitation answers as the address it
		// was invited as.
		invited, err := q.GetCalendarEventInvitation(ctx, sqlcgen.GetCalendarEventInvitationParams{
			WorkspaceID: row.WorkspaceID,
			EventID:     row.ID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return "", nil
		}
		if err != nil {
			return "", err
		}
		address = invited.AttendeeAddress
	}
	return ParticipationForOccurrence(row.Ical, address, recurrenceID), nil
}

// AnswerLocalInvitationTx records an attendee answer on a local event copy
// (whole series or single occurrence) and queues the iMIP REPLY to the
// organizer through InvitationMailer in the same transaction.
func (s *Service) AnswerLocalInvitationTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, userID string, row sqlcgen.CalendarEvent, accountID, address, status string, scope EventScope, inReplyTo string, references []string) (sqlcgen.CalendarEvent, error) {
	if err := origin.Validate(); err != nil {
		return row, err
	}
	if origin.Kind() == OriginKindMCP {
		return row, ErrMCPAttendeesForbidden
	}
	scope, err := validateResponseScope(scope)
	if err != nil {
		return row, err
	}
	var payload Payload
	if scope.Scope == "occurrence" {
		payload, err = respondOccurrence(ctx, row.Ical, address, scope.RecurrenceID, status)
	} else {
		payload, err = Respond(row.Ical, address, status)
	}
	if errors.Is(err, ErrNotInvited) {
		return row, httpx.NewProblem(409, "not_invited", "This address is not invited to the event.")
	}
	if err != nil {
		if scope.Scope == "occurrence" {
			return row, OccurrenceError(err)
		}
		return row, FieldsError(err)
	}
	result, err := s.ReplaceEventTx(ctx, q, origin, row, row.CalendarID, payload)
	if err != nil {
		return row, err
	}
	saved, err := SavedInvitation(result.Ical)
	if err != nil {
		return row, httpx.NewProblem(409, "not_invited", "This event has no organizer to answer.")
	}
	var attendee Party
	var ok bool
	if scope.Scope == "occurrence" {
		attendee, ok = saved.AttendeeForOccurrence(address, scope.RecurrenceID)
	} else {
		attendee, ok = saved.Attendee(address)
	}
	if !ok {
		attendee = Party{Address: address}
	}
	var reply []byte
	summary := result.Summary
	if scope.Scope == "occurrence" {
		reply, err = BuildOccurrenceReply(saved, scope.RecurrenceID, attendee, status, s.clock.Now())
		if occSummary := saved.OccurrenceSummary(scope.RecurrenceID); occSummary != "" {
			summary = occSummary
		}
	} else {
		reply, err = BuildReply(saved, attendee, status, s.clock.Now())
	}
	if err != nil {
		return row, FieldsError(err)
	}
	refs := references
	if inReplyTo != "" && (len(refs) == 0 || refs[len(refs)-1] != inReplyTo) {
		refs = append(append([]string{}, refs...), inReplyTo)
	}
	err = s.mailer.QueueInvitationReplyTx(ctx, q, InvitationReplyMessage{
		WorkspaceID:    row.WorkspaceID,
		UserID:         userID,
		AccountID:      accountID,
		To:             saved.Organizer,
		Status:         status,
		Summary:        summary,
		Calendar:       reply,
		InReplyTo:      inReplyTo,
		References:     refs,
		IdempotencyKey: OutboxKeyPrefix + result.ID + ":" + CollectionETag(result.ID, result.Version),
	})
	if errors.Is(err, ErrMailUnavailable) {
		return row, httpx.NewProblem(503, "service_unavailable", "Mail is unavailable.")
	}
	return result, err
}

func (s *Service) localInvitationAnswerTx(ctx context.Context, q *sqlcgen.Queries, userID string, origin Origin, row sqlcgen.CalendarEvent, scope EventScope, status string) (sqlcgen.CalendarEvent, string, bool, error) {
	invited, err := q.GetCalendarEventInvitation(ctx, sqlcgen.GetCalendarEventInvitationParams{
		WorkspaceID: row.WorkspaceID,
		EventID:     row.ID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return row, "", false, nil
	}
	if err != nil {
		return row, "", false, err
	}
	if scope.Scope == "occurrence" {
		sel, err := readSeriesSelection(ctx, row.Ical, scope.RecurrenceID)
		if err != nil {
			return row, "", true, OccurrenceError(err)
		}
		source := sel.master
		if sel.effective != nil {
			source = *sel.effective
		}
		if componentParticipation(source.event.Component, invited.AttendeeAddress) == status {
			return row, invited.AttendeeAddress, true, nil
		}
	} else if allVEventsHaveParticipation(row.Ical, invited.AttendeeAddress, status) {
		return row, invited.AttendeeAddress, true, nil
	}
	if strings.TrimSpace(invited.AccountSmtpHost) == "" {
		return row, "", true, httpx.NewProblem(422, "smtp_not_configured", "Set up sending for "+invited.AccountEmail+" in Mail settings to answer invitations.")
	}
	var refs []string
	_ = json.Unmarshal([]byte(invited.ReferencesJson), &refs)
	result, err := s.AnswerLocalInvitationTx(ctx, q, origin, userID, row, invited.MailAccountID, invited.AttendeeAddress, status, scope, invited.MessageIDHeader, refs)
	return result, invited.AttendeeAddress, true, err
}

func eventCounterAvailabilityTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.CalendarEvent, recurrenceID string) (bool, string, error) {
	address, err := AccountAddressTx(ctx, q, row.WorkspaceID, row.CalendarID)
	if err != nil {
		return false, "", err
	}
	if address != "" {
		if ParticipationForOccurrence(row.Ical, address, recurrenceID) == "" {
			return false, "", nil
		}
		return false, "Proposing a new time isn't available for events on synced calendars.", nil
	}
	invited, err := q.GetCalendarEventInvitation(ctx, sqlcgen.GetCalendarEventInvitationParams{
		WorkspaceID: row.WorkspaceID,
		EventID:     row.ID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return false, "", nil
	}
	if err != nil {
		return false, "", err
	}
	if ParticipationForOccurrence(row.Ical, invited.AttendeeAddress, recurrenceID) == "" {
		return false, "", nil
	}
	cal, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{
		WorkspaceID: row.WorkspaceID,
		ID:          row.CalendarID,
	})
	if err != nil {
		return false, "", err
	}
	if cal.ReadOnly {
		return false, "This calendar is read-only.", nil
	}
	if _, err := SavedInvitation(row.Ical); err != nil {
		return false, "This event has no organizer to propose a new time to.", nil
	}
	if strings.TrimSpace(invited.AccountSmtpHost) == "" {
		return false, "Set up sending for " + invited.AccountEmail + " in Mail settings to propose a new time.", nil
	}
	return true, "", nil
}

func accountIdentityForAddressTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID, address string) (string, error) {
	identities, err := q.ListMailIdentitiesForAccount(ctx, sqlcgen.ListMailIdentitiesForAccountParams{
		WorkspaceID:   workspaceID,
		MailAccountID: accountID,
	})
	if err != nil {
		return "", err
	}
	var primaryID string
	for _, identity := range identities {
		if sameInvitationAddress(identity.Email, address) {
			return identity.ID, nil
		}
		if identity.IsPrimary && primaryID == "" {
			primaryID = identity.ID
		}
	}
	if primaryID != "" {
		return primaryID, nil
	}
	return "", ErrSenderNotFound
}

func (s *Service) counterLocalInvitationTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, userID string, row sqlcgen.CalendarEvent, accountID, address string, proposal CounterProposal, inReplyTo string, references []string) (sqlcgen.CalendarEvent, error) {
	if err := origin.Validate(); err != nil {
		return row, err
	}
	if origin.Kind() == OriginKindMCP {
		return row, ErrMCPAttendeesForbidden
	}
	status, _, err := normalizeCounterStatus(proposal.Status)
	if err != nil {
		return row, FieldsError(err)
	}
	proposal.Status = status
	var payload Payload
	if proposal.RecurrenceID != "" {
		payload, err = respondOccurrence(ctx, row.Ical, address, proposal.RecurrenceID, status)
	} else {
		payload, err = Respond(row.Ical, address, status)
	}
	if errors.Is(err, ErrNotInvited) {
		return row, httpx.NewProblem(409, "not_invited", "This address is not invited to the event.")
	}
	if err != nil {
		if proposal.RecurrenceID != "" {
			return row, OccurrenceError(err)
		}
		return row, FieldsError(err)
	}
	result, err := s.ReplaceEventTx(ctx, q, origin, row, row.CalendarID, payload)
	if err != nil {
		return row, err
	}
	saved, err := SavedInvitation(result.Ical)
	if err != nil {
		return row, httpx.NewProblem(409, "not_invited", "This event has no organizer to propose a new time to.")
	}
	var attendee Party
	var ok bool
	if proposal.RecurrenceID != "" {
		attendee, ok = saved.AttendeeForOccurrence(address, proposal.RecurrenceID)
	} else {
		attendee, ok = saved.Attendee(address)
	}
	if !ok {
		attendee = Party{Address: address}
	}
	counterICS, err := BuildCounter(saved, attendee, proposal, s.clock.Now())
	if err != nil {
		return row, FieldsError(err)
	}
	identityID, err := accountIdentityForAddressTx(ctx, q, row.WorkspaceID, accountID, address)
	if err != nil {
		return row, organizerSenderError(err)
	}
	sender, err := s.mailer.SenderTx(ctx, q, row.WorkspaceID, userID, identityID)
	if err != nil {
		return row, organizerSenderError(err)
	}
	summary := result.Summary
	if proposal.RecurrenceID != "" {
		if occSummary := saved.OccurrenceSummary(proposal.RecurrenceID); occSummary != "" {
			summary = occSummary
		}
	}
	title := subjectTitle(summary)
	senderName := sender.From.Name
	if senderName == "" {
		senderName = sender.From.Address
	}
	intro := senderName + " proposed a new time for " + title + "."
	if comment := strings.TrimSpace(proposal.Comment); comment != "" {
		intro += "\n\n" + comment
	}
	refs := references
	if inReplyTo != "" && (len(refs) == 0 || refs[len(refs)-1] != inReplyTo) {
		refs = append(append([]string{}, refs...), inReplyTo)
	}
	err = s.mailer.QueueOrganizerMessageTx(ctx, q, OrganizerMessage{
		WorkspaceID:    row.WorkspaceID,
		Sender:         sender,
		To:             []string{saved.Organizer.Address},
		Subject:        "New time proposed: " + title,
		Intro:          intro,
		Calendar:       counterICS,
		Method:         "COUNTER",
		InReplyTo:      inReplyTo,
		References:     refs,
		IdempotencyKey: counterOutboxIdempotencyKey(result.ID, saved.Sequence, proposal),
	})
	if err != nil {
		if errors.Is(err, ErrMailUnavailable) {
			return row, httpx.NewProblem(503, "service_unavailable", "Mail is unavailable.")
		}
		var invErr InvalidRecipientError
		if errors.As(err, &invErr) {
			return row, httpx.NewProblem(422, "invalid_calendar_event", "The organizer's address can't be emailed: "+invErr.Detail)
		}
		return row, err
	}
	return result, nil
}

func counterOutboxIdempotencyKey(eventID string, sequence int, proposal CounterProposal) string {
	h := sha256.New()
	for _, part := range []string{
		eventID,
		strconv.Itoa(sequence),
		strings.TrimSpace(proposal.RecurrenceID),
		strings.TrimSpace(proposal.Start),
		strings.TrimSpace(proposal.End),
		strconv.FormatBool(proposal.AllDay),
		strings.TrimSpace(proposal.Timezone),
		strings.TrimSpace(proposal.Status),
		strings.TrimSpace(proposal.Comment),
	} {
		h.Write([]byte(part))
		h.Write([]byte{0})
	}
	return OutboxKeyPrefix + "counter:" + eventID + ":" + hex.EncodeToString(h.Sum(nil)[:16])
}

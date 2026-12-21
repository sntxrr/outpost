package calendar_test

import (
	"context"
	"errors"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func TestOriginMCPPropertiesAndValidation(t *testing.T) {
	t.Parallel()

	mcp := calendar.OriginMCP("usr_123")
	if mcp.Kind() != calendar.OriginKindMCP {
		t.Fatalf("Kind() = %v, want OriginKindMCP", mcp.Kind())
	}
	if mcp.UserID() != "usr_123" {
		t.Fatalf("UserID() = %q, want %q", mcp.UserID(), "usr_123")
	}
	if err := mcp.Validate(); err != nil {
		t.Fatalf("Validate() = %v, want nil", err)
	}
	if !mcp.TrashesOnDelete() {
		t.Fatal("TrashesOnDelete() = false, want true")
	}
	if !mcp.PushesToProvider() {
		t.Fatal("PushesToProvider() = false, want true")
	}
	if mcp.Organizes() {
		t.Fatal("Organizes() = true, want false")
	}
	if mcp.AllowsReadOnlyCalendar() {
		t.Fatal("AllowsReadOnlyCalendar() = true, want false")
	}

	for _, bad := range []calendar.Origin{calendar.OriginMCP(""), calendar.OriginMCP("   ")} {
		if err := bad.Validate(); !errors.Is(err, calendar.ErrInvalidOrigin) {
			t.Fatalf("Validate(%+v) = %v, want ErrInvalidOrigin", bad, err)
		}
	}
}

func TestOriginMCPAttendeeRejectionLocalAndSynced(t *testing.T) {
	t.Parallel()

	for _, synced := range []bool{false, true} {
		mode := "local"
		if synced {
			mode = "synced"
		}
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			h := newTestHarness(t)
			ctx := t.Context()
			wsID := h.principal.WorkspaceID
			userOrigin := calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{})
			mcpOrigin := calendar.OriginMCP(h.principal.UserID)

			cal := h.createCalendar(t, "Primary "+mode, synced, false)
			otherCal := h.createCalendar(t, "Secondary "+mode, synced, false)

			// 1. Create with Attendees field or raw ATTENDEE iCalendar is rejected.
			h.outbox.reset()
			h.mailer.reset()
			err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				_, err := h.svc.CreateEventTx(ctx, q, mcpOrigin, wsID, cal.ID, "", calendar.Fields{
					Summary:   strPtr("Team Sync"),
					Start:     strPtr("2027-05-01T10:00:00"),
					End:       strPtr("2027-05-01T11:00:00"),
					Attendees: []string{"bob@example.com"},
				})
				return err
			})
			if !errors.Is(err, calendar.ErrMCPAttendeesForbidden) {
				t.Fatalf("CreateEventTx with Attendees field: got %v, want ErrMCPAttendeesForbidden", err)
			}

			rawWithAttendee := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\nUID:mcp-raw-att-1\r\nDTSTAMP:20270501T080000Z\r\nDTSTART:20270502T100000Z\r\nDTEND:20270502T110000Z\r\nSUMMARY:Raw Invite\r\nATTENDEE:mailto:bob@example.com\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
			err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				_, err := h.svc.CreateEventTx(ctx, q, mcpOrigin, wsID, cal.ID, rawWithAttendee, calendar.Fields{})
				return err
			})
			if !errors.Is(err, calendar.ErrMCPAttendeesForbidden) {
				t.Fatalf("CreateEventTx with raw ATTENDEE: got %v, want ErrMCPAttendeesForbidden", err)
			}
			if got := h.outbox.snapshot(); len(got) != 0 {
				t.Fatalf("expected 0 outbox calls after rejected creates, got %+v", got)
			}
			if got := h.mailer.organizerMessages(); len(got) != 0 {
				t.Fatalf("expected 0 organizer emails after rejected creates, got %+v", got)
			}

			// Seed events under OriginUser:
			// - attendeeEvent: standalone event with an attendee
			// - personalEvent: standalone personal event without attendees
			// - attendeeSeries: recurring series with an attendee on master
			// - overrideAttendeeSeries: recurring series whose master has NO attendees,
			//   but one RECURRENCE-ID override has an attendee
			// - personalSeries: recurring personal series without attendees
			var attendeeEvent, personalEvent, attendeeSeries, overrideAttendeeSeries, personalSeries sqlcgen.CalendarEvent
			if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				var err error
				attendeeEvent, err = h.svc.CreateEventTx(ctx, q, userOrigin, wsID, cal.ID, "", calendar.Fields{
					Summary:   strPtr("Client Review"),
					Start:     strPtr("2027-05-03T14:00:00"),
					End:       strPtr("2027-05-03T15:00:00"),
					Attendees: []string{"client@example.com"},
				})
				if err != nil {
					return err
				}
				personalEvent, err = h.svc.CreateEventTx(ctx, q, userOrigin, wsID, cal.ID, "", calendar.Fields{
					Summary: strPtr("Focus Block"),
					Start:   strPtr("2027-05-04T09:00:00"),
					End:     strPtr("2027-05-04T10:00:00"),
				})
				if err != nil {
					return err
				}
				attendeeSeries, err = h.svc.CreateEventTx(ctx, q, userOrigin, wsID, cal.ID, "", calendar.Fields{
					Summary:   strPtr("Weekly Team Sync"),
					Start:     strPtr("2027-05-05T10:00:00"),
					End:       strPtr("2027-05-05T10:30:00"),
					Attendees: []string{"teammate@example.com"},
					Recurrence: &calendar.RecurrenceRule{
						Frequency: "WEEKLY",
						Count:     4,
					},
				})
				if err != nil {
					return err
				}
				overrideAttendeeSeries, err = h.svc.CreateEventTx(ctx, q, userOrigin, wsID, cal.ID, "", calendar.Fields{
					Summary: strPtr("Personal Check-in"),
					Start:   strPtr("2027-05-06T10:00:00"),
					End:     strPtr("2027-05-06T10:30:00"),
					Recurrence: &calendar.RecurrenceRule{
						Frequency: "WEEKLY",
						Count:     4,
					},
				})
				if err != nil {
					return err
				}
				personalSeries, err = h.svc.CreateEventTx(ctx, q, userOrigin, wsID, cal.ID, "", calendar.Fields{
					Summary: strPtr("Solo Standup"),
					Start:   strPtr("2027-05-07T08:00:00"),
					End:     strPtr("2027-05-07T08:30:00"),
					Recurrence: &calendar.RecurrenceRule{
						Frequency: "WEEKLY",
						Count:     4,
					},
				})
				return err
			}); err != nil {
				t.Fatalf("seed events: %v", err)
			}

			// Add an attendee to only the second occurrence of overrideAttendeeSeries.
			overrideAttendeeSeries, err = h.svc.EditEvent(ctx, h.principal, userOrigin, overrideAttendeeSeries.ID,
				calendar.CollectionETag(overrideAttendeeSeries.ID, overrideAttendeeSeries.Version),
				calendar.EventScope{Scope: "occurrence", RecurrenceID: "2027-05-13T10:00:00"},
				calendar.Fields{Attendees: []string{"guest@example.com"}},
				nil,
			)
			if err != nil {
				t.Fatalf("add override attendee: %v", err)
			}

			h.outbox.reset()
			h.mailer.reset()

			// 2. Stored attendee-bearing standalone event: edit, clear attendees, move, delete, duplicate, RSVP, counter all rejected.
			attETag := calendar.CollectionETag(attendeeEvent.ID, attendeeEvent.Version)
			if _, err := h.svc.EditEvent(ctx, h.principal, mcpOrigin, attendeeEvent.ID, attETag, calendar.EventScope{}, calendar.Fields{
				Summary: strPtr("Renamed"),
			}, nil); !errors.Is(err, calendar.ErrMCPAttendeesForbidden) {
				t.Fatalf("edit stored attendee event: got %v, want ErrMCPAttendeesForbidden", err)
			}
			if _, err := h.svc.EditEvent(ctx, h.principal, mcpOrigin, attendeeEvent.ID, attETag, calendar.EventScope{}, calendar.Fields{
				Attendees: []string{},
			}, nil); !errors.Is(err, calendar.ErrMCPAttendeesForbidden) {
				t.Fatalf("clear attendees on stored event: got %v, want ErrMCPAttendeesForbidden", err)
			}
			if _, err := h.svc.EditEvent(ctx, h.principal, mcpOrigin, attendeeEvent.ID, attETag, calendar.EventScope{}, calendar.Fields{}, strPtr(otherCal.ID)); !errors.Is(err, calendar.ErrMCPAttendeesForbidden) {
				t.Fatalf("move stored attendee event: got %v, want ErrMCPAttendeesForbidden", err)
			}
			if err := h.svc.DeleteEvent(ctx, h.principal, mcpOrigin, attendeeEvent.ID, attETag, calendar.EventScope{}); !errors.Is(err, calendar.ErrMCPAttendeesForbidden) {
				t.Fatalf("delete stored attendee event: got %v, want ErrMCPAttendeesForbidden", err)
			}
			// Low-level ReplaceEventTx and DeleteEventTx also enforce the guard directly.
			cleanPayload, err := calendar.Create("", attendeeEvent.Uid, calendar.Fields{
				Summary: strPtr("Direct Replace Attempt"),
				Start:   strPtr("2027-05-03T14:00:00"),
				End:     strPtr("2027-05-03T15:00:00"),
			}, h.clk.Now())
			if err != nil {
				t.Fatalf("build clean payload: %v", err)
			}
			err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				_, err := h.svc.ReplaceEventTx(ctx, q, mcpOrigin, attendeeEvent, cal.ID, cleanPayload)
				return err
			})
			if !errors.Is(err, calendar.ErrMCPAttendeesForbidden) {
				t.Fatalf("ReplaceEventTx on stored attendee event: got %v, want ErrMCPAttendeesForbidden", err)
			}
			err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				return h.svc.DeleteEventTx(ctx, q, mcpOrigin, attendeeEvent)
			})
			if !errors.Is(err, calendar.ErrMCPAttendeesForbidden) {
				t.Fatalf("DeleteEventTx on stored attendee event: got %v, want ErrMCPAttendeesForbidden", err)
			}
			err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				_, err := h.svc.DuplicateEventTx(ctx, q, mcpOrigin, wsID, attendeeEvent.ID, attETag, cal.ID)
				return err
			})
			if !errors.Is(err, calendar.ErrMCPAttendeesForbidden) {
				t.Fatalf("duplicate stored attendee event: got %v, want ErrMCPAttendeesForbidden", err)
			}
			if _, err := h.svc.RespondToEvent(ctx, h.principal, mcpOrigin, attendeeEvent.ID, attETag, calendar.ParticipationAccepted, calendar.EventScope{}); !errors.Is(err, calendar.ErrMCPAttendeesForbidden) {
				t.Fatalf("RespondToEvent under MCP: got %v, want ErrMCPAttendeesForbidden", err)
			}
			if _, err := h.svc.CounterEvent(ctx, h.principal, mcpOrigin, attendeeEvent.ID, attETag, calendar.CounterProposal{
				Start:  "2027-05-03T16:00:00",
				End:    "2027-05-03T17:00:00",
				Status: calendar.ParticipationTentative,
			}); !errors.Is(err, calendar.ErrMCPAttendeesForbidden) {
				t.Fatalf("CounterEvent under MCP: got %v, want ErrMCPAttendeesForbidden", err)
			}

			// 3. Resulting event has attendees: adding attendees to a personal standalone event is rejected.
			persETag := calendar.CollectionETag(personalEvent.ID, personalEvent.Version)
			if _, err := h.svc.EditEvent(ctx, h.principal, mcpOrigin, personalEvent.ID, persETag, calendar.EventScope{}, calendar.Fields{
				Summary:   strPtr("Now With Guest"),
				Attendees: []string{"guest@example.com"},
			}, nil); !errors.Is(err, calendar.ErrMCPAttendeesForbidden) {
				t.Fatalf("add attendee to personal event: got %v, want ErrMCPAttendeesForbidden", err)
			}

			// 4. Recurring series with attendees on master: occurrence, following, series edits, moves, and deletes all rejected.
			serETag := calendar.CollectionETag(attendeeSeries.ID, attendeeSeries.Version)
			for _, tc := range []struct {
				name  string
				scope calendar.EventScope
				dest  *string
			}{
				{"occurrence", calendar.EventScope{Scope: "occurrence", RecurrenceID: "2027-05-12T10:00:00"}, nil},
				{"following", calendar.EventScope{Scope: "following", RecurrenceID: "2027-05-12T10:00:00"}, nil},
				{"following_move", calendar.EventScope{Scope: "following", RecurrenceID: "2027-05-12T10:00:00"}, strPtr(otherCal.ID)},
				{"series", calendar.EventScope{Scope: "series"}, nil},
				{"series_move", calendar.EventScope{Scope: "series"}, strPtr(otherCal.ID)},
			} {
				if _, err := h.svc.EditEvent(ctx, h.principal, mcpOrigin, attendeeSeries.ID, serETag, tc.scope, calendar.Fields{
					Summary: strPtr("Edited " + tc.name),
				}, tc.dest); !errors.Is(err, calendar.ErrMCPAttendeesForbidden) {
					t.Fatalf("edit attendee series (%s): got %v, want ErrMCPAttendeesForbidden", tc.name, err)
				}
				if tc.dest == nil {
					if err := h.svc.DeleteEvent(ctx, h.principal, mcpOrigin, attendeeSeries.ID, serETag, tc.scope); !errors.Is(err, calendar.ErrMCPAttendeesForbidden) {
						t.Fatalf("delete attendee series (%s): got %v, want ErrMCPAttendeesForbidden", tc.name, err)
					}
				}
			}

			// 5. Recurring series with attendee ONLY on an override VEVENT: rejected even when targeting another occurrence or the series.
			ovrETag := calendar.CollectionETag(overrideAttendeeSeries.ID, overrideAttendeeSeries.Version)
			if _, err := h.svc.EditEvent(ctx, h.principal, mcpOrigin, overrideAttendeeSeries.ID, ovrETag,
				calendar.EventScope{Scope: "occurrence", RecurrenceID: "2027-05-20T10:00:00"},
				calendar.Fields{Summary: strPtr("Touch Other Occurrence")}, nil); !errors.Is(err, calendar.ErrMCPAttendeesForbidden) {
				t.Fatalf("edit occurrence on series with override attendee: got %v, want ErrMCPAttendeesForbidden", err)
			}
			if err := h.svc.DeleteEvent(ctx, h.principal, mcpOrigin, overrideAttendeeSeries.ID, ovrETag,
				calendar.EventScope{Scope: "series"}); !errors.Is(err, calendar.ErrMCPAttendeesForbidden) {
				t.Fatalf("delete series with override attendee: got %v, want ErrMCPAttendeesForbidden", err)
			}

			// 6. Personal recurring series: adding attendees via occurrence, following, or series is rejected cleanly (including atomic rollback on split).
			pSerETag := calendar.CollectionETag(personalSeries.ID, personalSeries.Version)
			for _, scope := range []calendar.EventScope{
				{Scope: "occurrence", RecurrenceID: "2027-05-14T08:00:00"},
				{Scope: "following", RecurrenceID: "2027-05-14T08:00:00"},
				{Scope: "series"},
			} {
				if _, err := h.svc.EditEvent(ctx, h.principal, mcpOrigin, personalSeries.ID, pSerETag, scope, calendar.Fields{
					Attendees: []string{"sneaky@example.com"},
				}, nil); !errors.Is(err, calendar.ErrMCPAttendeesForbidden) {
					t.Fatalf("add attendee to personal series (%s): got %v, want ErrMCPAttendeesForbidden", scope.Scope, err)
				}
			}

			// Verify state is completely untouched, Trash is empty, and no outbox/mailer side effects fired.
			gotAtt, err := h.svc.GetEvent(ctx, wsID, attendeeEvent.ID, "")
			if err != nil || gotAtt.Row.Version != attendeeEvent.Version || gotAtt.Row.CalendarID != cal.ID {
				t.Fatalf("stored attendee event mutated: row=%+v err=%v", gotAtt.Row, err)
			}
			gotPers, err := h.svc.GetEvent(ctx, wsID, personalEvent.ID, "")
			if err != nil || gotPers.Row.Version != personalEvent.Version || gotPers.Row.Summary != "Focus Block" {
				t.Fatalf("personal event mutated after rejected attendee add: row=%+v err=%v", gotPers.Row, err)
			}
			gotPSer, err := h.svc.GetEvent(ctx, wsID, personalSeries.ID, "")
			if err != nil || gotPSer.Row.Version != personalSeries.Version {
				t.Fatalf("personal series mutated after rejected attendee split: row=%+v err=%v", gotPSer.Row, err)
			}
			listed, err := h.svc.ListEvents(ctx, wsID, "", 50)
			if err != nil {
				t.Fatalf("ListEvents: %v", err)
			}
			if len(listed.Items) != 5 {
				t.Fatalf("expected exactly 5 live events (no leaked split event), got %d", len(listed.Items))
			}
			trash, err := h.svc.ListTrash(ctx, wsID, "", 50)
			if err != nil || len(trash.Items) != 0 {
				t.Fatalf("expected empty Trash, got %+v err=%v", trash.Items, err)
			}
			if got := h.outbox.snapshot(); len(got) != 0 {
				t.Fatalf("expected 0 outbox calls after rejected mutations, got %+v", got)
			}
			if got := h.mailer.organizerMessages(); len(got) != 0 {
				t.Fatalf("expected 0 organizer emails after rejected mutations, got %+v", got)
			}
		})
	}
}

func TestOriginMCPPersonalEventsWriteTrashAndRestore(t *testing.T) {
	t.Parallel()

	for _, synced := range []bool{false, true} {
		mode := "local"
		if synced {
			mode = "synced"
		}
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			h := newTestHarness(t)
			ctx := t.Context()
			wsID := h.principal.WorkspaceID
			mcpOrigin := calendar.OriginMCP(h.principal.UserID)

			cal := h.createCalendar(t, "Personal "+mode, synced, false)
			otherCal := h.createCalendar(t, "Errands "+mode, synced, false)
			roCal := h.createCalendar(t, "ReadOnly "+mode, synced, true)

			// Read-only Calendar is still rejected under OriginMCP.
			err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				_, err := h.svc.CreateEventTx(ctx, q, mcpOrigin, wsID, roCal.ID, "", calendar.Fields{
					Summary: strPtr("Blocked"),
					Start:   strPtr("2027-06-01T09:00:00"),
					End:     strPtr("2027-06-01T10:00:00"),
				})
				return err
			})
			if err == nil {
				t.Fatal("expected error creating event on read-only calendar under OriginMCP")
			}

			// Create personal standalone and recurring events under OriginMCP.
			h.outbox.reset()
			h.mailer.reset()
			var ev, series sqlcgen.CalendarEvent
			if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				var err error
				ev, err = h.svc.CreateEventTx(ctx, q, mcpOrigin, wsID, cal.ID, "", calendar.Fields{
					Summary:  strPtr("Gym Session"),
					Start:    strPtr("2027-06-02T07:00:00"),
					End:      strPtr("2027-06-02T08:00:00"),
					Location: strPtr("Community Center"),
				})
				if err != nil {
					return err
				}
				series, err = h.svc.CreateEventTx(ctx, q, mcpOrigin, wsID, cal.ID, "", calendar.Fields{
					Summary: strPtr("Morning Walk"),
					Start:   strPtr("2027-06-03T07:30:00"),
					End:     strPtr("2027-06-03T08:00:00"),
					Recurrence: &calendar.RecurrenceRule{
						Frequency: "WEEKLY",
						Count:     3,
					},
				})
				return err
			}); err != nil {
				t.Fatalf("create personal events under OriginMCP: %v", err)
			}
			if got := h.outbox.snapshot(); len(got) != 2 || got[0].op != "upsert" || got[1].op != "upsert" {
				t.Fatalf("expected 2 outbox upserts on OriginMCP create, got %+v", got)
			}

			// Edit and move standalone personal event under OriginMCP.
			h.outbox.reset()
			ev, err = h.svc.EditEvent(ctx, h.principal, mcpOrigin, ev.ID, calendar.CollectionETag(ev.ID, ev.Version), calendar.EventScope{}, calendar.Fields{
				Summary: strPtr("Gym + Swim"),
			}, strPtr(otherCal.ID))
			if err != nil {
				t.Fatalf("edit+move personal event under OriginMCP: %v", err)
			}
			if ev.Summary != "Gym + Swim" || ev.CalendarID != otherCal.ID {
				t.Fatalf("unexpected edited/moved event: %+v", ev)
			}
			if got := h.outbox.snapshot(); len(got) != 2 || got[0].op != "delete" || got[0].calendarID != cal.ID || got[1].op != "upsert" || got[1].calendarID != otherCal.ID {
				t.Fatalf("expected outbox delete+upsert on OriginMCP move, got %+v", got)
			}

			// Edit one occurrence of personal recurring series under OriginMCP.
			series, err = h.svc.EditEvent(ctx, h.principal, mcpOrigin, series.ID, calendar.CollectionETag(series.ID, series.Version),
				calendar.EventScope{Scope: "occurrence", RecurrenceID: "2027-06-10T07:30:00"},
				calendar.Fields{Summary: strPtr("Longer Walk")}, nil)
			if err != nil {
				t.Fatalf("edit personal occurrence under OriginMCP: %v", err)
			}

			// Soft-delete standalone personal event under OriginMCP -> moves to restorable Calendar Trash.
			h.outbox.reset()
			if err := h.svc.DeleteEvent(ctx, h.principal, mcpOrigin, ev.ID, calendar.CollectionETag(ev.ID, ev.Version), calendar.EventScope{}); err != nil {
				t.Fatalf("delete personal event under OriginMCP: %v", err)
			}
			if got := h.outbox.snapshot(); len(got) != 1 || got[0].op != "delete" || got[0].eventID != ev.ID {
				t.Fatalf("expected 1 outbox delete on OriginMCP trash, got %+v", got)
			}
			if _, err := h.svc.GetEvent(ctx, wsID, ev.ID, ""); err == nil {
				t.Fatal("expected trashed event absent from live GetEvent")
			}
			trash, err := h.svc.ListTrash(ctx, wsID, "", 50)
			if err != nil {
				t.Fatalf("ListTrash: %v", err)
			}
			if len(trash.Items) != 1 || trash.Items[0].ID != ev.ID || trash.Items[0].Summary != "Gym + Swim" {
				t.Fatalf("expected %s in Calendar Trash, got %+v", ev.ID, trash.Items)
			}

			// Restore brings it back cleanly and empties Calendar Trash.
			restored, err := h.svc.RestoreTrashEvent(ctx, h.principal, ev.ID)
			if err != nil {
				t.Fatalf("RestoreTrashEvent: %v", err)
			}
			if restored.Row.Summary != "Gym + Swim" || restored.Row.CalendarID != otherCal.ID {
				t.Fatalf("unexpected restored event: %+v", restored.Row)
			}
			trashAfter, err := h.svc.ListTrash(ctx, wsID, "", 50)
			if err != nil || len(trashAfter.Items) != 0 {
				t.Fatalf("expected empty Trash after restore, got %+v err=%v", trashAfter.Items, err)
			}

			// Soft-delete personal recurring series under OriginMCP -> moves to restorable Calendar Trash, then restore.
			h.outbox.reset()
			if err := h.svc.DeleteEvent(ctx, h.principal, mcpOrigin, series.ID, calendar.CollectionETag(series.ID, series.Version), calendar.EventScope{
				Scope: "series",
			}); err != nil {
				t.Fatalf("delete personal series under OriginMCP: %v", err)
			}
			if got := h.outbox.snapshot(); len(got) != 1 || got[0].op != "delete" || got[0].eventID != series.ID {
				t.Fatalf("expected 1 outbox delete on OriginMCP series trash, got %+v", got)
			}
			seriesTrash, err := h.svc.ListTrash(ctx, wsID, "", 50)
			if err != nil || len(seriesTrash.Items) != 1 || seriesTrash.Items[0].ID != series.ID || !seriesTrash.Items[0].Recurring {
				t.Fatalf("expected recurring series %s in Calendar Trash, got %+v err=%v", series.ID, seriesTrash.Items, err)
			}
			restoredSeries, err := h.svc.RestoreTrashEvent(ctx, h.principal, series.ID)
			if err != nil {
				t.Fatalf("RestoreTrashEvent (series): %v", err)
			}
			if !restoredSeries.Row.Recurring || restoredSeries.Row.Summary != "Morning Walk" {
				t.Fatalf("unexpected restored series: %+v", restoredSeries.Row)
			}
			if got := h.mailer.organizerMessages(); len(got) != 0 {
				t.Fatalf("expected 0 organizer emails across MCP personal lifecycle, got %+v", got)
			}
		})
	}
}

func TestOriginMCPAllowsSoloSelfAttendeeEventsAndBlocksExternalInvitations(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID
	userOrigin := calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{})
	mcpOrigin := calendar.OriginMCP(h.principal.UserID)

	syncedCal := h.createSyncedCalendarWithAccount(t, "Google Synced", "google", "alice.sync@gmail.com")
	otherSyncedCal := h.createSyncedCalendarWithAccount(t, "CalDAV Synced", "caldav", "alice.dav@fastmail.test")
	localCal := h.createCalendar(t, "Local", false, false)

	// 1. Solo Google/CalDAV-synced event listing only the synced account email as attendee (mixed case).
	rawSoloSynced := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\n" +
		"UID:mcp-solo-synced@example.test\r\nDTSTAMP:20270501T080000Z\r\n" +
		"DTSTART:20270610T090000Z\r\nDTEND:20270610T100000Z\r\nSUMMARY:Solo Google Event\r\n" +
		"ORGANIZER:mailto:alice.sync@gmail.com\r\n" +
		"ATTENDEE;PARTSTAT=ACCEPTED:mailto:Alice.Sync@Gmail.COM\r\n" +
		"END:VEVENT\r\nEND:VCALENDAR\r\n"

	// 2. Solo local event listing only the Workspace Sending Identity (mixed case) without ORGANIZER.
	rawSoloLocal := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\n" +
		"UID:mcp-solo-local@example.test\r\nDTSTAMP:20270501T080000Z\r\n" +
		"DTSTART:20270611T090000Z\r\nDTEND:20270611T100000Z\r\nSUMMARY:Solo Local Self\r\n" +
		"ATTENDEE;PARTSTAT=ACCEPTED:mailto:ALICE@EXAMPLE.COM\r\n" +
		"END:VEVENT\r\nEND:VCALENDAR\r\n"

	// 3. Received 1-on-1 invitation from external organizer (eve@external.org) with only self in ATTENDEE.
	rawReceived1on1 := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\n" +
		"UID:mcp-received-1on1@example.test\r\nDTSTAMP:20270501T080000Z\r\n" +
		"DTSTART:20270612T090000Z\r\nDTEND:20270612T100000Z\r\nSUMMARY:1-on-1 From Eve\r\n" +
		"ORGANIZER:mailto:eve@external.org\r\n" +
		"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alice.sync@gmail.com\r\n" +
		"END:VEVENT\r\nEND:VCALENDAR\r\n"

	var soloSynced, soloLocal, received1on1 sqlcgen.CalendarEvent
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		soloSynced, err = h.svc.CreateEventTx(ctx, q, userOrigin, wsID, syncedCal.ID, rawSoloSynced, calendar.Fields{})
		if err != nil {
			return err
		}
		soloLocal, err = h.svc.CreateEventTx(ctx, q, userOrigin, wsID, localCal.ID, rawSoloLocal, calendar.Fields{})
		if err != nil {
			return err
		}
		received1on1, err = h.svc.CreateEventTx(ctx, q, userOrigin, wsID, syncedCal.ID, rawReceived1on1, calendar.Fields{})
		return err
	}); err != nil {
		t.Fatalf("seed events: %v", err)
	}

	// MCP edit + move on solo synced event succeeds and preserves the stored self ATTENDEE/PARTSTAT line.
	editedSynced, err := h.svc.EditEvent(ctx, h.principal, mcpOrigin, soloSynced.ID,
		calendar.CollectionETag(soloSynced.ID, soloSynced.Version), calendar.EventScope{},
		calendar.Fields{Summary: strPtr("Solo Google Renamed")}, strPtr(otherSyncedCal.ID))
	if err != nil {
		t.Fatalf("OriginMCP EditEvent on solo synced event: %v", err)
	}
	if editedSynced.Summary != "Solo Google Renamed" || editedSynced.CalendarID != otherSyncedCal.ID {
		t.Fatalf("unexpected editedSynced: %+v", editedSynced)
	}
	gotSynced, err := h.svc.GetEvent(ctx, wsID, editedSynced.ID, "")
	if err != nil {
		t.Fatalf("GetEvent after MCP edit: %v", err)
	}
	if gotSynced.HasGuests || len(gotSynced.AttendeeStatuses) != 1 || !gotSynced.AttendeeStatuses[0].IsSelf || gotSynced.AttendeeStatuses[0].Status != calendar.ParticipationAccepted {
		t.Fatalf("self attendee/PARTSTAT not preserved after MCP edit: hasGuests=%v statuses=%+v", gotSynced.HasGuests, gotSynced.AttendeeStatuses)
	}

	// MCP cannot add an external guest to the solo synced event.
	if _, err := h.svc.EditEvent(ctx, h.principal, mcpOrigin, editedSynced.ID,
		calendar.CollectionETag(editedSynced.ID, editedSynced.Version), calendar.EventScope{},
		calendar.Fields{Attendees: []string{"Alice.Sync@Gmail.COM", "bob@example.org"}}, nil); !errors.Is(err, calendar.ErrMCPAttendeesForbidden) {
		t.Fatalf("OriginMCP add external guest to solo synced event: got %v, want ErrMCPAttendeesForbidden", err)
	}

	// MCP duplicate and delete on solo synced event succeed.
	err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := h.svc.DuplicateEventTx(ctx, q, mcpOrigin, wsID, editedSynced.ID, calendar.CollectionETag(editedSynced.ID, editedSynced.Version), otherSyncedCal.ID)
		return err
	})
	if err != nil {
		t.Fatalf("OriginMCP DuplicateEventTx on solo synced event: %v", err)
	}
	if err := h.svc.DeleteEvent(ctx, h.principal, mcpOrigin, editedSynced.ID,
		calendar.CollectionETag(editedSynced.ID, editedSynced.Version), calendar.EventScope{}); err != nil {
		t.Fatalf("OriginMCP DeleteEvent on solo synced event: %v", err)
	}

	// MCP edit and delete on solo local event with mixed-case Sending Identity succeed.
	editedLocal, err := h.svc.EditEvent(ctx, h.principal, mcpOrigin, soloLocal.ID,
		calendar.CollectionETag(soloLocal.ID, soloLocal.Version), calendar.EventScope{},
		calendar.Fields{Summary: strPtr("Solo Local Renamed")}, nil)
	if err != nil {
		t.Fatalf("OriginMCP EditEvent on solo local self event: %v", err)
	}
	if err := h.svc.DeleteEvent(ctx, h.principal, mcpOrigin, editedLocal.ID,
		calendar.CollectionETag(editedLocal.ID, editedLocal.Version), calendar.EventScope{}); err != nil {
		t.Fatalf("OriginMCP DeleteEvent on solo local self event: %v", err)
	}

	// MCP edit and delete on received 1-on-1 invitation from external organizer MUST stay blocked.
	recETag := calendar.CollectionETag(received1on1.ID, received1on1.Version)
	if _, err := h.svc.EditEvent(ctx, h.principal, mcpOrigin, received1on1.ID, recETag, calendar.EventScope{},
		calendar.Fields{Summary: strPtr("Hijacked")}, nil); !errors.Is(err, calendar.ErrMCPAttendeesForbidden) {
		t.Fatalf("OriginMCP edit received 1-on-1 invite: got %v, want ErrMCPAttendeesForbidden", err)
	}
	if err := h.svc.DeleteEvent(ctx, h.principal, mcpOrigin, received1on1.ID, recETag, calendar.EventScope{}); !errors.Is(err, calendar.ErrMCPAttendeesForbidden) {
		t.Fatalf("OriginMCP delete received 1-on-1 invite: got %v, want ErrMCPAttendeesForbidden", err)
	}

	// 4. Event on writable synced calendar with a foreign ORGANIZER X (not in Workspace
	// self addresses): MCP must reject adding X as an attendee or editing an event where X
	// is listed as attendee, so upstream providers never send an invitation to X.
	rawForeignOrg := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\n" +
		"UID:mcp-foreign-org@example.test\r\nDTSTAMP:20270501T080000Z\r\n" +
		"DTSTART:20270613T090000Z\r\nDTEND:20270613T100000Z\r\nSUMMARY:Colleague Event\r\n" +
		"ORGANIZER:mailto:stranger@other.org\r\n" +
		"END:VEVENT\r\nEND:VCALENDAR\r\n"
	var foreignOrgEvent sqlcgen.CalendarEvent
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		foreignOrgEvent, err = h.svc.CreateEventTx(ctx, q, userOrigin, wsID, syncedCal.ID, rawForeignOrg, calendar.Fields{})
		return err
	}); err != nil {
		t.Fatalf("seed foreign organizer event: %v", err)
	}
	if _, err := h.svc.EditEvent(ctx, h.principal, mcpOrigin, foreignOrgEvent.ID,
		calendar.CollectionETag(foreignOrgEvent.ID, foreignOrgEvent.Version), calendar.EventScope{},
		calendar.Fields{Attendees: []string{"stranger@other.org"}}, nil); !errors.Is(err, calendar.ErrMCPAttendeesForbidden) {
		t.Fatalf("OriginMCP adding foreign ORGANIZER as attendee: got %v, want ErrMCPAttendeesForbidden", err)
	}
}

package calendar

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// TrashRetentionDays is the number of days a trashed Calendar event is kept
// before the daily maintenance job permanently removes it.
const TrashRetentionDays = 30

// TrashRetentionWindow is the duration corresponding to TrashRetentionDays.
const TrashRetentionWindow = TrashRetentionDays * 24 * time.Hour

// TrashEventItem is one trashed Calendar event returned by ListTrash.
type TrashEventItem struct {
	ID            string
	CalendarID    string
	CalendarName  string
	CalendarColor string
	Summary       string
	StartsAt      string
	EndsAt        string
	AllDay        bool
	Recurring     bool
	Location      string
	Description   string
	DeletedAt     string
}

// TrashListResult is a cursor-paginated page of trashed Calendar events.
type TrashListResult struct {
	pagination.Page[TrashEventItem]
	RetentionDays int
}

type trashedEmailLinkSnapshot struct {
	MessageID       string `json:"message_id"`
	MailAccountID   string `json:"mail_account_id"`
	MessageIDHeader string `json:"message_id_header"`
	Subject         string `json:"subject"`
	Sender          string `json:"sender"`
	SentAt          string `json:"sent_at"`
	CreatedAt       string `json:"created_at"`
	UpdatedAt       string `json:"updated_at"`
}

type trashedInvitationSnapshot struct {
	MailAccountID   string `json:"mail_account_id"`
	AttendeeAddress string `json:"attendee_address"`
	MessageIDHeader string `json:"message_id_header"`
	ReferencesJSON  string `json:"references_json"`
}

func boolToInt64(v bool) int64 {
	if v {
		return 1
	}
	return 0
}

// snapshotEventTrashTx copies a Calendar event (plus its optional private email
// link and local invitation record) into calendar_event_trash inside the delete
// transaction before the live row is removed.
func (s *Service) snapshotEventTrashTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.CalendarEvent) error {
	var emailLinkJSON string
	if link, err := q.GetCalendarEventEmailLink(ctx, sqlcgen.GetCalendarEventEmailLinkParams{
		WorkspaceID: row.WorkspaceID,
		EventID:     row.ID,
	}); err == nil {
		raw, err := json.Marshal(trashedEmailLinkSnapshot{
			MessageID:       link.MessageID,
			MailAccountID:   link.MailAccountID,
			MessageIDHeader: link.MessageIDHeader,
			Subject:         link.Subject,
			Sender:          link.Sender,
			SentAt:          link.SentAt,
			CreatedAt:       link.CreatedAt,
			UpdatedAt:       link.UpdatedAt,
		})
		if err != nil {
			return err
		}
		emailLinkJSON = string(raw)
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}

	var invitationJSON string
	if inv, err := q.GetCalendarEventInvitationRaw(ctx, sqlcgen.GetCalendarEventInvitationRawParams{
		WorkspaceID: row.WorkspaceID,
		EventID:     row.ID,
	}); err == nil {
		raw, err := json.Marshal(trashedInvitationSnapshot{
			MailAccountID:   inv.MailAccountID,
			AttendeeAddress: inv.AttendeeAddress,
			MessageIDHeader: inv.MessageIDHeader,
			ReferencesJSON:  inv.ReferencesJson,
		})
		if err != nil {
			return err
		}
		invitationJSON = string(raw)
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}

	_, err := q.InsertCalendarEventTrash(ctx, sqlcgen.InsertCalendarEventTrashParams{
		ID:                  row.ID,
		WorkspaceID:         row.WorkspaceID,
		CalendarID:          row.CalendarID,
		Uid:                 row.Uid,
		DavName:             row.DavName,
		Ical:                row.Ical,
		Summary:             row.Summary,
		StartsAt:            row.StartsAt,
		UnresolvedStartZone: row.UnresolvedStartZone,
		EndsAt:              row.EndsAt,
		UnresolvedEndZone:   row.UnresolvedEndZone,
		EditableStart:       boolToInt64(row.EditableStart),
		Recurring:           boolToInt64(row.Recurring),
		EmailLinkJson:       emailLinkJSON,
		InvitationJson:      invitationJSON,
		DeletedAt:           db.FormatTime(s.clock.Now()),
	})
	return err
}

// ListTrash returns a keyset-paginated page of trashed Calendar events ordered
// newest-deleted first.
func (s *Service) ListTrash(ctx context.Context, workspaceID, cursorStr string, limit int) (TrashListResult, error) {
	result := TrashListResult{
		Page:          pagination.Page[TrashEventItem]{Items: []TrashEventItem{}},
		RetentionDays: TrashRetentionDays,
	}
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	cursor, err := ReadCursor(cursorStr, id.PrefixEvent)
	if err != nil {
		return result, err
	}
	err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		rows, err := q.ListCalendarEventTrash(ctx, sqlcgen.ListCalendarEventTrashParams{
			WorkspaceID:    workspaceID,
			AfterDeletedAt: cursor.Timestamp,
			AfterID:        cursor.ID,
			PageLimit:      int64(limit + 1),
		})
		if err != nil {
			return err
		}
		page, err := pagination.BuildPage(rows, limit, func(row sqlcgen.ListCalendarEventTrashRow) pagination.Cursor {
			return pagination.Cursor{ID: row.ID, Timestamp: row.DeletedAt}
		})
		if err != nil {
			return err
		}
		result.HasMore, result.NextCursor = page.HasMore, page.NextCursor
		for _, row := range page.Items {
			item := TrashEventItem{
				ID:            row.ID,
				CalendarID:    row.CalendarID,
				CalendarName:  row.CalendarName,
				CalendarColor: row.CalendarColor,
				Summary:       row.Summary,
				StartsAt:      row.StartsAt,
				EndsAt:        row.EndsAt,
				AllDay:        len(row.StartsAt) == 10,
				Recurring:     row.Recurring != 0,
				DeletedAt:     row.DeletedAt,
			}
			if payload, inspectErr := Inspect(row.Ical); inspectErr == nil {
				item.Location = payload.Location
				item.Description = payload.Description
			}
			result.Items = append(result.Items, item)
		}
		return nil
	})
	return result, MapError(err)
}

// RestoreTrashEvent moves a trashed Calendar event back into its Calendar,
// restoring its private email link and local invitation metadata, and pushing
// it back to the upstream provider if the Calendar is synced.
func (s *Service) RestoreTrashEvent(ctx context.Context, p *authctx.Principal, trashID string) (EventDetail, error) {
	var out EventDetail
	err := s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		trashed, err := q.GetCalendarEventTrash(ctx, sqlcgen.GetCalendarEventTrashParams{
			WorkspaceID: workspace,
			ID:          trashID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return httpx.NewProblem(404, "not_found", "Trashed event not found.")
		}
		if err != nil {
			return err
		}
		if err := RequireWritableCalendarTx(ctx, q, workspace, trashed.CalendarID); err != nil {
			return err
		}

		hasPendingDelete, err := s.outbox.HasPendingEventDeleteTx(ctx, q, workspace, trashed.CalendarID, trashed.ID)
		if err != nil {
			return err
		}

		eventID := trashed.ID
		if _, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: workspace, ID: eventID}); err == nil {
			newID, err := id.New(id.PrefixEvent)
			if err != nil {
				return err
			}
			eventID = newID
		} else if !errors.Is(err, sql.ErrNoRows) {
			return err
		}

		davName := ""
		if trashed.DavName.Valid {
			davName = trashed.DavName.String
		}

		// Synced Calendars whose delete has already pushed (or never pushed) get
		// a fresh UID so Google Calendar and CalDAV servers never reject the
		// recreate as a cancelled/duplicate UID (especially recurring series with
		// edited or skipped occurrences).
		needFreshUID := trashed.CalendarSyncConnectionID.Valid && !hasPendingDelete
		if !needFreshUID {
			if _, err := q.GetCalendarEventByUID(ctx, sqlcgen.GetCalendarEventByUIDParams{
				WorkspaceID: workspace,
				CalendarID:  trashed.CalendarID,
				Uid:         trashed.Uid,
			}); err == nil {
				needFreshUID = true
			} else if !errors.Is(err, sql.ErrNoRows) {
				return err
			}
		}

		var payload Payload
		if needFreshUID {
			if eventID == trashed.ID {
				newID, err := id.New(id.PrefixEvent)
				if err != nil {
					return err
				}
				eventID = newID
			}
			newUID, err := id.New(id.PrefixEvent)
			if err != nil {
				return err
			}
			payload, err = Duplicate(trashed.Ical, newUID)
			if err != nil {
				return FieldsError(err)
			}
			davName = ""
		} else {
			payload, err = Inspect(trashed.Ical)
			if err != nil {
				return FieldsError(err)
			}
		}

		// Ensure the DAV member name is free in the destination Calendar.
		if davName != "" {
			inUse, err := q.CalendarEventDAVNameInUse(ctx, sqlcgen.CalendarEventDAVNameInUseParams{
				CalendarID: trashed.CalendarID,
				Name:       sql.NullString{String: davName, Valid: true},
			})
			if err != nil {
				return err
			}
			if inUse {
				davName = ""
			}
		}
		if davName == "" {
			inUse, err := q.CalendarEventDAVNameInUse(ctx, sqlcgen.CalendarEventDAVNameInUseParams{
				CalendarID: trashed.CalendarID,
				Name:       sql.NullString{String: eventID + ".ics", Valid: true},
			})
			if err != nil {
				return err
			}
			if inUse {
				newID, err := id.New(id.PrefixEvent)
				if err != nil {
					return err
				}
				eventID = newID
			}
		}

		if _, err := q.DeleteCalendarEventTrash(ctx, sqlcgen.DeleteCalendarEventTrashParams{
			WorkspaceID: workspace,
			ID:          trashed.ID,
		}); err != nil {
			return err
		}
		if err := s.RecordChangeTx(ctx, q, workspace, "calendar_trash", trashed.ID, "", "", wsync.OpDelete); err != nil {
			return err
		}

		restored, err := s.InsertEventTx(ctx, q, OriginRestore(), workspace, trashed.CalendarID, eventID, davName, payload)
		if err != nil {
			return err
		}

		if trashed.EmailLinkJson != "" {
			var snap trashedEmailLinkSnapshot
			if err := json.Unmarshal([]byte(trashed.EmailLinkJson), &snap); err == nil && snap.MessageID != "" {
				now := db.FormatTime(s.clock.Now())
				createdAt := snap.CreatedAt
				if createdAt == "" {
					createdAt = now
				}
				if err := q.UpsertCalendarEventEmailLink(ctx, sqlcgen.UpsertCalendarEventEmailLinkParams{
					EventID:         restored.ID,
					WorkspaceID:     workspace,
					MessageID:       snap.MessageID,
					MailAccountID:   snap.MailAccountID,
					MessageIDHeader: snap.MessageIDHeader,
					Subject:         snap.Subject,
					Sender:          snap.Sender,
					SentAt:          snap.SentAt,
					CreatedAt:       createdAt,
					UpdatedAt:       now,
				}); err != nil {
					return err
				}
			}
		}

		// Only restore the organizer-invitation reply link when the event kept
		// its original UID; a freshly generated UID would send iMIP RSVP replies
		// that never match the organizer's meeting.
		if !needFreshUID && trashed.InvitationJson != "" {
			var snap trashedInvitationSnapshot
			if err := json.Unmarshal([]byte(trashed.InvitationJson), &snap); err == nil && snap.MailAccountID != "" {
				if _, accErr := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{
					WorkspaceID: workspace,
					ID:          snap.MailAccountID,
				}); accErr == nil {
					if err := q.UpsertCalendarEventInvitation(ctx, sqlcgen.UpsertCalendarEventInvitationParams{
						EventID:         restored.ID,
						WorkspaceID:     workspace,
						MailAccountID:   snap.MailAccountID,
						AttendeeAddress: snap.AttendeeAddress,
						MessageIDHeader: snap.MessageIDHeader,
						ReferencesJson:  snap.ReferencesJSON,
						Now:             db.FormatTime(s.clock.Now()),
					}); err != nil {
						return err
					}
				} else if !errors.Is(accErr, sql.ErrNoRows) {
					return accErr
				}
			}
		}

		out.Row = restored
		out.SyncState, out.SyncDetail, err = s.outbox.EventSyncStateTx(ctx, q, workspace, restored.ID)
		if err != nil {
			return err
		}
		out.Participation, err = EventParticipationForOccurrenceTx(ctx, q, restored, "")
		if err != nil {
			return err
		}
		if err := s.HydrateEventGuestsTx(ctx, q, restored, "", &out); err != nil {
			return err
		}
		out.CanCounter, out.CounterBlockedReason, err = eventCounterAvailabilityTx(ctx, q, restored, "")
		if err != nil {
			return err
		}
		out.LinkedEmail, err = resolveEventEmailLinkTx(ctx, q, workspace, restored.ID)
		return err
	})
	return out, MapError(err)
}

// PermanentDeleteTrashEvent removes one event from Calendar Trash permanently.
func (s *Service) PermanentDeleteTrashEvent(ctx context.Context, p *authctx.Principal, trashID string) error {
	err := s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		deleted, err := q.DeleteCalendarEventTrash(ctx, sqlcgen.DeleteCalendarEventTrashParams{
			WorkspaceID: workspace,
			ID:          trashID,
		})
		if err != nil {
			return err
		}
		if deleted == 0 {
			return httpx.NewProblem(404, "not_found", "Trashed event not found.")
		}
		return s.RecordChangeTx(ctx, q, workspace, "calendar_trash", trashID, "", "", wsync.OpDelete)
	})
	return MapError(err)
}

// EmptyTrash permanently deletes every event in the Workspace's Calendar Trash
// and returns the count of deleted events.
func (s *Service) EmptyTrash(ctx context.Context, p *authctx.Principal) (int64, error) {
	var count int64
	err := s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		ids, err := q.ListCalendarEventTrashIDsInWorkspace(ctx, workspace)
		if err != nil {
			return err
		}
		count, err = q.EmptyCalendarEventTrash(ctx, workspace)
		if err != nil {
			return err
		}
		for _, eventID := range ids {
			if err := s.RecordChangeTx(ctx, q, workspace, "calendar_trash", eventID, "", "", wsync.OpDelete); err != nil {
				return err
			}
		}
		return nil
	})
	return count, MapError(err)
}

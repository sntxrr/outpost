package calendar

import (
	"context"
	"database/sql"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

var calendarSlugSeparator = regexp.MustCompile("[^a-z0-9]+")

// CalendarPatch specifies optional updates to a Calendar's display or DAV
// settings.
type CalendarPatch struct {
	Name       *string
	Color      *string
	Hidden     *bool
	DAVExposed *bool
}

// ListCalendars returns one cursor-paginated page of Calendars in workspaceID.
func (s *Service) ListCalendars(ctx context.Context, workspaceID, after string, limit int) (pagination.Page[sqlcgen.Calendar], error) {
	cursor, err := ReadCursor(after, id.PrefixCalendar)
	if err != nil {
		return pagination.Page[sqlcgen.Calendar]{}, err
	}
	rows, err := s.store.Queries().ListCalendars(ctx, sqlcgen.ListCalendarsParams{
		WorkspaceID: workspaceID,
		AfterID:     cursor.ID,
		PageSize:    int64(limit + 1),
	})
	if err != nil {
		return pagination.Page[sqlcgen.Calendar]{}, MapError(err)
	}
	page, err := pagination.BuildPage(rows, limit, func(row sqlcgen.Calendar) pagination.Cursor {
		// The UUIDv7 ID is itself the sortable key for collection listing.
		return pagination.Cursor{Timestamp: row.ID, ID: row.ID}
	})
	return page, MapError(err)
}

// GetCalendar reads a single Calendar in workspaceID.
func (s *Service) GetCalendar(ctx context.Context, workspaceID, calendarID string) (sqlcgen.Calendar, error) {
	row, err := s.store.Queries().GetCalendar(ctx, sqlcgen.GetCalendarParams{
		WorkspaceID: workspaceID,
		ID:          calendarID,
	})
	return row, MapError(err)
}

// CreateCalendarTx creates a new local Calendar inside the caller's write
// transaction (such as the transactional creation middleware) and records the
// Workspace change.
func (s *Service) CreateCalendarTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, rawName, rawColor string) (sqlcgen.Calendar, error) {
	name := strings.TrimSpace(rawName)
	if name == "" {
		return sqlcgen.Calendar{}, httpx.NewProblem(422, "invalid_calendar_name", "Enter a Calendar name.")
	}
	entityID, err := id.New(id.PrefixCalendar)
	if err != nil {
		return sqlcgen.Calendar{}, MapError(err)
	}
	row, err := CreateCalendarRowTx(ctx, q, workspaceID, entityID, name, strings.ToLower(rawColor))
	if err != nil {
		return sqlcgen.Calendar{}, MapError(err)
	}
	err = s.RecordChangeTx(ctx, q, workspaceID, "calendar", row.ID, "", CollectionETag(row.ID, row.Version), wsync.OpUpsert)
	return row, MapError(err)
}

// CreateCalendarRowTx inserts a Calendar row with a unique slug. An empty color
// selects the next unused palette colour in workspaceID.
func CreateCalendarRowTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, entityID, name, color string) (sqlcgen.Calendar, error) {
	if color == "" {
		next, err := NextColorTx(ctx, q, workspaceID)
		if err != nil {
			return sqlcgen.Calendar{}, err
		}
		color = next
	}
	base := strings.Trim(calendarSlugSeparator.ReplaceAllString(strings.ToLower(name), "-"), "-")
	if base == "" {
		base = "calendar"
	}
	slug := base
	for suffix := 2; ; suffix++ {
		row, err := q.CreateCalendar(ctx, sqlcgen.CreateCalendarParams{
			ID:          entityID,
			WorkspaceID: workspaceID,
			Name:        name,
			Slug:        slug,
			Color:       color,
		})
		if !errors.Is(err, sql.ErrNoRows) {
			return row, err
		}
		slug = base + "-" + strconv.Itoa(suffix)
	}
}

// UpdateCalendar updates a Calendar's local display or DAV settings with ETag
// checking and sync-preference tracking.
func (s *Service) UpdateCalendar(ctx context.Context, p *authctx.Principal, calendarID, ifMatch string, patch CalendarPatch) (sqlcgen.Calendar, error) {
	var updated sqlcgen.Calendar
	err := s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		row, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: workspace, ID: calendarID})
		if err != nil {
			return err
		}
		if err := CheckETag(ifMatch, CollectionETag(row.ID, row.Version)); err != nil {
			return err
		}
		if patch.Name != nil {
			row.Name = strings.TrimSpace(*patch.Name)
			if row.Name == "" {
				return httpx.NewProblem(422, "invalid_calendar_name", "Enter a Calendar name.")
			}
		}
		if patch.Color != nil {
			row.Color = strings.ToLower(*patch.Color)
		}
		if patch.Hidden != nil {
			row.Hidden = *patch.Hidden
		}
		if patch.DAVExposed != nil {
			row.DavExposed = *patch.DAVExposed
		}
		if patch.Name == nil && patch.Color == nil && patch.Hidden == nil && patch.DAVExposed == nil {
			return httpx.NewProblem(422, "invalid_calendar_settings", "Supply a Calendar name, color, visibility, or DAV access setting.")
		}
		before, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: workspace, ID: row.ID})
		if err != nil {
			return err
		}
		row, err = q.UpdateCalendar(ctx, sqlcgen.UpdateCalendarParams{
			WorkspaceID: workspace,
			ID:          row.ID,
			Name:        row.Name,
			Color:       row.Color,
			Hidden:      row.Hidden,
			DavExposed:  row.DavExposed,
		})
		if err != nil {
			return err
		}
		if row.SyncConnectionID.Valid && (row.Name != before.Name || row.Color != before.Color) {
			// A synced collection keeps the User's name and color as Outpost
			// preferences instead of following later provider changes.
			if err := q.SetDAVCollectionPreferences(ctx, sqlcgen.SetDAVCollectionPreferencesParams{
				WorkspaceID:     workspace,
				CalendarID:      sql.NullString{String: row.ID, Valid: true},
				NamePreference:  row.Name != before.Name,
				ColorPreference: row.Color != before.Color,
			}); err != nil {
				return err
			}
		}
		if row.SyncConnectionID.Valid && row.DavExposed != before.DavExposed {
			// Settings shows the same switch with the provider account.
			if err := s.RecordChangeTx(ctx, q, workspace, "sync_connection", row.SyncConnectionID.String, "", "", wsync.OpUpsert); err != nil {
				return err
			}
		}
		updated = row
		return s.RecordChangeTx(ctx, q, workspace, "calendar", row.ID, "", CollectionETag(row.ID, row.Version), wsync.OpUpsert)
	})
	return updated, err
}

func mcpCalendarForbidden(detail string) error {
	return httpx.NewProblem(403, "mcp_forbidden", detail)
}

// DeleteCalendar moves a local Calendar and all of its live events into
// recoverable 30-day Calendar Trash as a single bundle. Synced and read-only
// Calendars are refused with 409 synced_calendar; MCP origin is refused with
// 403 mcp_forbidden. Previously individually-trashed events from the Calendar
// stay independent in Trash.
func (s *Service) DeleteCalendar(ctx context.Context, p *authctx.Principal, origin Origin, calendarID, ifMatch string) error {
	if err := origin.Validate(); err != nil {
		return err
	}
	if origin.Kind() == OriginKindMCP {
		return mcpCalendarForbidden("Calendar deletion is not allowed.")
	}
	err := s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		return s.DeleteCalendarTx(ctx, q, origin, workspace, calendarID, ifMatch)
	})
	return MapError(err)
}

// DeleteCalendarTx moves a local Calendar into recoverable 30-day Calendar
// Trash inside the caller's write transaction.
func (s *Service) DeleteCalendarTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspaceID, calendarID, ifMatch string) error {
	if err := origin.Validate(); err != nil {
		return err
	}
	if origin.Kind() == OriginKindMCP {
		return mcpCalendarForbidden("Calendar deletion is not allowed.")
	}
	if !id.IsValid(id.PrefixCalendar, calendarID) {
		return httpx.NewProblem(404, "not_found", "Calendar not found.")
	}
	cal, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{
		WorkspaceID: workspaceID,
		ID:          calendarID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return httpx.NewProblem(404, "not_found", "Calendar not found.")
	}
	if err != nil {
		return err
	}
	if cal.SyncConnectionID.Valid || cal.ReadOnly {
		return httpx.NewProblem(409, "synced_calendar", "This Calendar follows a provider account or subscription. Disconnect it in Settings instead.")
	}
	if strings.TrimSpace(ifMatch) != "" {
		if err := CheckETag(ifMatch, CollectionETag(cal.ID, cal.Version)); err != nil {
			return err
		}
	}
	return s.trashLocalCalendarTx(ctx, q, workspaceID, cal)
}

func (s *Service) trashLocalCalendarTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, cal sqlcgen.Calendar) error {
	deletedAt := db.FormatTime(s.clock.Now())

	// 1. Insert the Calendar snapshot into calendar_trash.
	if _, err := q.InsertCalendarTrash(ctx, sqlcgen.InsertCalendarTrashParams{
		ID:               cal.ID,
		WorkspaceID:      workspaceID,
		Name:             cal.Name,
		Slug:             cal.Slug,
		Color:            cal.Color,
		Hidden:           cal.Hidden,
		DavExposed:       cal.DavExposed,
		DavColorAlpha:    cal.DavColorAlpha,
		DavSymbolicColor: cal.DavSymbolicColor,
		DavOrder:         cal.DavOrder,
		DeletedAt:        deletedAt,
	}); err != nil {
		return err
	}

	// 2. Refresh snapshotted calendar_name and calendar_color on previously
	// individually-trashed events before deleting calendars sets calendar_id = NULL.
	if err := q.SyncCalendarEventTrashCalendarMeta(ctx, sqlcgen.SyncCalendarEventTrashCalendarMetaParams{
		CalendarName:  cal.Name,
		CalendarColor: cal.Color,
		WorkspaceID:   workspaceID,
		CalendarID:    sql.NullString{String: cal.ID, Valid: true},
	}); err != nil {
		return err
	}

	// 3. Move every live event in this Calendar into calendar_event_trash linked
	// to calendar_trash_id, detaching any following Tasks safely without
	// sending cancellation emails to guests.
	events, err := q.ListCalendarEventsForTrash(ctx, sqlcgen.ListCalendarEventsForTrashParams{
		WorkspaceID: workspaceID,
		CalendarID:  cal.ID,
	})
	if err != nil {
		return err
	}
	calTrashID := sql.NullString{String: cal.ID, Valid: true}
	for _, ev := range events {
		if err := s.insertEventTrashRowTx(
			ctx,
			q,
			ev,
			sql.NullString{},
			"",
			cal.Name,
			cal.Color,
			calTrashID,
			deletedAt,
		); err != nil {
			return err
		}
		if err := q.DeleteCalendarEvent(ctx, sqlcgen.DeleteCalendarEventParams{
			WorkspaceID: workspaceID,
			ID:          ev.ID,
		}); err != nil {
			return err
		}
		if err := s.RecordChangeTx(ctx, q, workspaceID, "event", ev.ID, cal.ID, "", wsync.OpDelete); err != nil {
			return err
		}
	// Pass OriginProviderMirror so following Tasks preserve follow_event_uid
		// and relink automatically if the Calendar bundle is restored from Trash.
		if hook := s.getEventFollowHook(); hook != nil {
			if err := hook.OnCalendarEventDeleteTx(ctx, q, OriginProviderMirror(), ev, EventFollowActionKeep); err != nil {
				return err
			}
		}
	}

	// 4. Delete the live calendars row (frees (workspace_id, slug) uniqueness
	// and sets calendar_id = NULL on previously individually-trashed events).
	if err := q.DeleteCalendar(ctx, sqlcgen.DeleteCalendarParams{
		WorkspaceID: workspaceID,
		ID:          cal.ID,
	}); err != nil {
		return err
	}
	if err := s.RecordChangeTx(ctx, q, workspaceID, "calendar", cal.ID, "", "", wsync.OpDelete); err != nil {
		return err
	}
	return s.RecordChangeTx(ctx, q, workspaceID, "calendar_collection_trash", cal.ID, "", "", wsync.OpUpsert)
}

// DAVCalendarProperties holds the mutable display and ordering fields updated
// by a CalDAV PROPPATCH request on a Calendar collection.
type DAVCalendarProperties struct {
	Name             string
	Color            string
	DavColorAlpha    string
	DavSymbolicColor string
	DavOrder         int64
}

// UpdateDAVCalendarPropertiesTx updates a Calendar's DAV display and ordering
// properties inside the caller's write transaction, records local sync
// preferences for synced Calendars, and appends the Workspace change.
func (s *Service) UpdateDAVCalendarPropertiesTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, cal sqlcgen.Calendar, props DAVCalendarProperties) error {
	if err := origin.Validate(); err != nil {
		return err
	}
	if err := q.UpdateDAVCalendarProperties(ctx, sqlcgen.UpdateDAVCalendarPropertiesParams{
		Name:             props.Name,
		Color:            props.Color,
		DavColorAlpha:    props.DavColorAlpha,
		DavSymbolicColor: props.DavSymbolicColor,
		DavOrder:         props.DavOrder,
		WorkspaceID:      cal.WorkspaceID,
		ID:               cal.ID,
	}); err != nil {
		return err
	}
	if cal.SyncConnectionID.Valid && (props.Name != cal.Name || props.Color != cal.Color) {
		// As in the browser, a native client's name or color for a synced
		// Calendar outlasts later provider changes.
		if err := q.SetDAVCollectionPreferences(ctx, sqlcgen.SetDAVCollectionPreferencesParams{
			WorkspaceID:     cal.WorkspaceID,
			CalendarID:      sql.NullString{String: cal.ID, Valid: true},
			NamePreference:  props.Name != cal.Name,
			ColorPreference: props.Color != cal.Color,
		}); err != nil {
			return err
		}
	}
	return s.RecordChangeTx(ctx, q, cal.WorkspaceID, "calendar", cal.ID, "", CollectionETag(cal.ID, cal.Version+1), wsync.OpUpsert)
}

// CountUpcomingOrganizedEventsForMailAccount counts upcoming local Calendar
// events in workspaceID organized from a From address that only accountID
// provides. Returns ErrAccountNotFound when accountID does not exist in
// workspaceID.
func (s *Service) CountUpcomingOrganizedEventsForMailAccount(ctx context.Context, workspaceID, accountID string) (int, error) {
	now := s.clock.Now().UTC()
	var (
		lost     map[string]bool
		payloads []string
	)
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{
			WorkspaceID: workspaceID,
			ID:          accountID,
		}); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return ErrAccountNotFound
			}
			return err
		}
		identities, err := q.ListMailIdentities(ctx, workspaceID)
		if err != nil {
			return err
		}
		lost = LostIdentityAddressKeys(identities, accountID)
		if len(lost) == 0 {
			return nil
		}
		payloads, err = q.ListUpcomingLocalCalendarEventPayloads(ctx, sqlcgen.ListUpcomingLocalCalendarEventPayloadsParams{
			WorkspaceID: workspaceID,
			EarliestEnd: now.AddDate(0, 0, -2).Format(time.DateOnly),
		})
		return err
	})
	if err != nil {
		return 0, MapError(err)
	}
	return s.CountUpcomingOrganizedEvents(ctx, workspaceID, lost, payloads, now)
}

// CountUpcomingOrganizedEvents counts upcoming local Calendar events in
// workspaceID whose organizer address is in lostAddressKeys and that have at
// least one guest.
func (s *Service) CountUpcomingOrganizedEvents(ctx context.Context, workspaceID string, lostAddressKeys map[string]bool, payloads []string, now time.Time) (int, error) {
	count := 0
	for _, raw := range payloads {
		key := OrganizerAddressKey(raw)
		if key == "" || !lostAddressKeys[key] || !HasGuests(raw) {
			continue
		}
		upcoming, err := HasUpcomingOccurrence(ctx, raw, now)
		if err != nil {
			return 0, MapError(err)
		}
		if upcoming {
			count++
		}
	}
	return count, nil
}

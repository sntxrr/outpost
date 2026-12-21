-- name: CreateCalendar :one
INSERT INTO calendars (id, workspace_id, slug, name, color) VALUES (?, ?, ?, ?, ?)
ON CONFLICT (workspace_id, slug) DO NOTHING RETURNING *;

-- The Calendar a new Workspace starts with. It names only the columns the
-- table was created with; the rest take their defaults: the first palette
-- colour, writable, shown and offered to CalDAV.
-- name: ProvisionDefaultCalendar :one
INSERT INTO calendars (id, workspace_id, slug, name) VALUES (?, ?, 'calendar', 'Calendar')
RETURNING version;

-- name: ListCalendarColors :many
SELECT color FROM calendars WHERE workspace_id = ?;

-- name: GetCalendar :one
SELECT * FROM calendars WHERE workspace_id = ? AND id = ?;

-- name: ListCalendars :many
SELECT * FROM calendars WHERE workspace_id = sqlc.arg(workspace_id) AND id > sqlc.arg(after_id) ORDER BY id LIMIT sqlc.arg(page_size);

-- name: UpdateCalendar :one
UPDATE calendars SET name = sqlc.arg(name), color = sqlc.arg(color), hidden = sqlc.arg(hidden), dav_exposed = sqlc.arg(dav_exposed), version = version + 1,
    dav_color_alpha = CASE WHEN color != sqlc.arg(color) THEN 'FF' ELSE dav_color_alpha END,
    dav_symbolic_color = CASE WHEN color != sqlc.arg(color) THEN '' ELSE dav_symbolic_color END
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) RETURNING *;

-- name: CreateCalendarEvent :one
INSERT INTO calendar_events (id, workspace_id, calendar_id, uid, ical, summary, starts_at, unresolved_start_zone, ends_at, unresolved_end_zone, editable_start, recurring, dav_name)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *;

-- name: GetCalendarEvent :one
SELECT * FROM calendar_events WHERE workspace_id = ? AND id = ?;

-- name: ListCalendarEvents :many
SELECT e.id, e.calendar_id, e.summary, e.starts_at, e.unresolved_start_zone, e.ends_at, e.unresolved_end_zone,
    e.editable_start, e.recurring, e.version,
    c.read_only AS calendar_read_only,
    c.sync_connection_id AS calendar_sync_connection_id,
    CAST(COALESCE(i.attendee_address, '') AS TEXT) AS invited_attendee_address,
    CAST(CASE WHEN e.ends_at = '' OR instr(upper(e.ical), 'ATTENDEE') > 0 THEN e.ical ELSE '' END AS TEXT) AS projection_ical
FROM calendar_events e
JOIN calendars c ON c.workspace_id = e.workspace_id AND c.id = e.calendar_id
LEFT JOIN calendar_event_invitations i ON i.workspace_id = e.workspace_id AND i.event_id = e.id
WHERE e.workspace_id = sqlc.arg(workspace_id) AND (e.starts_at, e.id) > (sqlc.arg(after_start), sqlc.arg(after_id))
ORDER BY e.starts_at, e.id LIMIT sqlc.arg(page_size);

-- name: EditCalendarEvent :one
UPDATE calendar_events SET calendar_id = ?, ical = ?, summary = ?, starts_at = ?, unresolved_start_zone = ?, ends_at = ?, unresolved_end_zone = ?, editable_start = ?, recurring = ?, version = version + 1
WHERE workspace_id = ? AND id = ? RETURNING *;

-- name: DeleteCalendarEvent :exec
DELETE FROM calendar_events WHERE workspace_id = ? AND id = ?;

-- name: ListCalendarOccurrenceSources :many
SELECT * FROM calendar_events
WHERE workspace_id = sqlc.arg(workspace_id)
    AND (id > sqlc.arg(after_id) OR (id = sqlc.arg(after_id) AND sqlc.arg(resume_series)))
    AND (recurring = 1 OR (starts_at < sqlc.arg(latest_start) AND (ends_at >= sqlc.arg(earliest_end) OR ends_at = '')))
ORDER BY id LIMIT sqlc.arg(page_size);

-- name: GetCalendarEventByUID :one
SELECT * FROM calendar_events WHERE workspace_id = ? AND calendar_id = ? AND uid = ?;

-- name: ListCalendarExportPayloads :many
SELECT ical FROM calendar_events WHERE workspace_id = ? AND calendar_id = ? ORDER BY id;

-- name: ListUpcomingLocalCalendarEventPayloads :many
-- Candidate events the Workspace's User may organize that could still have an
-- upcoming occurrence: on local, writable Calendars, not saved from someone
-- else's invitation, and either recurring or ending on/after earliest_end.
SELECT e.ical
FROM calendar_events e
JOIN calendars c ON c.workspace_id = e.workspace_id AND c.id = e.calendar_id
WHERE e.workspace_id = sqlc.arg(workspace_id)
  AND c.sync_connection_id IS NULL
  AND c.read_only = 0
  AND NOT EXISTS (
      SELECT 1 FROM calendar_event_invitations i
      WHERE i.workspace_id = e.workspace_id AND i.event_id = e.id
  )
  AND (e.recurring = 1 OR e.ends_at >= sqlc.arg(earliest_end) OR e.ends_at = '')
ORDER BY e.id;

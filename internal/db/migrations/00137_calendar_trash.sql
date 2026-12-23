-- +goose Up
-- Recoverable 30-day bundle Trash for local Calendars. Trashed local Calendars
-- move into calendar_trash while their live events move into calendar_event_trash
-- linked via calendar_trash_id. Previously individually-trashed events stay
-- independent (calendar_trash_id IS NULL, calendar_id set NULL via ON DELETE SET
-- NULL, preserving calendar_name and calendar_color).

CREATE TABLE calendar_trash (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    slug TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT '#3b82f6',
    hidden BOOLEAN NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1)),
    dav_exposed BOOLEAN NOT NULL DEFAULT TRUE CHECK (dav_exposed IN (0, 1)),
    dav_color_alpha TEXT NOT NULL DEFAULT 'FF',
    dav_symbolic_color TEXT NOT NULL DEFAULT '',
    dav_order INTEGER NOT NULL DEFAULT 0,
    deleted_at TEXT NOT NULL
);

CREATE INDEX idx_calendar_trash_workspace_deleted
    ON calendar_trash (workspace_id, deleted_at DESC, id DESC);
CREATE INDEX idx_calendar_trash_deleted
    ON calendar_trash (deleted_at);

CREATE TABLE calendar_event_trash_new (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    calendar_id TEXT REFERENCES calendars(id) ON DELETE SET NULL,
    original_calendar_id TEXT NOT NULL DEFAULT '',
    calendar_name TEXT NOT NULL DEFAULT '',
    calendar_color TEXT NOT NULL DEFAULT '#3b82f6',
    calendar_trash_id TEXT REFERENCES calendar_trash(id) ON DELETE CASCADE,
    uid TEXT NOT NULL,
    dav_name TEXT,
    ical TEXT NOT NULL,
    summary TEXT NOT NULL,
    starts_at TEXT NOT NULL,
    unresolved_start_zone TEXT NOT NULL DEFAULT '',
    ends_at TEXT NOT NULL DEFAULT '',
    unresolved_end_zone TEXT NOT NULL DEFAULT '',
    editable_start INTEGER NOT NULL DEFAULT 0,
    recurring INTEGER NOT NULL DEFAULT 0,
    email_link_json TEXT NOT NULL DEFAULT '',
    invitation_json TEXT NOT NULL DEFAULT '',
    deleted_at TEXT NOT NULL
);

INSERT INTO calendar_event_trash_new (
    id, workspace_id, calendar_id, original_calendar_id, calendar_name, calendar_color, calendar_trash_id,
    uid, dav_name, ical, summary, starts_at, unresolved_start_zone,
    ends_at, unresolved_end_zone, editable_start, recurring,
    email_link_json, invitation_json, deleted_at
)
SELECT
    t.id,
    t.workspace_id,
    t.calendar_id,
    COALESCE(t.calendar_id, ''),
    COALESCE(c.name, ''),
    COALESCE(c.color, '#3b82f6'),
    NULL,
    t.uid,
    t.dav_name,
    t.ical,
    t.summary,
    t.starts_at,
    t.unresolved_start_zone,
    t.ends_at,
    t.unresolved_end_zone,
    t.editable_start,
    t.recurring,
    t.email_link_json,
    t.invitation_json,
    t.deleted_at
FROM calendar_event_trash t
LEFT JOIN calendars c ON c.workspace_id = t.workspace_id AND c.id = t.calendar_id;

DROP TABLE calendar_event_trash;
ALTER TABLE calendar_event_trash_new RENAME TO calendar_event_trash;

CREATE INDEX idx_calendar_event_trash_workspace_deleted
    ON calendar_event_trash (workspace_id, deleted_at DESC, id DESC);
CREATE INDEX idx_calendar_event_trash_deleted
    ON calendar_event_trash (deleted_at);
CREATE INDEX idx_calendar_event_trash_calendar
    ON calendar_event_trash (calendar_id);
CREATE INDEX idx_calendar_event_trash_original_calendar
    ON calendar_event_trash (workspace_id, original_calendar_id);
CREATE INDEX idx_calendar_event_trash_calendar_trash
    ON calendar_event_trash (calendar_trash_id);

-- +goose StatementBegin
CREATE TRIGGER index_calendar_event_trash AFTER INSERT ON calendar_event_trash
BEGIN
    DELETE FROM calendar_trash_fts WHERE calendar_trash_fts MATCH 'event_token : evt' || lower(hex(NEW.id));
    INSERT INTO calendar_trash_fts (ws_token, event_token, event_id, recurrence_id, starts_at, summary, location, attendees, description)
    SELECT 'ws' || lower(hex(NEW.workspace_id)), 'evt' || lower(hex(NEW.id)), NEW.id,
        value->>'Source', value->>'Start', value->>'Summary', value->>'Location', value->>'Attendees', value->>'Description'
    FROM json_each(outpost_calendar_search_documents(NEW.ical))
    WHERE type = 'object';
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER unindex_calendar_event_trash AFTER DELETE ON calendar_event_trash
BEGIN
    DELETE FROM calendar_trash_fts WHERE calendar_trash_fts MATCH 'event_token : evt' || lower(hex(OLD.id));
END;
-- +goose StatementEnd

-- +goose Down
-- Forward-only migration: rebuilding calendar_event_trash downward would drop
-- trashed local Calendar bundles and events whose original Calendar was deleted.

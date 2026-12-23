-- +goose Up
-- Extend calendar_event_trash for recoverable recurring partial deletes
-- ("This event only" -> trash_kind = 'occurrence' and "This and following
-- events" -> trash_kind = 'following') while keeping whole-event and
-- whole-series Trash rows as trash_kind = 'event'.

ALTER TABLE calendar_event_trash
    ADD COLUMN trash_kind TEXT NOT NULL DEFAULT 'event'
        CHECK (trash_kind IN ('event', 'occurrence', 'following'));

ALTER TABLE calendar_event_trash
    ADD COLUMN parent_event_id TEXT NOT NULL DEFAULT '';

ALTER TABLE calendar_event_trash
    ADD COLUMN recurrence_id TEXT NOT NULL DEFAULT '';

ALTER TABLE calendar_event_trash
    ADD COLUMN recurrence_meta_json TEXT NOT NULL DEFAULT '';

CREATE INDEX idx_calendar_event_trash_parent
    ON calendar_event_trash (workspace_id, parent_event_id)
    WHERE parent_event_id <> '';

-- +goose Down
-- Forward-only migration: partial recurring Calendar Trash rows require the
-- added columns and cannot be represented in the earlier schema.

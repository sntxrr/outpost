-- +goose Up
CREATE TABLE push_notification_refs (
    reference TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    event_type TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    occurrence TEXT NOT NULL DEFAULT '',
    tag TEXT NOT NULL,
    collapse_id TEXT NOT NULL,
    collapse_started_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    resolved_at TEXT
);

CREATE INDEX idx_push_notification_refs_workspace_tag_unresolved
    ON push_notification_refs(workspace_id, tag)
    WHERE resolved_at IS NULL;

CREATE INDEX idx_push_notification_refs_workspace_resolved
    ON push_notification_refs(workspace_id, resolved_at);

CREATE INDEX idx_push_notification_refs_resolved_at
    ON push_notification_refs(resolved_at)
    WHERE resolved_at IS NOT NULL;

CREATE INDEX idx_push_notification_refs_created_at
    ON push_notification_refs(created_at);

-- +goose Down
DROP INDEX IF EXISTS idx_push_notification_refs_created_at;
DROP INDEX IF EXISTS idx_push_notification_refs_resolved_at;
DROP INDEX IF EXISTS idx_push_notification_refs_workspace_resolved;
DROP INDEX IF EXISTS idx_push_notification_refs_workspace_tag_unresolved;
DROP TABLE IF EXISTS push_notification_refs;

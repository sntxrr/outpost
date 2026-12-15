-- +goose Up
CREATE TABLE notification_dismissals (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    item_id TEXT NOT NULL,
    revision TEXT NOT NULL,
    notification_tag TEXT NOT NULL DEFAULT '',
    dismissed_at TEXT NOT NULL,
    PRIMARY KEY (user_id, item_id)
);

CREATE INDEX idx_notification_dismissals_workspace_dismissed
    ON notification_dismissals(workspace_id, dismissed_at DESC, item_id ASC);

CREATE INDEX idx_notification_dismissals_dismissed_at
    ON notification_dismissals(dismissed_at);

-- +goose Down
DROP INDEX IF EXISTS idx_notification_dismissals_dismissed_at;
DROP INDEX IF EXISTS idx_notification_dismissals_workspace_dismissed;
DROP TABLE IF EXISTS notification_dismissals;

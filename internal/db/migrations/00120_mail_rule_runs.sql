-- +goose Up
-- Background Mail Rule Run-Now executions (>2,000 Inbox messages) surfaced as
-- dismissible entries in the Workspace Header Notification Bell and pruned
-- past 30 days by daily maintenance.
CREATE TABLE mail_rule_runs (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    rule_id TEXT REFERENCES mail_rules(id) ON DELETE SET NULL,
    rule_name TEXT NOT NULL,
    dest_folder_id TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed')),
    applied_count INTEGER NOT NULL DEFAULT 0,
    skipped_count INTEGER NOT NULL DEFAULT 0,
    completed_at TEXT,
    created_at TEXT NOT NULL
);

CREATE INDEX idx_mail_rule_runs_workspace_completed
    ON mail_rule_runs (workspace_id, completed_at DESC, id DESC);

CREATE INDEX idx_mail_rule_runs_created_at
    ON mail_rule_runs (created_at);

-- +goose Down
DROP INDEX IF EXISTS idx_mail_rule_runs_created_at;
DROP INDEX IF EXISTS idx_mail_rule_runs_workspace_completed;
DROP TABLE IF EXISTS mail_rule_runs;

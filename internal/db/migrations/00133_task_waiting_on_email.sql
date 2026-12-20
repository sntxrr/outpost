-- +goose Up
-- Allow 'email' as a fifth Waiting On blocker kind and add Message-ID / Mail
-- Account fallback columns (matching task_links) so IMAP folder/account moves
-- heal cleanly without rebuilding task_waiting_on again.
CREATE TABLE task_waiting_on_new (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('task', 'contact', 'tag', 'text', 'email')),
    target_id TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    last_known_label TEXT NOT NULL DEFAULT '',
    mail_message_id_header TEXT NOT NULL DEFAULT '',
    mail_account_id TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (task_id, kind, target_id)
);

INSERT INTO task_waiting_on_new (
    workspace_id,
    task_id,
    kind,
    target_id,
    position,
    last_known_label,
    mail_message_id_header,
    mail_account_id,
    created_at,
    updated_at
)
SELECT
    workspace_id,
    task_id,
    kind,
    target_id,
    position,
    last_known_label,
    '',
    '',
    created_at,
    updated_at
FROM task_waiting_on;

DROP TABLE task_waiting_on;

ALTER TABLE task_waiting_on_new RENAME TO task_waiting_on;

CREATE INDEX idx_task_waiting_on_workspace_task
    ON task_waiting_on (workspace_id, task_id, position ASC, created_at ASC, kind ASC, target_id ASC);

CREATE INDEX idx_task_waiting_on_workspace_target
    ON task_waiting_on (workspace_id, kind, target_id);

CREATE INDEX idx_task_waiting_on_workspace_message_id
    ON task_waiting_on (workspace_id, mail_message_id_header)
    WHERE kind = 'email' AND mail_message_id_header <> '';

-- +goose Down
-- Forward-only migration: rebuilding task_waiting_on downward would drop
-- 'email' Waiting On blockers and fallback metadata.

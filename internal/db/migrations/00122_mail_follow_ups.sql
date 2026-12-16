-- +goose Up
-- Follow-up Reminders: opt-in sent-email no-reply reminders stored locally in
-- Outpost while leaving sent messages untouched in Sent on IMAP and POP3.
-- Pure additive columns on mail_drafts and mail_outbox keep existing triggers intact.

ALTER TABLE mail_drafts
    ADD COLUMN follow_up_json TEXT NOT NULL DEFAULT '';

ALTER TABLE mail_outbox
    ADD COLUMN follow_up_json TEXT NOT NULL DEFAULT '';

CREATE TABLE mail_follow_ups (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    mail_account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL DEFAULT '',
    sent_message_id TEXT NOT NULL DEFAULT '',
    message_id_header TEXT NOT NULL DEFAULT '',
    outbox_id TEXT NOT NULL DEFAULT '',
    remind_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'due', 'done', 'cancelled')),
    notified_at TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- At most one active (pending or due) follow-up per resolved thread while
-- allowing multiple concurrent brand-new IMAP sends (thread_id = '') before
-- their Sent copies sync.
CREATE UNIQUE INDEX idx_mail_follow_ups_active_thread
    ON mail_follow_ups (workspace_id, thread_id)
    WHERE status IN ('pending', 'due') AND thread_id <> '';

CREATE UNIQUE INDEX idx_mail_follow_ups_outbox
    ON mail_follow_ups (workspace_id, outbox_id)
    WHERE outbox_id <> '';

CREATE INDEX idx_mail_follow_ups_workspace_status_remind
    ON mail_follow_ups (workspace_id, status, remind_at ASC, id ASC);

CREATE INDEX idx_mail_follow_ups_message_id_active
    ON mail_follow_ups (workspace_id, message_id_header)
    WHERE status IN ('pending', 'due') AND message_id_header <> '';

CREATE INDEX idx_mail_follow_ups_account
    ON mail_follow_ups (workspace_id, mail_account_id);

-- +goose Down
DROP INDEX IF EXISTS idx_mail_follow_ups_account;
DROP INDEX IF EXISTS idx_mail_follow_ups_message_id_active;
DROP INDEX IF EXISTS idx_mail_follow_ups_workspace_status_remind;
DROP INDEX IF EXISTS idx_mail_follow_ups_outbox;
DROP INDEX IF EXISTS idx_mail_follow_ups_active_thread;
DROP TABLE IF EXISTS mail_follow_ups;
ALTER TABLE mail_outbox DROP COLUMN follow_up_json;
ALTER TABLE mail_drafts DROP COLUMN follow_up_json;

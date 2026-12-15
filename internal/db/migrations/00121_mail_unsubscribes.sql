-- +goose Up
-- RFC 8058 one-click unsubscribe headers, correlated DKIM coverage, 3-tier
-- canonical list identity, and RFC 3834 / Precedence auto-submitted kind on
-- mail_messages, paired with per-Mail Account unsubscribe history.
ALTER TABLE mail_messages
    ADD COLUMN list_unsubscribe_post TEXT NOT NULL DEFAULT '';

ALTER TABLE mail_messages
    ADD COLUMN list_unsubscribe_dkim_ok INTEGER NOT NULL DEFAULT 0 CHECK (list_unsubscribe_dkim_ok IN (0, 1));

ALTER TABLE mail_messages
    ADD COLUMN list_key TEXT NOT NULL DEFAULT '';

ALTER TABLE mail_messages
    ADD COLUMN auto_submitted_kind TEXT NOT NULL DEFAULT 'none'
        CHECK (auto_submitted_kind IN ('none', 'auto_replied', 'auto_generated', 'bulk'));

CREATE TABLE mail_unsubscribes (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    mail_account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    list_key TEXT NOT NULL,
    display_label TEXT NOT NULL DEFAULT '',
    method TEXT NOT NULL CHECK (method IN ('one_click_post', 'mailto', 'manual_web')),
    status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed')),
    unsubscribed_at TEXT NOT NULL DEFAULT '',
    target_url TEXT NOT NULL DEFAULT '',
    outbox_id TEXT NOT NULL DEFAULT '',
    job_id TEXT NOT NULL DEFAULT '',
    last_error TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (workspace_id, mail_account_id, list_key)
);

CREATE INDEX idx_mail_unsubscribes_workspace_updated
    ON mail_unsubscribes (workspace_id, updated_at DESC, id DESC);

CREATE INDEX idx_mail_unsubscribes_outbox
    ON mail_unsubscribes (workspace_id, outbox_id)
    WHERE outbox_id <> '';

-- +goose Down
DROP INDEX IF EXISTS idx_mail_unsubscribes_outbox;
DROP INDEX IF EXISTS idx_mail_unsubscribes_workspace_updated;
DROP TABLE IF EXISTS mail_unsubscribes;
ALTER TABLE mail_messages DROP COLUMN auto_submitted_kind;
ALTER TABLE mail_messages DROP COLUMN list_key;
ALTER TABLE mail_messages DROP COLUMN list_unsubscribe_dkim_ok;
ALTER TABLE mail_messages DROP COLUMN list_unsubscribe_post;

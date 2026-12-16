-- +goose Up
-- Built-in Mail Views: calendar-invite detection flag, dedicated move-resilient
-- view_override_key (leaving message_id_header untouched), materialized
-- mail_view_memberships, FK-less mail_view_overrides surviving external IMAP
-- moves and UIDVALIDITY resets, and per-account mail_views_backfill_state so
-- local backfills never bump mail_accounts.version.

ALTER TABLE mail_messages
    ADD COLUMN has_calendar_invite INTEGER NOT NULL DEFAULT 0 CHECK (has_calendar_invite IN (0, 1));

ALTER TABLE mail_messages
    ADD COLUMN view_override_key TEXT NOT NULL DEFAULT '';

CREATE INDEX idx_mail_messages_account_view_override_key
    ON mail_messages (workspace_id, mail_account_id, view_override_key)
    WHERE view_override_key <> '';

CREATE TABLE mail_view_memberships (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    view_id TEXT NOT NULL,
    message_id TEXT NOT NULL REFERENCES mail_messages(id) ON DELETE CASCADE,
    source TEXT NOT NULL CHECK (source IN ('auto', 'manual_add', 'manual_remove')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, view_id, message_id)
);

CREATE INDEX idx_mail_view_memberships_message
    ON mail_view_memberships (workspace_id, message_id);

CREATE INDEX idx_mail_view_memberships_view_source
    ON mail_view_memberships (workspace_id, view_id, source, message_id);

-- No FK to mail_messages so manual overrides survive external IMAP client moves
-- (new UID / new msg_ ID) and UIDVALIDITY resets.
CREATE TABLE mail_view_overrides (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    mail_account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    view_id TEXT NOT NULL,
    view_override_key TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('manual_add', 'manual_remove')),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, mail_account_id, view_id, view_override_key)
);

CREATE INDEX idx_mail_view_overrides_lookup
    ON mail_view_overrides (workspace_id, mail_account_id, view_override_key);

CREATE INDEX idx_mail_view_overrides_view
    ON mail_view_overrides (workspace_id, view_id);

-- Per-account local backfill cursor/status table (mirroring
-- mail_search_archive_state) so local backfills never bump mail_accounts.version.
CREATE TABLE mail_views_backfill_state (
    mail_account_id TEXT PRIMARY KEY REFERENCES mail_accounts(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed')),
    processed_count INTEGER NOT NULL DEFAULT 0 CHECK (processed_count >= 0),
    cursor_received_at TEXT NOT NULL DEFAULT '',
    cursor_message_id TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT ''
);

CREATE INDEX idx_mail_views_backfill_state_ws
    ON mail_views_backfill_state (workspace_id, status);

-- +goose Down
DROP INDEX IF EXISTS idx_mail_views_backfill_state_ws;
DROP TABLE IF EXISTS mail_views_backfill_state;
DROP INDEX IF EXISTS idx_mail_view_overrides_view;
DROP INDEX IF EXISTS idx_mail_view_overrides_lookup;
DROP TABLE IF EXISTS mail_view_overrides;
DROP INDEX IF EXISTS idx_mail_view_memberships_view_source;
DROP INDEX IF EXISTS idx_mail_view_memberships_message;
DROP TABLE IF EXISTS mail_view_memberships;
DROP INDEX IF EXISTS idx_mail_messages_account_view_override_key;
ALTER TABLE mail_messages DROP COLUMN view_override_key;
ALTER TABLE mail_messages DROP COLUMN has_calendar_invite;

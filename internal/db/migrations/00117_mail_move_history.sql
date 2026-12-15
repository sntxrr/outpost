-- +goose Up
-- User-initiated manual folder moves (Move picker and App Drawer drag-and-drop)
-- used for hybrid Move picker filing suggestions and cross-device Recent
-- folders. Bounded per Mail Account by count and age on insert.
CREATE TABLE mail_move_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    mail_account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    folder_id TEXT NOT NULL REFERENCES mail_folders(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL DEFAULT '',
    sender_address TEXT NOT NULL DEFAULT '',
    sender_domain TEXT NOT NULL DEFAULT '',
    list_id TEXT NOT NULL DEFAULT '',
    normalized_subject TEXT NOT NULL DEFAULT '',
    moved_at TEXT NOT NULL
);

CREATE INDEX idx_mail_move_history_acct_moved
    ON mail_move_history (workspace_id, mail_account_id, moved_at DESC, id DESC);
CREATE INDEX idx_mail_move_history_acct_message
    ON mail_move_history (workspace_id, mail_account_id, message_id);

-- +goose Down
DROP INDEX IF EXISTS idx_mail_move_history_acct_message;
DROP INDEX IF EXISTS idx_mail_move_history_acct_moved;
DROP TABLE IF EXISTS mail_move_history;

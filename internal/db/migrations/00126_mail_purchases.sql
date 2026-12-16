-- +goose Up
-- Purchases Built-in Mail View: persist pre-learning two-track base scores and
-- classification kind on mail_messages, store exact-sender per-Workspace
-- feedback learning in mail_purchase_sender_feedback, and reset any prior
-- mail_views_backfill_state rows so existing pre-#959 accounts run one local
-- zero-IMAP-fetch pass to score Purchases.

ALTER TABLE mail_messages
    ADD COLUMN purchase_base_score INTEGER NOT NULL DEFAULT 0;

ALTER TABLE mail_messages
    ADD COLUMN shipping_base_score INTEGER NOT NULL DEFAULT 0;

ALTER TABLE mail_messages
    ADD COLUMN purchase_kind TEXT NOT NULL DEFAULT 'none' CHECK (purchase_kind IN ('none', 'receipt', 'shipping'));

CREATE TABLE mail_purchase_sender_feedback (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    sender_address TEXT NOT NULL,
    bias_level INTEGER NOT NULL CHECK (bias_level BETWEEN -2 AND 2 AND bias_level <> 0),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, sender_address)
);

-- Supports fast exact-sender lookup inside Purchases override / Undo write transactions.
CREATE INDEX idx_mail_messages_workspace_from_norm
    ON mail_messages(workspace_id, lower(trim(from_address)))
    WHERE is_draft = 0;

-- Trigger a one-time local zero-IMAP-fetch Views backfill for any existing
-- accounts whose pre-#959 backfill already ran before Purchases existed.
UPDATE mail_views_backfill_state
SET status = 'pending',
    processed_count = 0,
    cursor_received_at = '',
    cursor_message_id = '';

-- +goose Down
DROP INDEX IF EXISTS idx_mail_messages_workspace_from_norm;
DROP TABLE IF EXISTS mail_purchase_sender_feedback;
ALTER TABLE mail_messages DROP COLUMN purchase_kind;
ALTER TABLE mail_messages DROP COLUMN shipping_base_score;
ALTER TABLE mail_messages DROP COLUMN purchase_base_score;

-- +goose Up
-- Per-account opt-in full-history mail text search archive setting, monotonic
-- generation counter for race-free stale-write rejection, message-level
-- archived_text marker, and separate progress/cursor/budget/purge coordination
-- state (never bumping mail_accounts.version on background progress updates).

ALTER TABLE mail_accounts
    ADD COLUMN search_all_mail INTEGER NOT NULL DEFAULT 0 CHECK (search_all_mail IN (0, 1));

ALTER TABLE mail_accounts
    ADD COLUMN search_all_mail_generation INTEGER NOT NULL DEFAULT 0 CHECK (search_all_mail_generation >= 0);

-- 0 = none (regular cached, naturally aged-out, or headers-only message),
-- 1 = archived unfetched message (body_fetched was 0 before archive backfill),
-- 2 = archive-fetched text_body for an evicted HTML-only message (body_fetched was 1).
ALTER TABLE mail_messages
    ADD COLUMN archived_text INTEGER NOT NULL DEFAULT 0 CHECK (archived_text IN (0, 1, 2));

-- Partial index so batched opt-out purges and window-widening prefetch scan
-- only archived_text <> 0 rows for the target account in deterministic keyset
-- order and shrink to zero once done.
CREATE INDEX idx_mail_messages_account_archived_text
    ON mail_messages (workspace_id, mail_account_id, id)
    WHERE archived_text <> 0;

-- Separate backfill progress, saved cursor, daily IMAP download byte budget,
-- and purge/re-backfill coordination state per Mail Account. Keeping this out
-- of mail_accounts guarantees background progress updates never bump
-- mail_accounts.version and never trigger 412 Precondition Failed ETag errors
-- on sibling Settings controls.
CREATE TABLE mail_search_archive_state (
    mail_account_id TEXT PRIMARY KEY REFERENCES mail_accounts(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'running', 'paused', 'completed', 'purging')),
    indexed_count INTEGER NOT NULL DEFAULT 0 CHECK (indexed_count >= 0),
    total_count INTEGER NOT NULL DEFAULT 0 CHECK (total_count >= 0),
    cursor_received_at TEXT NOT NULL DEFAULT '',
    cursor_message_id TEXT NOT NULL DEFAULT '',
    daily_bytes_used INTEGER NOT NULL DEFAULT 0 CHECK (daily_bytes_used >= 0),
    daily_budget_day TEXT NOT NULL DEFAULT '',
    purge_generation INTEGER NOT NULL DEFAULT 0 CHECK (purge_generation >= 0),
    pending_rebackfill INTEGER NOT NULL DEFAULT 0 CHECK (pending_rebackfill IN (0, 1)),
    updated_at TEXT NOT NULL DEFAULT ''
);

CREATE INDEX idx_mail_search_archive_state_ws
    ON mail_search_archive_state (workspace_id);

-- +goose Down
DROP INDEX IF EXISTS idx_mail_search_archive_state_ws;
DROP TABLE IF EXISTS mail_search_archive_state;
DROP INDEX IF EXISTS idx_mail_messages_account_archived_text;
ALTER TABLE mail_messages DROP COLUMN archived_text;
ALTER TABLE mail_accounts DROP COLUMN search_all_mail_generation;
ALTER TABLE mail_accounts DROP COLUMN search_all_mail;

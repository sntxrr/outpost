-- +goose Up
-- Durable cursor state for the one-time maintenance backfill that extracts
-- paragraph-aware plain text into mail_messages.text_body for already-stored
-- HTML-only messages whose raw blob still exists on disk. Persisting the
-- (received_at, id) keyset cursor ensures restarts resume cleanly and
-- image-only HTML messages that strip to empty text never loop forever.

CREATE TABLE mail_html_text_backfill_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed')),
    cursor_received_at TEXT NOT NULL DEFAULT '',
    cursor_message_id TEXT NOT NULL DEFAULT '',
    scanned_count INTEGER NOT NULL DEFAULT 0 CHECK (scanned_count >= 0),
    updated_count INTEGER NOT NULL DEFAULT 0 CHECK (updated_count >= 0),
    skipped_missing_blob_count INTEGER NOT NULL DEFAULT 0 CHECK (skipped_missing_blob_count >= 0),
    skipped_empty_text_count INTEGER NOT NULL DEFAULT 0 CHECK (skipped_empty_text_count >= 0),
    updated_at TEXT NOT NULL DEFAULT ''
);

-- Partial index covering only already-fetched HTML-only rows that still have
-- a blank text_body and a blob digest, so cursor-keyset scans stay fast and
-- shrink as rows are backfilled.
CREATE INDEX idx_mail_messages_html_text_backfill
    ON mail_messages (received_at DESC, id DESC)
    WHERE body_fetched = 1
      AND has_html = 1
      AND trim(text_body, ' ' || char(9) || char(10) || char(13)) = ''
      AND raw_blob_sha256 <> '';

-- Seed the singleton row as 'pending' when existing stored HTML-only messages
-- lack extracted text_body; fresh databases start 'completed' with zero work.
INSERT INTO mail_html_text_backfill_state (id, status, updated_at)
VALUES (
    1,
    CASE
        WHEN EXISTS (
            SELECT 1 FROM mail_messages
            WHERE body_fetched = 1
              AND has_html = 1
              AND trim(text_body, ' ' || char(9) || char(10) || char(13)) = ''
              AND raw_blob_sha256 <> ''
        ) THEN 'pending'
        ELSE 'completed'
    END,
    strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')
);

-- +goose Down
DROP INDEX IF EXISTS idx_mail_messages_html_text_backfill;
DROP TABLE IF EXISTS mail_html_text_backfill_state;

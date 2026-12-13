-- name: GetMailHTMLTextBackfillState :one
SELECT id, status, cursor_received_at, cursor_message_id,
       scanned_count, updated_count, skipped_missing_blob_count,
       skipped_empty_text_count, updated_at
FROM mail_html_text_backfill_state
WHERE id = 1;

-- name: UpsertMailHTMLTextBackfillState :exec
INSERT INTO mail_html_text_backfill_state (
    id, status, cursor_received_at, cursor_message_id,
    scanned_count, updated_count, skipped_missing_blob_count,
    skipped_empty_text_count, updated_at
) VALUES (
    1,
    sqlc.arg(status),
    sqlc.arg(cursor_received_at),
    sqlc.arg(cursor_message_id),
    sqlc.arg(scanned_count),
    sqlc.arg(updated_count),
    sqlc.arg(skipped_missing_blob_count),
    sqlc.arg(skipped_empty_text_count),
    sqlc.arg(updated_at)
)
ON CONFLICT (id) DO UPDATE SET
    status = excluded.status,
    cursor_received_at = excluded.cursor_received_at,
    cursor_message_id = excluded.cursor_message_id,
    scanned_count = excluded.scanned_count,
    updated_count = excluded.updated_count,
    skipped_missing_blob_count = excluded.skipped_missing_blob_count,
    skipped_empty_text_count = excluded.skipped_empty_text_count,
    updated_at = excluded.updated_at;

-- name: ListMailHTMLTextBackfillFirstBatch :many
SELECT id, workspace_id, received_at, raw_blob_sha256
FROM mail_messages
WHERE body_fetched = 1
  AND has_html = 1
  AND trim(text_body, ' ' || char(9) || char(10) || char(13)) = ''
  AND raw_blob_sha256 <> ''
ORDER BY received_at DESC, id DESC
LIMIT sqlc.arg(batch_limit);

-- name: ListMailHTMLTextBackfillNextBatch :many
SELECT id, workspace_id, received_at, raw_blob_sha256
FROM mail_messages
WHERE body_fetched = 1
  AND has_html = 1
  AND trim(text_body, ' ' || char(9) || char(10) || char(13)) = ''
  AND raw_blob_sha256 <> ''
  AND (received_at, id) < (CAST(sqlc.arg(cursor_received_at) AS TEXT), CAST(sqlc.arg(cursor_message_id) AS TEXT))
ORDER BY received_at DESC, id DESC
LIMIT sqlc.arg(batch_limit);

-- name: BackfillMailMessageHTMLText :execrows
UPDATE mail_messages
SET text_body = sqlc.arg(text_body),
    snippet = CASE WHEN CAST(sqlc.arg(snippet) AS TEXT) <> '' THEN CAST(sqlc.arg(snippet) AS TEXT) ELSE snippet END,
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND raw_blob_sha256 = sqlc.arg(raw_blob_sha256)
  AND body_fetched = 1
  AND has_html = 1
  AND trim(text_body, ' ' || char(9) || char(10) || char(13)) = '';

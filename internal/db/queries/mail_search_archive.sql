-- Full-history mail text search archive state, progress, cursor, daily byte
-- budget tracking, generation-guarded text writes, and batched opt-out purge.

-- name: GetMailSearchArchiveState :one
SELECT mail_account_id, workspace_id, status, indexed_count, total_count,
       cursor_received_at, cursor_message_id, daily_bytes_used, daily_budget_day,
       purge_generation, pending_rebackfill, updated_at
FROM mail_search_archive_state
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id);

-- name: ListMailSearchArchiveStatesForWorkspace :many
SELECT mail_account_id, workspace_id, status, indexed_count, total_count,
       cursor_received_at, cursor_message_id, daily_bytes_used, daily_budget_day,
       purge_generation, pending_rebackfill, updated_at
FROM mail_search_archive_state
WHERE workspace_id = sqlc.arg(workspace_id);

-- name: ListPurgingMailSearchArchiveStates :many
SELECT mail_account_id, workspace_id
FROM mail_search_archive_state
WHERE status = 'purging'
ORDER BY mail_account_id ASC;

-- name: UpsertMailSearchArchiveState :one
INSERT INTO mail_search_archive_state (
    mail_account_id, workspace_id, status, indexed_count, total_count,
    cursor_received_at, cursor_message_id, daily_bytes_used, daily_budget_day,
    purge_generation, pending_rebackfill, updated_at
) VALUES (
    sqlc.arg(mail_account_id), sqlc.arg(workspace_id), sqlc.arg(status),
    sqlc.arg(indexed_count), sqlc.arg(total_count),
    sqlc.arg(cursor_received_at), sqlc.arg(cursor_message_id),
    sqlc.arg(daily_bytes_used), sqlc.arg(daily_budget_day),
    sqlc.arg(purge_generation), sqlc.arg(pending_rebackfill),
    sqlc.arg(updated_at)
)
ON CONFLICT (mail_account_id) DO UPDATE SET
    status = excluded.status,
    indexed_count = excluded.indexed_count,
    total_count = excluded.total_count,
    cursor_received_at = excluded.cursor_received_at,
    cursor_message_id = excluded.cursor_message_id,
    daily_bytes_used = excluded.daily_bytes_used,
    daily_budget_day = excluded.daily_budget_day,
    purge_generation = excluded.purge_generation,
    pending_rebackfill = excluded.pending_rebackfill,
    updated_at = excluded.updated_at
RETURNING mail_account_id, workspace_id, status, indexed_count, total_count,
    cursor_received_at, cursor_message_id, daily_bytes_used, daily_budget_day,
    purge_generation, pending_rebackfill, updated_at;

-- name: UpdateMailSearchArchiveProgress :execrows
-- Updates backfill progress, saved cursor, and daily download budget without
-- touching mail_accounts (so mail_accounts.version and Settings ETags never
-- change). Guarded by search_all_mail = 1 and matching generation so stale
-- backfill slices cannot overwrite state after turn-off or purge transitions.
UPDATE mail_search_archive_state
SET status = sqlc.arg(status),
    indexed_count = sqlc.arg(indexed_count),
    total_count = sqlc.arg(total_count),
    cursor_received_at = sqlc.arg(cursor_received_at),
    cursor_message_id = sqlc.arg(cursor_message_id),
    daily_bytes_used = sqlc.arg(daily_bytes_used),
    daily_budget_day = sqlc.arg(daily_budget_day),
    updated_at = sqlc.arg(updated_at)
WHERE mail_search_archive_state.workspace_id = sqlc.arg(workspace_id)
  AND mail_search_archive_state.mail_account_id = sqlc.arg(mail_account_id)
  AND mail_search_archive_state.status <> 'purging'
  AND EXISTS (
      SELECT 1 FROM mail_accounts a
      WHERE a.workspace_id = mail_search_archive_state.workspace_id
        AND a.id = mail_search_archive_state.mail_account_id
        AND a.search_all_mail = 1
        AND a.search_all_mail_generation = sqlc.arg(expected_generation)
  );

-- name: CountOtherMailAccountsWithSearchAllMail :one
-- Counts enabled accounts across every Workspace because #819's backfill runs
-- as a single Instance-wide job rotating across all opted-in accounts.
SELECT COUNT(*)
FROM mail_accounts
WHERE search_all_mail = 1
  AND id <> sqlc.arg(exclude_account_id);

-- name: StoreArchivedMailMessageText :execrows
-- Stores archived plain text on a message without touching mail_blobs or disk.
-- Guarded by search_all_mail = 1 and matching search_all_mail_generation so a
-- stale in-flight fetch from an earlier toggle epoch can never write after
-- turn-off (or across ON -> OFF -> ON). Also guarded so it never overwrites a
-- real cached message body.
--
-- For previously unfetched rows (body_fetched = 0), sets archived_text = 1 so
-- opt-out purge resets them back to headers-only. For naturally aged-out
-- HTML-only rows (body_fetched = 1, has_html = 1, blank text_body, evicted
-- blob), fills in text_body while preserving existing snippet/raw_blob_sha256
-- and keeping archived_text = 0 so opt-out purge never damages naturally
-- aged-out mail.
UPDATE mail_messages
SET text_body = sqlc.arg(text_body),
    snippet = CASE
        WHEN mail_messages.body_fetched = 0 OR mail_messages.snippet = '' THEN sqlc.arg(snippet)
        ELSE mail_messages.snippet
    END,
    raw_blob_sha256 = CASE
        WHEN mail_messages.body_fetched = 0 OR mail_messages.raw_blob_sha256 = '' THEN sqlc.arg(raw_blob_sha256)
        ELSE mail_messages.raw_blob_sha256
    END,
    body_fetched = 1,
    archived_text = CASE
        WHEN mail_messages.body_fetched = 0 THEN 1
        ELSE 0
    END,
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE mail_messages.workspace_id = sqlc.arg(workspace_id)
  AND mail_messages.mail_account_id = sqlc.arg(mail_account_id)
  AND mail_messages.id = sqlc.arg(id)
  AND (
      mail_messages.body_fetched = 0
      OR (
          mail_messages.body_fetched = 1
          AND mail_messages.has_html = 1
          AND trim(mail_messages.text_body, ' ' || char(9) || char(10) || char(13)) = ''
          AND NOT EXISTS (
              SELECT 1 FROM mail_blobs b
              WHERE b.workspace_id = mail_messages.workspace_id
                AND b.sha256 = mail_messages.raw_blob_sha256
          )
      )
  )
  AND EXISTS (
      SELECT 1 FROM mail_accounts a
      WHERE a.workspace_id = mail_messages.workspace_id
        AND a.id = mail_messages.mail_account_id
        AND a.search_all_mail = 1
        AND a.search_all_mail_generation = sqlc.arg(expected_generation)
  );

-- name: ListArchivedMailMessageIDsForPurge :many
SELECT id
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND archived_text = 1
ORDER BY id ASC
LIMIT sqlc.arg(batch_limit);

-- name: ClearArchivedMailMessageText :execrows
-- Resets ONLY archived_text = 1 rows back to headers-only, preserving all
-- headers, flags, folders, dates, and threading intact, and never touching
-- naturally aged-out or User-opened mail (archived_text = 0).
UPDATE mail_messages
SET text_body = '',
    snippet = '',
    body_fetched = 0,
    raw_blob_sha256 = '',
    archived_text = 0,
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND id = sqlc.arg(id)
  AND archived_text = 1;

-- name: ClearMailMessageArchivedText :execrows
-- Upgrades an archived_text = 1 message to a regular cached message when its
-- full raw blob is already stored on disk and opened on demand.
UPDATE mail_messages
SET archived_text = 0,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND archived_text = 1;

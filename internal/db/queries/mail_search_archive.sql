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
-- opt-out purge resets them back to headers-only. For evicted HTML-only rows
-- (body_fetched = 1, has_html = 1, blank text_body, evicted blob), fills in
-- text_body while preserving existing snippet/raw_blob_sha256 and sets
-- archived_text = 2 so opt-out purge clears ONLY the archive-fetched text_body
-- and embeddings while keeping original snippet, raw_blob_sha256, and
-- body_fetched = 1 intact.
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
        ELSE 2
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
  AND archived_text <> 0
ORDER BY id ASC
LIMIT sqlc.arg(batch_limit);

-- name: ClearArchivedMailMessageText :execrows
-- Resets archived_text = 1 rows back to headers-only and clears ONLY the
-- archive-fetched text_body for evicted HTML-only rows (archived_text = 2),
-- preserving all headers, flags, folders, dates, and threading intact, and
-- never touching naturally aged-out or User-opened mail (archived_text = 0).
UPDATE mail_messages
SET text_body = '',
    snippet = CASE WHEN archived_text = 1 THEN '' ELSE snippet END,
    body_fetched = CASE WHEN archived_text = 1 THEN 0 ELSE body_fetched END,
    raw_blob_sha256 = CASE WHEN archived_text = 1 THEN '' ELSE raw_blob_sha256 END,
    archived_text = 0,
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND id = sqlc.arg(id)
  AND archived_text <> 0;

-- name: ClearMailMessageArchivedText :execrows
-- Upgrades an archived_text <> 0 message to a regular cached message when its
-- full raw blob is already stored on disk and opened on demand.
UPDATE mail_messages
SET archived_text = 0,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND archived_text <> 0;

-- name: ListMailAccountsForSearchArchiveBackfill :many
-- Lists every active IMAP Mail Account across all Workspaces that has
-- search_all_mail enabled and is currently running or budget-paused (excluding
-- accounts that are purging, completed, paused for reauth, or owned by an
-- inactive User). Ordered deterministically by id for fair rotation.
SELECT
    a.id,
    a.workspace_id,
    a.provider,
    a.imap_host,
    a.imap_port,
    a.imap_security,
    a.imap_username,
    a.credential_cipher,
    a.state,
    a.search_all_mail_generation,
    u.id AS user_id,
    u.status AS user_status,
    CAST(COALESCE(s.status, 'running') AS TEXT) AS archive_status,
    CAST(COALESCE(s.indexed_count, 0) AS INTEGER) AS indexed_count,
    CAST(COALESCE(s.total_count, 0) AS INTEGER) AS total_count,
    CAST(COALESCE(s.cursor_received_at, '') AS TEXT) AS cursor_received_at,
    CAST(COALESCE(s.cursor_message_id, '') AS TEXT) AS cursor_message_id,
    CAST(COALESCE(s.daily_bytes_used, 0) AS INTEGER) AS daily_bytes_used,
    CAST(COALESCE(s.daily_budget_day, '') AS TEXT) AS daily_budget_day,
    CAST(CASE WHEN s.mail_account_id IS NULL THEN 0 ELSE 1 END AS INTEGER) AS has_state
FROM mail_accounts a
JOIN workspaces w ON w.id = a.workspace_id
JOIN users u ON u.id = w.user_id
LEFT JOIN mail_search_archive_state s ON s.mail_account_id = a.id
WHERE a.protocol = 'imap'
  AND a.search_all_mail = 1
  AND u.status = 'active'
  AND a.credential_cipher <> ''
  AND a.state <> 'reauthorization_required'
  AND COALESCE(s.status, 'running') IN ('running', 'paused')
ORDER BY a.id ASC;

-- name: CountPendingMailSearchArchiveBackfillAccounts :one
SELECT COUNT(*)
FROM mail_accounts a
JOIN workspaces w ON w.id = a.workspace_id
JOIN users u ON u.id = w.user_id
LEFT JOIN mail_search_archive_state s ON s.mail_account_id = a.id
WHERE a.protocol = 'imap'
  AND a.search_all_mail = 1
  AND u.status = 'active'
  AND a.credential_cipher <> ''
  AND a.state <> 'reauthorization_required'
  AND COALESCE(s.status, 'running') IN ('running', 'paused');

-- name: InsertMailSearchArchiveStateGuarded :execrows
-- Initializes a missing mail_search_archive_state row for an opted-in account
-- guarded by search_all_mail = 1 and matching generation.
INSERT OR IGNORE INTO mail_search_archive_state (
    mail_account_id, workspace_id, status, indexed_count, total_count,
    cursor_received_at, cursor_message_id, daily_bytes_used, daily_budget_day,
    purge_generation, pending_rebackfill, updated_at
)
SELECT
    a.id, a.workspace_id, sqlc.arg(status), 0, 0,
    '', '', 0, '',
    0, 0, sqlc.arg(updated_at)
FROM mail_accounts a
WHERE a.workspace_id = sqlc.arg(workspace_id)
  AND a.id = sqlc.arg(mail_account_id)
  AND a.search_all_mail = 1
  AND a.search_all_mail_generation = sqlc.arg(expected_generation);

-- name: CountMailMessagesForSearchArchiveBackfillAll :one
-- Counts all messages needing archived text for one account, skipping Trash
-- and Spam folders by default.
SELECT COUNT(*)
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.mail_account_id = sqlc.arg(mail_account_id)
  AND m.uidvalidity = f.uidvalidity
  AND f.selectable = 1
  AND f.role NOT IN ('trash', 'spam')
  AND (
      m.body_fetched = 0
      OR (
          m.body_fetched = 1
          AND m.has_html = 1
          AND trim(m.text_body, ' ' || char(9) || char(10) || char(13)) = ''
          AND NOT EXISTS (
              SELECT 1 FROM mail_blobs b
              WHERE b.workspace_id = m.workspace_id
                AND b.sha256 = m.raw_blob_sha256
          )
      )
  );

-- name: CountMailMessagesForSearchArchiveBackfillAfterCursor :one
-- Counts messages needing archived text for one account strictly after the
-- saved (received_at, id) cursor, skipping Trash and Spam folders by default.
SELECT COUNT(*)
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.mail_account_id = sqlc.arg(mail_account_id)
  AND m.uidvalidity = f.uidvalidity
  AND f.selectable = 1
  AND f.role NOT IN ('trash', 'spam')
  AND (
      m.body_fetched = 0
      OR (
          m.body_fetched = 1
          AND m.has_html = 1
          AND trim(m.text_body, ' ' || char(9) || char(10) || char(13)) = ''
          AND NOT EXISTS (
              SELECT 1 FROM mail_blobs b
              WHERE b.workspace_id = m.workspace_id
                AND b.sha256 = m.raw_blob_sha256
          )
      )
  )
  AND (
      m.received_at < sqlc.arg(cursor_received_at)
      OR (m.received_at = sqlc.arg(cursor_received_at) AND m.id < sqlc.arg(cursor_message_id))
  );

-- name: ListMailMessagesForSearchArchiveBackfillFirstBatch :many
-- Lists the first batch of messages needing archived text for one account in
-- deterministic newest-first (received_at DESC, id DESC) order, covering
-- unfetched messages (including cache-full skipped in-window messages) and
-- evicted HTML-only messages with blank text_body, skipping Trash and Spam.
SELECT
    m.id,
    m.folder_id,
    f.imap_name AS folder_imap_name,
    m.uidvalidity,
    m.uid,
    m.received_at,
    m.message_id_header,
    m.size_bytes,
    m.body_structure_json,
    m.body_fetched,
    m.has_html
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.mail_account_id = sqlc.arg(mail_account_id)
  AND m.uidvalidity = f.uidvalidity
  AND f.selectable = 1
  AND f.role NOT IN ('trash', 'spam')
  AND (
      m.body_fetched = 0
      OR (
          m.body_fetched = 1
          AND m.has_html = 1
          AND trim(m.text_body, ' ' || char(9) || char(10) || char(13)) = ''
          AND NOT EXISTS (
              SELECT 1 FROM mail_blobs b
              WHERE b.workspace_id = m.workspace_id
                AND b.sha256 = m.raw_blob_sha256
          )
      )
  )
ORDER BY m.received_at DESC, m.id DESC
LIMIT sqlc.arg(batch_limit);

-- name: ListMailMessagesForSearchArchiveBackfillNextBatch :many
-- Lists the next batch of messages needing archived text strictly after the
-- saved (received_at, id) cursor without an OR-empty fallback so SQLite can
-- seek directly via the (workspace_id, received_at DESC, id DESC) index.
SELECT
    m.id,
    m.folder_id,
    f.imap_name AS folder_imap_name,
    m.uidvalidity,
    m.uid,
    m.received_at,
    m.message_id_header,
    m.size_bytes,
    m.body_structure_json,
    m.body_fetched,
    m.has_html
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.mail_account_id = sqlc.arg(mail_account_id)
  AND m.uidvalidity = f.uidvalidity
  AND f.selectable = 1
  AND f.role NOT IN ('trash', 'spam')
  AND (
      m.body_fetched = 0
      OR (
          m.body_fetched = 1
          AND m.has_html = 1
          AND trim(m.text_body, ' ' || char(9) || char(10) || char(13)) = ''
          AND NOT EXISTS (
              SELECT 1 FROM mail_blobs b
              WHERE b.workspace_id = m.workspace_id
                AND b.sha256 = m.raw_blob_sha256
          )
      )
  )
  AND (m.received_at, m.id) < (sqlc.arg(cursor_received_at), sqlc.arg(cursor_message_id))
ORDER BY m.received_at DESC, m.id DESC
LIMIT sqlc.arg(batch_limit);

-- name: FindIndexedMailTextByMessageIDAndSize :one
-- Finds an already-indexed copy of the same message within the same Mail
-- Account (such as Gmail All Mail + Inbox/labels) so archive backfill can copy
-- text_body and snippet locally without hitting IMAP.
SELECT text_body, snippet
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND id <> sqlc.arg(exclude_id)
  AND message_id_header <> ''
  AND message_id_header = sqlc.arg(message_id_header)
  AND size_bytes = sqlc.arg(size_bytes)
  AND body_fetched = 1
  AND trim(text_body, ' ' || char(9) || char(10) || char(13)) <> ''
ORDER BY archived_text ASC, id ASC
LIMIT 1;

-- name: CountNewEligibleMailSinceSync :one
-- Counts newly synced headers-only eligible messages inserted after
-- since_created_at (or all when since_created_at is empty) so sync can wake
-- a completed backfill without re-triggering on previously skipped rows.
SELECT COUNT(*)
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.mail_account_id = sqlc.arg(mail_account_id)
  AND m.uidvalidity = f.uidvalidity
  AND f.selectable = 1
  AND f.role NOT IN ('trash', 'spam')
  AND m.body_fetched = 0
  AND m.size_bytes <= sqlc.arg(max_size_bytes)
  AND m.created_at > sqlc.arg(since_created_at);

-- name: CountNewEligibleMailAboveCursorSinceSync :one
-- Counts newly synced headers-only eligible messages inserted after
-- since_created_at whose (received_at, id) landed above the active cursor
-- (for example cache-full new arrivals or newly discovered folders mid-run).
SELECT COUNT(*)
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.mail_account_id = sqlc.arg(mail_account_id)
  AND m.uidvalidity = f.uidvalidity
  AND f.selectable = 1
  AND f.role NOT IN ('trash', 'spam')
  AND m.body_fetched = 0
  AND m.size_bytes <= sqlc.arg(max_size_bytes)
  AND m.created_at > sqlc.arg(since_created_at)
  AND (m.received_at, m.id) >= (sqlc.arg(cursor_received_at), sqlc.arg(cursor_message_id));

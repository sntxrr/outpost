-- Local copies of IMAP mail: the per-account window of prefetched bodies,
-- on-demand body downloads, and the per-Workspace blob cache limit.

-- name: GetMailBlob :one
SELECT *
FROM mail_blobs
WHERE workspace_id = sqlc.arg(workspace_id) AND sha256 = sqlc.arg(sha256);

-- name: SumUnpinnedMailBlobBytes :one
SELECT CAST(coalesce(sum(compressed_bytes), 0) AS INTEGER) AS total
FROM mail_blobs
WHERE workspace_id = sqlc.arg(workspace_id) AND pinned = 0;

-- name: ListEvictableMailBlobs :many
SELECT sha256, compressed_bytes, last_accessed_at
FROM mail_blobs
WHERE workspace_id = sqlc.arg(workspace_id) AND pinned = 0
ORDER BY last_accessed_at ASC, created_at ASC, sha256 ASC
LIMIT sqlc.arg(page_size) OFFSET sqlc.arg(page_offset);

-- name: DeleteUnpinnedMailBlob :execrows
-- Removes a blob eviction picked, unless it was pinned or read since.
DELETE FROM mail_blobs
WHERE workspace_id = sqlc.arg(workspace_id) AND sha256 = sqlc.arg(sha256) AND pinned = 0
  AND last_accessed_at <= sqlc.arg(listed_accessed_at);

-- name: ListMailBlobDigests :many
SELECT sha256
FROM mail_blobs
WHERE workspace_id = sqlc.arg(workspace_id);

-- name: ListMailBlobsOutsideWindow :many
-- Unpinned blobs that only an account's mail from before its local-copy
-- window points at, and that nobody has opened lately. A blob another
-- account or newer mail still uses is kept.
SELECT DISTINCT b.sha256, b.last_accessed_at
FROM mail_messages m
JOIN mail_blobs b ON b.workspace_id = m.workspace_id AND b.sha256 = m.raw_blob_sha256
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.mail_account_id = sqlc.arg(mail_account_id)
  AND m.body_fetched = 1
  AND m.received_at < sqlc.arg(received_before)
  AND b.pinned = 0
  AND b.last_accessed_at < sqlc.arg(accessed_before)
  AND NOT EXISTS (
    SELECT 1 FROM mail_messages o
    WHERE o.workspace_id = m.workspace_id
      AND o.raw_blob_sha256 = m.raw_blob_sha256
      AND (o.mail_account_id <> m.mail_account_id OR o.received_at >= sqlc.arg(received_before))
  )
LIMIT sqlc.arg(page_size);

-- name: SetMailBlobPinned :execrows
UPDATE mail_blobs
SET pinned = sqlc.arg(pinned)
WHERE workspace_id = sqlc.arg(workspace_id) AND sha256 = sqlc.arg(sha256);

-- name: ListMailMessagesNeedingBody :many
-- The newest messages of an account, inside its local-copy window, whose
-- full raw body has not been downloaded yet (including archived_text <> 0 rows
-- covered after widening local_copy_window). Split into two disjoint indexed
-- branches (body_fetched = 0 via idx_mail_messages_account_body and
-- archived_text <> 0 via partial idx_mail_messages_account_archived_text) so
-- SQLite avoids an unindexed OR scan. Evicted non-archived bodies keep
-- body_fetched = 1 and archived_text = 0 and download again only when opened.
SELECT id, folder_id, folder_imap_name, uidvalidity, uid, received_at
FROM (
    SELECT m.id, m.folder_id, f.imap_name AS folder_imap_name, m.uidvalidity, m.uid, m.received_at
    FROM mail_messages m
    JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
    WHERE m.workspace_id = sqlc.arg(workspace_id)
      AND m.mail_account_id = sqlc.arg(mail_account_id)
      AND m.body_fetched = 0
      AND m.received_at >= sqlc.arg(received_since)
      AND m.size_bytes <= sqlc.arg(max_size_bytes)
      AND m.uidvalidity = f.uidvalidity
      AND f.selectable = 1
    ORDER BY m.received_at DESC, m.id DESC
    LIMIT sqlc.arg(page_size)
)
UNION ALL
SELECT id, folder_id, folder_imap_name, uidvalidity, uid, received_at
FROM (
    SELECT m.id, m.folder_id, f.imap_name AS folder_imap_name, m.uidvalidity, m.uid, m.received_at
    FROM mail_messages m
    JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
    WHERE m.workspace_id = sqlc.arg(workspace_id)
      AND m.mail_account_id = sqlc.arg(mail_account_id)
      AND m.body_fetched = 1
      AND m.archived_text <> 0
      AND m.received_at >= sqlc.arg(received_since)
      AND m.size_bytes <= sqlc.arg(max_size_bytes)
      AND m.uidvalidity = f.uidvalidity
      AND f.selectable = 1
    ORDER BY m.received_at DESC, m.id DESC
    LIMIT sqlc.arg(page_size)
)
ORDER BY received_at DESC, id DESC
LIMIT sqlc.arg(page_size);

-- name: SetMailMessageBody :execrows
-- Stores a downloaded body on a message, unless the message was replaced
-- (a new UIDVALIDITY) while the body was downloading. Clears archived_text
-- because the message now has a real cached raw copy.
UPDATE mail_messages
SET snippet = sqlc.arg(snippet),
    text_body = sqlc.arg(text_body),
    has_html = sqlc.arg(has_html),
    has_attachments = sqlc.arg(has_attachments),
    attachments_json = sqlc.arg(attachments_json),
    raw_blob_sha256 = sqlc.arg(raw_blob_sha256),
    auth_dmarc_pass = CASE WHEN mail_messages.auth_dmarc_pass = 0 THEN sqlc.arg(auth_dmarc_pass) ELSE mail_messages.auth_dmarc_pass END,
    auth_bimi_selector = CASE WHEN mail_messages.auth_bimi_selector = '' THEN sqlc.arg(auth_bimi_selector) ELSE mail_messages.auth_bimi_selector END,
    auth_sender_verified = CASE WHEN mail_messages.auth_sender_verified = 0 THEN sqlc.arg(auth_sender_verified) ELSE mail_messages.auth_sender_verified END,
    list_id = CASE WHEN mail_messages.list_id = '' THEN sqlc.arg(list_id) ELSE mail_messages.list_id END,
    list_unsubscribe = CASE WHEN mail_messages.list_unsubscribe = '' OR mail_messages.list_key = '' THEN sqlc.arg(list_unsubscribe) ELSE mail_messages.list_unsubscribe END,
    list_unsubscribe_post = CASE WHEN mail_messages.list_unsubscribe_post = '' OR mail_messages.list_key = '' THEN sqlc.arg(list_unsubscribe_post) ELSE mail_messages.list_unsubscribe_post END,
    list_unsubscribe_dkim_ok = CASE WHEN mail_messages.list_key = '' THEN sqlc.arg(list_unsubscribe_dkim_ok) ELSE mail_messages.list_unsubscribe_dkim_ok END,
    list_key = CASE WHEN mail_messages.list_key = '' THEN sqlc.arg(list_key) ELSE mail_messages.list_key END,
    auto_submitted_kind = CASE WHEN mail_messages.auto_submitted_kind = 'none' OR mail_messages.list_key = '' THEN COALESCE(NULLIF(sqlc.arg(auto_submitted_kind), ''), 'none') ELSE mail_messages.auto_submitted_kind END,
    has_calendar_invite = CASE WHEN mail_messages.has_calendar_invite = 0 THEN sqlc.arg(has_calendar_invite) ELSE mail_messages.has_calendar_invite END,
    purchase_base_score = sqlc.arg(purchase_base_score),
    shipping_base_score = sqlc.arg(shipping_base_score),
    purchase_kind = COALESCE(NULLIF(sqlc.arg(purchase_kind), ''), 'none'),
    body_fetched = 1,
    archived_text = 0,
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND uidvalidity = sqlc.arg(uidvalidity)
  AND uid = sqlc.arg(uid);

-- name: FindMailMessageIDByHeaderMatch :one
-- Hands a message's ID on across a UIDVALIDITY change when only its headers
-- were downloaded, matching on Message-ID and size instead of the body. With
-- only_headers_only set it matches only old rows that never stored a body,
-- for a new copy that has one.
SELECT id
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND folder_id = sqlc.arg(folder_id)
  AND message_id_header <> ''
  AND message_id_header = sqlc.arg(message_id_header)
  AND size_bytes = sqlc.arg(size_bytes)
  AND uidvalidity <> sqlc.arg(uidvalidity)
  AND (CAST(sqlc.arg(only_headers_only) AS INTEGER) = 0 OR raw_blob_sha256 = '')
LIMIT 1;

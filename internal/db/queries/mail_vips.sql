-- Mail-only VIP senders (mail_vips) and live VIP Mail View queries.

-- name: ListMailVIPRowsWithContacts :many
SELECT
    v.id,
    v.workspace_id,
    v.contact_id,
    v.email_address,
    v.created_at,
    c.id AS active_contact_id,
    c.card AS contact_card,
    c.first_name AS contact_first_name,
    c.last_name AS contact_last_name,
    c.organization AS contact_organization,
    b.name AS address_book_name
FROM mail_vips v
LEFT JOIN contacts c ON c.id = v.contact_id AND c.workspace_id = v.workspace_id
LEFT JOIN address_books b ON b.id = c.address_book_id AND b.workspace_id = c.workspace_id
WHERE v.workspace_id = sqlc.arg(workspace_id)
ORDER BY v.created_at DESC, v.id DESC;

-- name: GetMailVIPRowWithContact :one
SELECT
    v.id,
    v.workspace_id,
    v.contact_id,
    v.email_address,
    v.created_at,
    c.id AS active_contact_id,
    c.card AS contact_card,
    c.first_name AS contact_first_name,
    c.last_name AS contact_last_name,
    c.organization AS contact_organization,
    b.name AS address_book_name
FROM mail_vips v
LEFT JOIN contacts c ON c.id = v.contact_id AND c.workspace_id = v.workspace_id
LEFT JOIN address_books b ON b.id = c.address_book_id AND b.workspace_id = c.workspace_id
WHERE v.workspace_id = sqlc.arg(workspace_id)
  AND v.id = sqlc.arg(id);

-- name: InsertMailVIP :exec
INSERT INTO mail_vips (
    id, workspace_id, contact_id, email_address, created_at
) VALUES (
    sqlc.arg(id), sqlc.arg(workspace_id), sqlc.arg(contact_id), sqlc.arg(email_address), sqlc.arg(created_at)
);

-- name: DeleteMailVIP :execrows
DELETE FROM mail_vips
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id);

-- name: RepointMailVIPContact :exec
UPDATE mail_vips
SET contact_id = sqlc.arg(new_contact_id)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND contact_id = sqlc.arg(old_contact_id);

-- name: HasMailVIPForContact :one
SELECT EXISTS(
    SELECT 1
    FROM mail_vips
    WHERE workspace_id = sqlc.arg(workspace_id)
      AND contact_id = sqlc.arg(contact_id)
) AS has_vip;

-- name: DeleteMailVIPByContact :exec
DELETE FROM mail_vips
WHERE workspace_id = sqlc.arg(workspace_id)
  AND contact_id = sqlc.arg(contact_id);

-- name: CountUnreadVIPMail :one
SELECT
    CAST(COUNT(DISTINCT m.id) AS INTEGER) AS unread_messages,
    CAST(COUNT(DISTINCT CASE WHEN m.thread_id <> '' THEN m.thread_id ELSE m.id END) AS INTEGER) AS unread_conversations
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.is_read = 0
  AND m.is_draft = 0
  AND m.from_address <> ''
  AND f.role NOT IN ('trash', 'spam', 'drafts', 'sent')
  AND lower(trim(m.from_address)) IN (SELECT value FROM json_each(CAST(sqlc.arg(vip_emails_json) AS TEXT)));

-- name: ListVIPMailMessagesBefore :many
SELECT m.*
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND (sqlc.arg(account_id) = '' OR m.mail_account_id = sqlc.arg(account_id))
  AND m.is_draft = 0
  AND m.from_address <> ''
  AND f.role NOT IN ('trash', 'spam', 'drafts', 'sent')
  AND lower(trim(m.from_address)) IN (SELECT value FROM json_each(CAST(sqlc.arg(vip_emails_json) AS TEXT)))
  AND (CAST(sqlc.arg(only_unread) AS INTEGER) = 0 OR m.is_read = 0)
  AND (CAST(sqlc.arg(only_starred) AS INTEGER) = 0 OR m.is_flagged = 1)
  AND (CAST(sqlc.arg(only_has_attachment) AS INTEGER) = 0 OR m.has_attachments = 1)
  AND (m.sort_at, m.id) < (sqlc.arg(before_sort_at), sqlc.arg(before_id))
ORDER BY m.sort_at DESC, m.id DESC
LIMIT sqlc.arg(page_size);

-- name: ListVIPMailConversationHeadsBefore :many
SELECT m.*
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND (sqlc.arg(account_id) = '' OR m.mail_account_id = sqlc.arg(account_id))
  AND m.is_draft = 0
  AND m.from_address <> ''
  AND f.role NOT IN ('trash', 'spam', 'drafts', 'sent')
  AND lower(trim(m.from_address)) IN (SELECT value FROM json_each(CAST(sqlc.arg(vip_emails_json) AS TEXT)))
  AND (CAST(sqlc.arg(only_unread) AS INTEGER) = 0 OR m.is_read = 0)
  AND (CAST(sqlc.arg(only_starred) AS INTEGER) = 0 OR m.is_flagged = 1)
  AND (CAST(sqlc.arg(only_has_attachment) AS INTEGER) = 0 OR m.has_attachments = 1)
  AND (m.sort_at, m.id) < (sqlc.arg(before_sort_at), sqlc.arg(before_id))
  AND NOT EXISTS (
      SELECT 1
      FROM mail_messages n
      JOIN mail_folders nf ON nf.id = n.folder_id AND nf.workspace_id = n.workspace_id
      WHERE n.workspace_id = m.workspace_id
        AND m.thread_id <> ''
        AND n.thread_id = m.thread_id
        AND (sqlc.arg(account_id) = '' OR n.mail_account_id = sqlc.arg(account_id))
        AND n.is_draft = 0
        AND n.from_address <> ''
        AND nf.role NOT IN ('trash', 'spam', 'drafts', 'sent')
        AND lower(trim(n.from_address)) IN (SELECT value FROM json_each(CAST(sqlc.arg(vip_emails_json) AS TEXT)))
        AND (CAST(sqlc.arg(only_unread) AS INTEGER) = 0 OR n.is_read = 0)
        AND (CAST(sqlc.arg(only_starred) AS INTEGER) = 0 OR n.is_flagged = 1)
        AND (CAST(sqlc.arg(only_has_attachment) AS INTEGER) = 0 OR n.has_attachments = 1)
        AND (n.sort_at, n.id) > (m.sort_at, m.id)
  )
ORDER BY m.sort_at DESC, m.id DESC
LIMIT sqlc.arg(page_size);

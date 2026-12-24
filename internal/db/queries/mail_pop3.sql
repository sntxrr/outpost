-- POP3 Mail Accounts: local folders, the record of downloaded messages, and
-- server retention.

-- name: CreateLocalMailFolder :one
-- A folder that exists only in Outpost, for a POP3 account. Its messages
-- use UIDVALIDITY 1 and UIDs Outpost hands out (NextLocalMailUID).
INSERT INTO mail_folders (
    id, workspace_id, mail_account_id, imap_name, display_name, delimiter, role,
    detected_role, selectable, uidvalidity, created_at, updated_at
) VALUES (
    sqlc.arg(id), sqlc.arg(workspace_id), sqlc.arg(mail_account_id), sqlc.arg(imap_name),
    sqlc.arg(display_name), '/', sqlc.arg(role), sqlc.arg(role), 1, 1,
    sqlc.arg(created_at), sqlc.arg(updated_at)
)
ON CONFLICT(mail_account_id, imap_name) DO NOTHING
RETURNING *;

-- name: NextLocalMailUID :one
-- The next UID for a message filed into a local folder. It is above every
-- UID a draft still names in that folder too, so a message opened in the
-- composer (its row gone, its UID kept on the draft) never has its UID
-- handed to another message.
SELECT CAST(MAX(
    (SELECT COALESCE(MAX(m.uid), 0)
     FROM mail_messages m
     WHERE m.workspace_id = sqlc.arg(workspace_id)
       AND m.folder_id = sqlc.arg(folder_id)
       AND m.uidvalidity = 1),
    (SELECT COALESCE(MAX(d.remote_uid), 0)
     FROM mail_drafts d
     JOIN mail_folders f
       ON f.workspace_id = d.workspace_id
      AND f.mail_account_id = d.remote_account_id
      AND f.imap_name = d.remote_folder_name
     WHERE f.workspace_id = sqlc.arg(workspace_id)
       AND f.id = sqlc.arg(folder_id)
       AND d.remote_uidvalidity = 1)
) + 1 AS INTEGER) AS next_uid;

-- name: ListMailPOP3Seen :many
SELECT *
FROM mail_pop3_seen
WHERE workspace_id = sqlc.arg(workspace_id) AND mail_account_id = sqlc.arg(mail_account_id)
ORDER BY id ASC;

-- name: GetMailPOP3Seen :one
SELECT *
FROM mail_pop3_seen
WHERE workspace_id = sqlc.arg(workspace_id) AND mail_account_id = sqlc.arg(mail_account_id)
  AND id = sqlc.arg(id);

-- name: GetMailPOP3SeenByUIDL :one
SELECT *
FROM mail_pop3_seen
WHERE workspace_id = sqlc.arg(workspace_id) AND mail_account_id = sqlc.arg(mail_account_id)
  AND uidl = sqlc.arg(uidl) AND uidl <> '';

-- name: ListMailPOP3SeenByFingerprint :many
-- Records that share a fingerprint, oldest first, capped: a sync matches a
-- server message to at most one of them.
SELECT *
FROM mail_pop3_seen
WHERE workspace_id = sqlc.arg(workspace_id) AND mail_account_id = sqlc.arg(mail_account_id)
  AND fingerprint = sqlc.arg(fingerprint)
ORDER BY id ASC
LIMIT 64;

-- name: InsertMailPOP3Seen :one
INSERT INTO mail_pop3_seen (
    workspace_id, mail_account_id, uidl, fingerprint, mail_message_id, downloaded_at, delete_requested
) VALUES (
    sqlc.arg(workspace_id), sqlc.arg(mail_account_id), sqlc.arg(uidl), sqlc.arg(fingerprint),
    sqlc.arg(mail_message_id), sqlc.arg(downloaded_at), sqlc.arg(delete_requested)
)
RETURNING id;

-- name: MarkMailPOP3ServerDeleted :exec
-- Records that a session which sent DELE for these rows ended with QUIT.
UPDATE mail_pop3_seen
SET server_deleted_at = sqlc.arg(server_deleted_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND id IN (sqlc.slice(ids));

-- name: ForgetMailPOP3Message :exec
-- The User deleted the local message for good. The row stays, so the message
-- never downloads again; request_delete asks the next session to DELE it.
UPDATE mail_pop3_seen
SET mail_message_id = '',
    delete_requested = CASE WHEN CAST(sqlc.arg(request_delete) AS INTEGER) = 1 THEN 1 ELSE delete_requested END
WHERE workspace_id = sqlc.arg(workspace_id) AND mail_message_id = sqlc.arg(mail_message_id);

-- name: UpdateMailAccountPOP3Retention :one
UPDATE mail_accounts
SET pop3_retention = sqlc.arg(pop3_retention),
    pop3_retention_days = sqlc.arg(pop3_retention_days),
    pop3_delete_on_empty_trash = sqlc.arg(pop3_delete_on_empty_trash),
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) AND protocol = 'pop3'
RETURNING *;

-- name: CountMailBlobReferences :one
-- How many messages still point at a blob, so a POP3 blob is unpinned only
-- when its last message is gone.
SELECT COUNT(*)
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id) AND raw_blob_sha256 = sqlc.arg(sha256);

-- name: RekeyMailPOP3Seen :exec
-- A message seen before turned up under a new UIDL: the record follows it.
UPDATE mail_pop3_seen
SET uidl = sqlc.arg(uidl), server_deleted_at = ''
WHERE workspace_id = sqlc.arg(workspace_id) AND mail_account_id = sqlc.arg(mail_account_id)
  AND id = sqlc.arg(id);

-- name: ListPOP3TrashSpamUsageForWorkspace :many
-- Combined local Trash + Spam storage (SUM(size_bytes) across RoleTrash and
-- RoleSpam) for every POP3 Mail Account in a Workspace. Accounts with no
-- messages in Trash or Spam still return a row with 0 bytes.
SELECT
    a.id AS mail_account_id,
    CAST(COALESCE(SUM(CASE WHEN f.role = 'trash' AND m.size_bytes > 0 THEN m.size_bytes ELSE 0 END), 0) AS INTEGER) AS trash_bytes,
    CAST(COALESCE(SUM(CASE WHEN f.role = 'spam' AND m.size_bytes > 0 THEN m.size_bytes ELSE 0 END), 0) AS INTEGER) AS spam_bytes,
    CAST(COALESCE(SUM(CASE WHEN m.size_bytes > 0 THEN m.size_bytes ELSE 0 END), 0) AS INTEGER) AS used_bytes
FROM mail_accounts a
LEFT JOIN mail_folders f
  ON f.workspace_id = a.workspace_id
 AND f.mail_account_id = a.id
 AND f.role IN ('trash', 'spam')
LEFT JOIN mail_messages m
  ON m.workspace_id = f.workspace_id
 AND m.folder_id = f.id
WHERE a.workspace_id = sqlc.arg(workspace_id)
  AND a.protocol = 'pop3'
GROUP BY a.id;

-- name: GetPOP3TrashSpamUsageForAccount :one
-- Combined local Trash + Spam storage for one POP3 Mail Account in a Workspace.
-- Returns no rows when the account does not exist or is not a POP3 account.
SELECT
    a.id AS mail_account_id,
    CAST(COALESCE(SUM(CASE WHEN f.role = 'trash' AND m.size_bytes > 0 THEN m.size_bytes ELSE 0 END), 0) AS INTEGER) AS trash_bytes,
    CAST(COALESCE(SUM(CASE WHEN f.role = 'spam' AND m.size_bytes > 0 THEN m.size_bytes ELSE 0 END), 0) AS INTEGER) AS spam_bytes,
    CAST(COALESCE(SUM(CASE WHEN m.size_bytes > 0 THEN m.size_bytes ELSE 0 END), 0) AS INTEGER) AS used_bytes
FROM mail_accounts a
LEFT JOIN mail_folders f
  ON f.workspace_id = a.workspace_id
 AND f.mail_account_id = a.id
 AND f.role IN ('trash', 'spam')
LEFT JOIN mail_messages m
  ON m.workspace_id = f.workspace_id
 AND m.folder_id = f.id
WHERE a.workspace_id = sqlc.arg(workspace_id)
  AND a.id = sqlc.arg(mail_account_id)
  AND a.protocol = 'pop3'
GROUP BY a.id;

-- name: InsertMailMoveHistory :one
-- Records a user-initiated manual folder move (Move picker or App Drawer
-- drag-and-drop) for hybrid filing suggestions and cross-device Recent folders.
INSERT INTO mail_move_history (
    workspace_id,
    mail_account_id,
    folder_id,
    message_id,
    sender_address,
    sender_domain,
    list_id,
    normalized_subject,
    moved_at
) VALUES (
    sqlc.arg(workspace_id),
    sqlc.arg(mail_account_id),
    sqlc.arg(folder_id),
    sqlc.arg(message_id),
    sqlc.arg(sender_address),
    sqlc.arg(sender_domain),
    sqlc.arg(list_id),
    sqlc.arg(normalized_subject),
    sqlc.arg(moved_at)
)
RETURNING id;

-- name: DeleteMailMoveHistoryByIDsForMessages :exec
-- Deletes specific manual move history rows when the User clicks Undo.
DELETE FROM mail_move_history
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id IN (sqlc.slice(ids))
  AND message_id IN (sqlc.slice(message_ids));

-- name: DeleteMailMoveHistoryByIDs :exec
-- Deletes specific move history rows in a Workspace (used when a queued IMAP
-- move rolls back after permanent server failure).
DELETE FROM mail_move_history
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id IN (sqlc.slice(ids));

-- name: PruneMailMoveHistoryByAge :exec
-- Removes manual move history older than cutoff for one Mail Account.
DELETE FROM mail_move_history
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND moved_at < sqlc.arg(cutoff);

-- name: PruneMailMoveHistoryByCount :exec
-- Keeps at most max_rows newest manual move history entries per Mail Account.
DELETE FROM mail_move_history
WHERE mail_move_history.workspace_id = sqlc.arg(workspace_id)
  AND mail_move_history.mail_account_id = sqlc.arg(mail_account_id)
  AND mail_move_history.id NOT IN (
      SELECT h.id
      FROM mail_move_history h
      WHERE h.workspace_id = sqlc.arg(workspace_id)
        AND h.mail_account_id = sqlc.arg(mail_account_id)
      ORDER BY h.moved_at DESC, h.id DESC
      LIMIT sqlc.arg(max_rows)
  );

-- name: ListMailMoveHistoryForAccount :many
-- Lists bounded manual move history for one Mail Account, newest first, joined
-- with each destination folder's current role and selectable flag.
SELECT
    h.id,
    h.folder_id,
    h.message_id,
    h.sender_address,
    h.sender_domain,
    h.list_id,
    h.normalized_subject,
    h.moved_at,
    f.role AS folder_role,
    f.selectable AS folder_selectable
FROM mail_move_history h
JOIN mail_folders f ON f.id = h.folder_id AND f.workspace_id = h.workspace_id
WHERE h.workspace_id = sqlc.arg(workspace_id)
  AND h.mail_account_id = sqlc.arg(mail_account_id)
ORDER BY h.moved_at DESC, h.id DESC;

-- name: ListMailSuggestionMessagesByIDs :many
-- Loads the fields needed for Move picker suggestions for named messages in one
-- Mail Account.
SELECT
    id,
    folder_id,
    subject,
    from_address,
    list_id,
    received_at
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND id IN (sqlc.slice(ids));

-- name: ListMailSuggestionMessagesByThreads :many
-- Loads the messages belonging to named conversations in one Mail Account,
-- newest first, with each message's folder role and draft flag so one
-- representative row can be picked per conversation.
SELECT
    m.id,
    m.thread_id,
    m.folder_id,
    f.role AS folder_role,
    m.is_draft,
    m.subject,
    m.from_address,
    m.list_id,
    m.received_at
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.mail_account_id = sqlc.arg(mail_account_id)
  AND m.thread_id IN (sqlc.slice(thread_ids))
ORDER BY m.received_at DESC, m.id DESC;

-- name: ListMailMessagesForSuggestionFolder :many
-- Loads up to max_rows newest non-draft messages in one custom folder for
-- zero cold-start Move picker suggestions via idx_mail_messages_folder_received.
SELECT
    folder_id,
    subject,
    from_address,
    list_id,
    received_at
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND folder_id = sqlc.arg(folder_id)
  AND is_draft = 0
ORDER BY received_at DESC, id DESC
LIMIT sqlc.arg(max_rows);

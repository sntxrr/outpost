-- name: ListTaskWaitingOnByTask :many
SELECT *
FROM task_waiting_on
WHERE workspace_id = ? AND task_id = ?
ORDER BY position ASC, created_at ASC, kind ASC, target_id ASC;

-- name: ListTaskWaitingOnByTaskIDs :many
SELECT w.*
FROM task_waiting_on w
WHERE w.workspace_id = sqlc.arg(workspace_id)
  AND w.task_id IN (SELECT value FROM json_each(sqlc.arg(task_ids_json)))
ORDER BY w.task_id ASC, w.position ASC, w.created_at ASC, w.kind ASC, w.target_id ASC;

-- name: ListWorkspaceTaskWaitingEdges :many
SELECT task_id, target_id
FROM task_waiting_on
WHERE workspace_id = ? AND kind = 'task';

-- name: ListTaskIDsWaitingOnTask :many
SELECT DISTINCT task_id
FROM task_waiting_on
WHERE workspace_id = ? AND kind = 'task' AND target_id = ?
ORDER BY task_id ASC;

-- name: ListTaskIDsWaitingOnContact :many
SELECT DISTINCT task_id
FROM task_waiting_on
WHERE workspace_id = ? AND kind = 'contact' AND target_id = ?
ORDER BY task_id ASC;

-- name: UpdateTaskWaitingOnLabelByTarget :execrows
UPDATE task_waiting_on
SET last_known_label = ?,
    updated_at = ?
WHERE workspace_id = ? AND kind = ? AND target_id = ?;

-- name: UpdateTaskWaitingOnLabelIfChanged :many
UPDATE task_waiting_on
SET last_known_label = sqlc.arg(new_label),
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND kind = sqlc.arg(kind)
  AND target_id = sqlc.arg(target_id)
  AND last_known_label != sqlc.arg(new_label)
RETURNING task_id;

-- name: DeleteDuplicateContactWaitingOnMerge :execrows
DELETE FROM task_waiting_on
WHERE task_waiting_on.workspace_id = sqlc.arg(workspace_id)
  AND task_waiting_on.kind = 'contact'
  AND task_waiting_on.target_id = sqlc.arg(duplicate_id)
  AND task_waiting_on.task_id IN (
      SELECT existing.task_id
      FROM task_waiting_on existing
      WHERE existing.workspace_id = sqlc.arg(workspace_id)
        AND existing.kind = 'contact'
        AND existing.target_id = sqlc.arg(survivor_id)
  );

-- name: RebindContactWaitingOnMerge :execrows
UPDATE task_waiting_on
SET target_id = sqlc.arg(survivor_id),
    last_known_label = CASE
        WHEN sqlc.arg(survivor_label) != '' THEN sqlc.arg(survivor_label)
        ELSE last_known_label
    END,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND kind = 'contact'
  AND target_id = sqlc.arg(duplicate_id);

-- name: ListTasksWaitingOnContact :many
SELECT DISTINCT t.*
FROM task_waiting_on w
JOIN tasks t ON t.id = w.task_id AND t.workspace_id = w.workspace_id
WHERE w.workspace_id = ?
  AND w.kind = 'contact'
  AND w.target_id = ?
  AND t.archived_at IS NULL
  AND t.deleted_at IS NULL
ORDER BY (t.completed_at IS NOT NULL) ASC, t.updated_at DESC, t.id ASC;

-- name: ListTasksWaitingOnEmail :many
SELECT t.*
FROM tasks t
WHERE t.workspace_id = sqlc.arg(workspace_id)
  AND t.archived_at IS NULL
  AND t.deleted_at IS NULL
  AND t.id IN (
      SELECT w.task_id
      FROM task_waiting_on w
      WHERE w.workspace_id = sqlc.arg(workspace_id)
        AND w.kind = 'email'
        AND w.target_id = sqlc.arg(target_id)
      UNION
      SELECT w.task_id
      FROM task_waiting_on w
      WHERE w.workspace_id = sqlc.arg(workspace_id)
        AND w.kind = 'email'
        AND w.mail_message_id_header <> ''
        AND w.mail_message_id_header = sqlc.arg(mail_message_id_header)
  )
ORDER BY (t.completed_at IS NOT NULL) ASC, t.updated_at DESC, t.id ASC;

-- name: InsertTaskWaitingOn :exec
INSERT INTO task_waiting_on (
    workspace_id,
    task_id,
    kind,
    target_id,
    position,
    last_known_label,
    mail_message_id_header,
    mail_account_id,
    created_at,
    updated_at
) VALUES (
    ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
);

-- name: DeleteTaskWaitingOnByTask :exec
DELETE FROM task_waiting_on
WHERE workspace_id = ? AND task_id = ?;

-- name: DeleteTaskWaitingOnOne :execrows
DELETE FROM task_waiting_on
WHERE workspace_id = ? AND task_id = ? AND kind = ? AND target_id = ?;

-- name: DeleteTaskWaitingOnByTarget :execrows
DELETE FROM task_waiting_on
WHERE workspace_id = ? AND kind = ? AND target_id = ?;

-- name: ListTasksByIDsInWorkspace :many
SELECT t.*
FROM tasks t
WHERE t.workspace_id = sqlc.arg(workspace_id)
  AND t.id IN (SELECT value FROM json_each(sqlc.arg(task_ids_json)));

-- name: ListContactsByIDsInWorkspace :many
SELECT id, first_name, last_name, organization, card
FROM contacts
WHERE contacts.workspace_id = sqlc.arg(workspace_id)
  AND contacts.id IN (SELECT value FROM json_each(sqlc.arg(contact_ids_json)));

-- name: ListWaitingMailMessagesByIDsInWorkspace :many
SELECT m.id,
       m.mail_account_id,
       m.folder_id,
       m.thread_id,
       m.message_id_header,
       m.subject,
       m.from_name,
       m.from_address,
       m.sent_at,
       m.received_at,
       f.role AS folder_role
FROM mail_messages m
JOIN mail_folders f ON f.workspace_id = m.workspace_id AND f.id = m.folder_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.id IN (SELECT value FROM json_each(sqlc.arg(message_ids_json)));

-- name: ListWaitingMailMessagesByMessageIDHeadersInWorkspace :many
SELECT m.id,
       m.mail_account_id,
       m.folder_id,
       m.thread_id,
       m.message_id_header,
       m.subject,
       m.from_name,
       m.from_address,
       m.sent_at,
       m.received_at,
       f.role AS folder_role
FROM mail_messages m
JOIN mail_folders f ON f.workspace_id = m.workspace_id AND f.id = m.folder_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.message_id_header <> ''
  AND m.message_id_header IN (SELECT value FROM json_each(sqlc.arg(message_id_headers_json)))
ORDER BY
    CASE WHEN f.role = 'trash' THEN 1 ELSE 0 END ASC,
    CASE WHEN f.role = 'spam' THEN 1 ELSE 0 END ASC,
    m.received_at DESC,
    m.id DESC;

-- name: TouchTaskRow :one
UPDATE tasks
SET version = version + 1,
    updated_at = ?
WHERE workspace_id = ? AND id = ?
RETURNING *;

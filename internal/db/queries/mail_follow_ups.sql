-- Follow-up Reminders: opt-in reminders on sent email while leaving Sent untouched.

-- name: CreateMailFollowUp :one
INSERT INTO mail_follow_ups (
    id, workspace_id, mail_account_id, thread_id, sent_message_id,
    message_id_header, outbox_id, remind_at, status, notified_at,
    created_at, updated_at
) VALUES (
    sqlc.arg(id), sqlc.arg(workspace_id), sqlc.arg(mail_account_id),
    sqlc.arg(thread_id), sqlc.arg(sent_message_id),
    sqlc.arg(message_id_header), sqlc.arg(outbox_id),
    sqlc.arg(remind_at), sqlc.arg(status), sqlc.arg(notified_at),
    sqlc.arg(created_at), sqlc.arg(updated_at)
)
RETURNING *;

-- name: GetMailFollowUp :one
SELECT *
FROM mail_follow_ups
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id);

-- name: GetMailFollowUpByOutboxID :one
SELECT *
FROM mail_follow_ups
WHERE workspace_id = sqlc.arg(workspace_id)
  AND outbox_id <> ''
  AND outbox_id = sqlc.arg(outbox_id);

-- name: GetActiveMailFollowUpByThread :one
SELECT *
FROM mail_follow_ups
WHERE workspace_id = sqlc.arg(workspace_id)
  AND thread_id <> ''
  AND thread_id = sqlc.arg(thread_id)
  AND status IN ('pending', 'due');

-- name: GetActiveMailFollowUpBySentMessage :one
SELECT *
FROM mail_follow_ups
WHERE workspace_id = sqlc.arg(workspace_id)
  AND sent_message_id <> ''
  AND sent_message_id = sqlc.arg(sent_message_id)
  AND status IN ('pending', 'due')
LIMIT 1;

-- name: ListActiveMailFollowUpsForWorkspace :many
SELECT *
FROM mail_follow_ups
WHERE workspace_id = sqlc.arg(workspace_id)
  AND status IN ('pending', 'due')
  AND (sqlc.arg(account_id) = '' OR mail_account_id = sqlc.arg(account_id))
ORDER BY remind_at ASC, id ASC;

-- name: CountActiveMailFollowUps :one
SELECT
    CAST(COALESCE(SUM(CASE WHEN status = 'due' THEN 1 ELSE 0 END), 0) AS INTEGER) AS due_count,
    CAST(COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS INTEGER) AS waiting_count
FROM mail_follow_ups
WHERE workspace_id = sqlc.arg(workspace_id)
  AND status IN ('pending', 'due')
  AND (sqlc.arg(account_id) = '' OR mail_account_id = sqlc.arg(account_id));

-- name: ListActiveMailFollowUpsByAccountMessageIDs :many
SELECT *
FROM mail_follow_ups
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND message_id_header IN (sqlc.slice(message_id_headers))
  AND status IN ('pending', 'due')
ORDER BY created_at DESC, id DESC;

-- name: ListActiveMailFollowUpsByMessageIDHeaders :many
SELECT *
FROM mail_follow_ups
WHERE workspace_id = sqlc.arg(workspace_id)
  AND message_id_header IN (sqlc.slice(message_id_headers))
  AND status IN ('pending', 'due');

-- name: ListActiveMailFollowUpsByThreads :many
SELECT *
FROM mail_follow_ups
WHERE workspace_id = sqlc.arg(workspace_id)
  AND thread_id IN (sqlc.slice(thread_ids))
  AND status IN ('pending', 'due');

-- name: ListActiveMailFollowUpsBySentMessages :many
SELECT *
FROM mail_follow_ups
WHERE workspace_id = sqlc.arg(workspace_id)
  AND sent_message_id IN (sqlc.slice(sent_message_ids))
  AND status IN ('pending', 'due');

-- name: LinkMailFollowUpSentCopy :one
UPDATE mail_follow_ups
SET thread_id = sqlc.arg(thread_id),
    sent_message_id = sqlc.arg(sent_message_id),
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND status IN ('pending', 'due')
RETURNING *;

-- name: MarkMailFollowUpDue :one
UPDATE mail_follow_ups
SET status = 'due',
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND status = 'pending'
  AND remind_at = sqlc.arg(remind_at)
RETURNING *;

-- name: SetMailFollowUpNotifiedAt :exec
UPDATE mail_follow_ups
SET notified_at = sqlc.arg(notified_at),
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id);

-- name: RescheduleMailFollowUp :one
UPDATE mail_follow_ups
SET remind_at = sqlc.arg(remind_at),
    status = 'pending',
    notified_at = '',
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND status IN ('pending', 'due')
RETURNING *;

-- name: UpdateActiveMailFollowUpRetroactive :one
UPDATE mail_follow_ups
SET mail_account_id = sqlc.arg(mail_account_id),
    thread_id = sqlc.arg(thread_id),
    sent_message_id = sqlc.arg(sent_message_id),
    message_id_header = sqlc.arg(message_id_header),
    outbox_id = '',
    remind_at = sqlc.arg(remind_at),
    status = 'pending',
    notified_at = '',
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND status IN ('pending', 'due')
RETURNING *;

-- name: MarkMailFollowUpDone :one
UPDATE mail_follow_ups
SET status = 'done',
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND status IN ('pending', 'due')
RETURNING *;

-- name: CancelMailFollowUp :one
UPDATE mail_follow_ups
SET status = 'cancelled',
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND status IN ('pending', 'due')
RETURNING *;

-- name: CancelMailFollowUpByOutboxID :one
UPDATE mail_follow_ups
SET status = 'cancelled',
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND outbox_id <> ''
  AND outbox_id = sqlc.arg(outbox_id)
  AND status IN ('pending', 'due')
RETURNING *;

-- name: RepointMailFollowUpThreads :exec
UPDATE mail_follow_ups
SET thread_id = sqlc.arg(new_thread_id),
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND thread_id = sqlc.arg(old_thread_id)
  AND status IN ('pending', 'due');

-- name: CountLiveThreadMessages :one
SELECT COUNT(*)
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.thread_id = sqlc.arg(thread_id)
  AND m.is_draft = 0
  AND f.role NOT IN ('drafts', 'trash', 'spam');

-- name: FindLiveCopyByMessageIDHeader :one
SELECT m.id, m.thread_id
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.mail_account_id = sqlc.arg(mail_account_id)
  AND m.message_id_header = sqlc.arg(message_id_header)
  AND m.is_draft = 0
  AND f.role NOT IN ('drafts', 'trash', 'spam')
ORDER BY CASE WHEN f.role = 'sent' THEN 0 ELSE 1 END, m.received_at DESC, m.id DESC
LIMIT 1;

-- name: ListMailMessagesForFollowUp :many
SELECT id, mail_account_id, folder_id, thread_id, message_id_header,
       in_reply_to, references_json, from_address, is_draft,
       auto_submitted_kind, received_at, sent_at, subject, snippet, to_json
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id IN (sqlc.slice(ids));

-- name: ListMailOutboxForFollowUp :many
SELECT id, mail_account_id, subject, recipients_json, draft_json, smtp_accepted_at, created_at
FROM mail_outbox
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id IN (sqlc.slice(ids));

-- name: ListThreadFallbackMessagesForFollowUp :many
SELECT m.id, m.thread_id, m.subject, m.snippet, m.to_json, m.sent_at, m.received_at, f.role AS folder_role
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.thread_id IN (sqlc.slice(thread_ids))
  AND m.is_draft = 0
  AND f.role NOT IN ('drafts', 'trash', 'spam')
ORDER BY CASE WHEN f.role = 'sent' THEN 0 ELSE 1 END, m.received_at DESC, m.id DESC;

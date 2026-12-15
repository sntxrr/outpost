-- Queries for per-Mail Account unsubscribe records (mail_unsubscribes).

-- name: GetMailUnsubscribe :one
SELECT *
FROM mail_unsubscribes
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id);

-- name: GetMailUnsubscribeByListKey :one
SELECT *
FROM mail_unsubscribes
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND list_key = sqlc.arg(list_key);

-- name: GetMailUnsubscribeByOutboxID :one
SELECT *
FROM mail_unsubscribes
WHERE workspace_id = sqlc.arg(workspace_id)
  AND outbox_id = sqlc.arg(outbox_id);

-- name: ListMailUnsubscribes :many
SELECT
    u.id,
    u.workspace_id,
    u.mail_account_id,
    a.name AS account_name,
    a.email AS account_email,
    u.list_key,
    u.display_label,
    u.method,
    u.status,
    u.unsubscribed_at,
    u.outbox_id,
    u.job_id,
    u.last_error,
    u.created_at,
    u.updated_at
FROM mail_unsubscribes u
JOIN mail_accounts a
  ON a.id = u.mail_account_id
 AND a.workspace_id = u.workspace_id
WHERE u.workspace_id = sqlc.arg(workspace_id)
  AND (sqlc.arg(mail_account_id) = '' OR u.mail_account_id = sqlc.arg(mail_account_id))
  AND u.status IN ('pending', 'completed')
  AND (
      sqlc.arg(after_updated_at) = ''
      OR u.updated_at < sqlc.arg(after_updated_at)
      OR (u.updated_at = sqlc.arg(after_updated_at) AND u.id < sqlc.arg(after_id))
  )
ORDER BY u.updated_at DESC, u.id DESC
LIMIT sqlc.arg(page_size);

-- name: UpsertMailUnsubscribe :one
INSERT INTO mail_unsubscribes (
    id, workspace_id, mail_account_id, list_key, display_label,
    method, status, unsubscribed_at, target_url, outbox_id, job_id, last_error,
    created_at, updated_at
) VALUES (
    sqlc.arg(id), sqlc.arg(workspace_id), sqlc.arg(mail_account_id), sqlc.arg(list_key), sqlc.arg(display_label),
    sqlc.arg(method), sqlc.arg(status), sqlc.arg(unsubscribed_at), sqlc.arg(target_url), sqlc.arg(outbox_id), sqlc.arg(job_id), sqlc.arg(last_error),
    sqlc.arg(created_at), sqlc.arg(updated_at)
)
ON CONFLICT (workspace_id, mail_account_id, list_key) DO UPDATE SET
    display_label = excluded.display_label,
    method = excluded.method,
    status = excluded.status,
    unsubscribed_at = excluded.unsubscribed_at,
    target_url = excluded.target_url,
    outbox_id = excluded.outbox_id,
    job_id = excluded.job_id,
    last_error = excluded.last_error,
    updated_at = excluded.updated_at
RETURNING *;

-- name: SetMailUnsubscribeJobID :exec
UPDATE mail_unsubscribes
SET job_id = sqlc.arg(job_id),
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id);

-- name: CompleteMailUnsubscribe :execrows
UPDATE mail_unsubscribes
SET status = 'completed',
    unsubscribed_at = sqlc.arg(unsubscribed_at),
    target_url = '',
    last_error = '',
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND status = 'pending';

-- name: CompleteMailUnsubscribeByOutboxID :one
UPDATE mail_unsubscribes
SET status = 'completed',
    unsubscribed_at = sqlc.arg(unsubscribed_at),
    target_url = '',
    last_error = '',
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND outbox_id = sqlc.arg(outbox_id)
  AND status IN ('pending', 'failed')
RETURNING id;

-- name: FailMailUnsubscribe :execrows
UPDATE mail_unsubscribes
SET status = 'failed',
    target_url = '',
    last_error = sqlc.arg(last_error),
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND status = 'pending';

-- name: FailMailUnsubscribeByOutboxID :one
UPDATE mail_unsubscribes
SET status = 'failed',
    last_error = sqlc.arg(last_error),
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND outbox_id = sqlc.arg(outbox_id)
  AND status = 'pending'
RETURNING id;

-- name: RequeueMailUnsubscribeByOutboxID :one
UPDATE mail_unsubscribes
SET status = 'pending',
    last_error = '',
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND outbox_id = sqlc.arg(outbox_id)
  AND status = 'failed'
RETURNING id;

-- name: DeleteMailUnsubscribe :execrows
DELETE FROM mail_unsubscribes
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id);

-- name: DeletePendingMailUnsubscribeByOutboxID :one
DELETE FROM mail_unsubscribes
WHERE workspace_id = sqlc.arg(workspace_id)
  AND outbox_id = sqlc.arg(outbox_id)
  AND status IN ('pending', 'failed')
RETURNING id;

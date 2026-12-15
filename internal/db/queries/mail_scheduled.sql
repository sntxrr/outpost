-- name: ListMailScheduled :many
SELECT *
FROM mail_outbox
WHERE workspace_id = sqlc.arg(workspace_id)
  AND scheduled = 1
  AND status = 'queued'
  AND attempts = 0
  AND (sqlc.arg(account_id) = '' OR mail_account_id = sqlc.arg(account_id))
  AND (
      sqlc.arg(after_deliver_at) = ''
      OR deliver_at > sqlc.arg(after_deliver_at)
      OR (deliver_at = sqlc.arg(after_deliver_at) AND id > sqlc.arg(after_id))
  )
ORDER BY deliver_at ASC, id ASC
LIMIT sqlc.arg(page_size);

-- name: CountMailScheduled :one
SELECT COUNT(*)
FROM mail_outbox
WHERE workspace_id = sqlc.arg(workspace_id)
  AND scheduled = 1
  AND status = 'queued'
  AND attempts = 0
  AND (sqlc.arg(account_id) = '' OR mail_account_id = sqlc.arg(account_id));

-- name: RescheduleMailOutbox :one
UPDATE mail_outbox
SET deliver_at = sqlc.arg(deliver_at),
    follow_up_json = sqlc.arg(follow_up_json),
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND scheduled = 1
  AND status = 'queued'
  AND attempts = 0
  AND smtp_accepted_at = ''
RETURNING *;

-- name: UpdateMailOutboxRawMessage :execrows
UPDATE mail_outbox
SET raw_message = sqlc.arg(raw_message)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND status IN ('queued', 'sending')
  AND smtp_accepted_at = '';

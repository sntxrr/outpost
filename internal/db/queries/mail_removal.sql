-- Queries for removing a Mail Account cleanly without touching other accounts
-- or leaving orphaned blobs, draft attachments, or queued jobs behind.

-- name: DeleteMailAccount :execrows
DELETE FROM mail_accounts
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id);

-- name: ListMailAccountBlobDigests :many
SELECT DISTINCT raw_blob_sha256
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND raw_blob_sha256 <> '';

-- name: ListMailAccountDraftIDs :many
SELECT id
FROM mail_drafts
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id);

-- name: ListMailAccountOutboxIDs :many
SELECT id
FROM mail_outbox
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id);

-- name: ListMailAccountSnoozeIDs :many
SELECT id
FROM mail_snoozes
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id);

-- name: ListMailAccountFollowUpIDs :many
SELECT id
FROM mail_follow_ups
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id);

-- name: ListMailAccountMessageIDs :many
SELECT id
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id);


-- name: ClearOtherDraftsRemoteAccount :exec
UPDATE mail_drafts
SET remote_account_id = '',
    remote_folder_name = '',
    remote_uidvalidity = 0,
    remote_uid = 0,
    remote_message_id = ''
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id <> sqlc.arg(mail_account_id)
  AND remote_account_id = sqlc.arg(mail_account_id);

-- name: ClearOtherOutboxRemoteAccount :exec
UPDATE mail_outbox
SET remote_draft_account_id = '',
    remote_draft_folder = '',
    remote_draft_uidvalidity = 0,
    remote_draft_uid = 0,
    remote_draft_message_id = ''
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id <> sqlc.arg(mail_account_id)
  AND remote_draft_account_id = sqlc.arg(mail_account_id);

-- name: DeleteMailBlobByDigest :execrows
DELETE FROM mail_blobs
WHERE workspace_id = sqlc.arg(workspace_id)
  AND sha256 = sqlc.arg(sha256);

-- name: CountMailBlobPOP3References :one
SELECT count(*)
FROM mail_messages m
JOIN mail_accounts a ON a.id = m.mail_account_id AND a.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.raw_blob_sha256 = sqlc.arg(sha256)
  AND a.protocol = 'pop3';

-- name: ListQueuedMailJobsForWorkspace :many
SELECT id, kind, CAST(coalesce(dedupe_key, '') AS TEXT) AS dedupe_key, payload_json
FROM jobs
WHERE workspace_id = sqlc.arg(workspace_id)
  AND status = 'queued'
  AND (kind LIKE 'mail.%' OR kind IN ('maintenance.mail_views_backfill', 'maintenance.mail_rule_view_backfill'));

-- name: CancelQueuedJobByID :execrows
UPDATE jobs
SET status = 'cancelled',
    updated_at = sqlc.arg(updated_at)
WHERE id = sqlc.arg(id)
  AND workspace_id = sqlc.arg(workspace_id)
  AND status = 'queued';

-- name: MailWorkspaceExists :one
-- Whether a Workspace still exists, so a revoked Workspace that was deleted
-- also loses its mail blob files.
SELECT CAST(EXISTS (SELECT 1 FROM workspaces WHERE id = sqlc.arg(workspace_id)) AS INTEGER) AS present;

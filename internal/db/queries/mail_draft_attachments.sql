-- name: CreateMailDraftAttachment :one
INSERT INTO mail_draft_attachments (
    id, workspace_id, draft_id, position, attached, inline, filename, content_type,
    size_bytes, width, height, animated, data, source_message_id, source_part_id, created_at
) VALUES (
    sqlc.arg(id), sqlc.arg(workspace_id), sqlc.arg(draft_id), sqlc.arg(position), sqlc.arg(attached),
    sqlc.arg(inline), sqlc.arg(filename), sqlc.arg(content_type), sqlc.arg(size_bytes),
    sqlc.arg(width), sqlc.arg(height), sqlc.arg(animated), sqlc.arg(data),
    sqlc.arg(source_message_id), sqlc.arg(source_part_id), sqlc.arg(created_at)
)
RETURNING id, draft_id, position, attached, inline, filename, content_type, size_bytes,
    width, height, animated, source_message_id, source_part_id, created_at;

-- name: ListMailDraftAttachmentInfo :many
-- Every stored file of a draft, without the bytes: the attached ones first
-- in the order the User put them, then the staged ones.
SELECT id, draft_id, position, attached, inline, filename, content_type, size_bytes,
    width, height, animated, source_message_id, source_part_id, created_at
FROM mail_draft_attachments
WHERE workspace_id = sqlc.arg(workspace_id) AND draft_id = sqlc.arg(draft_id)
ORDER BY attached DESC, position ASC, created_at ASC, id ASC;

-- name: ListAttachedMailDraftAttachments :many
SELECT *
FROM mail_draft_attachments
WHERE workspace_id = sqlc.arg(workspace_id) AND draft_id = sqlc.arg(draft_id) AND attached = 1
ORDER BY position ASC, created_at ASC, id ASC;

-- name: GetMailDraftAttachment :one
SELECT *
FROM mail_draft_attachments
WHERE workspace_id = sqlc.arg(workspace_id) AND draft_id = sqlc.arg(draft_id) AND id = sqlc.arg(id);

-- name: SetMailDraftAttachmentPlace :exec
UPDATE mail_draft_attachments
SET attached = sqlc.arg(attached), position = sqlc.arg(position)
WHERE workspace_id = sqlc.arg(workspace_id) AND draft_id = sqlc.arg(draft_id) AND id = sqlc.arg(id);

-- name: DeleteMailDraftAttachment :exec
DELETE FROM mail_draft_attachments
WHERE workspace_id = sqlc.arg(workspace_id) AND draft_id = sqlc.arg(draft_id) AND id = sqlc.arg(id);

-- name: DeleteStagedMailDraftAttachments :exec
DELETE FROM mail_draft_attachments
WHERE workspace_id = sqlc.arg(workspace_id) AND draft_id = sqlc.arg(draft_id) AND attached = 0;

-- name: SetMailAccountSMTPMaxMessageBytes :exec
UPDATE mail_accounts
SET smtp_max_message_bytes = sqlc.arg(smtp_max_message_bytes)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);

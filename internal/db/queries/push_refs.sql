-- name: GetWorkspaceUserIDForPush :one
SELECT user_id
FROM workspaces
WHERE id = ?;

-- name: InsertPushNotificationRef :one
INSERT INTO push_notification_refs (
    reference,
    workspace_id,
    user_id,
    event_type,
    resource_id,
    occurrence,
    tag,
    collapse_id,
    collapse_started_at,
    created_at,
    resolved_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
RETURNING reference, workspace_id, user_id, event_type, resource_id, occurrence, tag, collapse_id, collapse_started_at, created_at, resolved_at;

-- name: GetPushNotificationRef :one
SELECT reference, workspace_id, user_id, event_type, resource_id, occurrence, tag, collapse_id, collapse_started_at, created_at, resolved_at
FROM push_notification_refs
WHERE workspace_id = ? AND reference = ?;

-- name: ListPushNotificationRefsByReferences :many
SELECT reference, workspace_id, user_id, event_type, resource_id, occurrence, tag, collapse_id, collapse_started_at, created_at, resolved_at
FROM push_notification_refs
WHERE workspace_id = sqlc.arg(workspace_id)
  AND reference IN (sqlc.slice('references'));

-- name: GetActivePushRefByTag :one
SELECT reference, workspace_id, user_id, event_type, resource_id, occurrence, tag, collapse_id, collapse_started_at, created_at, resolved_at
FROM push_notification_refs
WHERE workspace_id = sqlc.arg(workspace_id)
  AND tag = sqlc.arg(tag)
  AND resolved_at IS NULL
  AND collapse_started_at >= sqlc.arg(min_started_at)
  AND created_at >= sqlc.arg(min_started_at)
ORDER BY created_at DESC, reference DESC
LIMIT 1;

-- name: MarkPushNotificationRefResolved :execrows
UPDATE push_notification_refs
SET resolved_at = sqlc.arg(resolved_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND reference = sqlc.arg(reference)
  AND resolved_at IS NULL;

-- name: MarkPushNotificationRefsResolvedByTag :execrows
UPDATE push_notification_refs
SET resolved_at = sqlc.arg(resolved_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND tag = sqlc.arg(tag)
  AND resolved_at IS NULL;

-- name: ListUnresolvedPushNotificationRefsByWorkspace :many
SELECT reference, workspace_id, user_id, event_type, resource_id, occurrence, tag, collapse_id, collapse_started_at, created_at, resolved_at
FROM push_notification_refs
WHERE workspace_id = sqlc.arg(workspace_id)
  AND resolved_at IS NULL
ORDER BY created_at ASC, reference ASC;

-- name: ListWorkspacesWithUnresolvedPushNotificationRefs :many
SELECT DISTINCT workspace_id
FROM push_notification_refs
WHERE resolved_at IS NULL
ORDER BY workspace_id ASC;

-- name: PruneResolvedPushNotificationRefs :execrows
DELETE FROM push_notification_refs
WHERE resolved_at IS NOT NULL
  AND resolved_at < sqlc.arg(resolved_before);

-- name: PruneUnresolvedPushNotificationRefs :execrows
DELETE FROM push_notification_refs
WHERE resolved_at IS NULL
  AND created_at < sqlc.arg(created_before);

-- name: HasNotificationDismissalForTagSince :one
SELECT EXISTS (
    SELECT 1 FROM notification_dismissals
    WHERE workspace_id = sqlc.arg(workspace_id)
      AND notification_tag = sqlc.arg(notification_tag)
      AND dismissed_at >= sqlc.arg(since)
) AS dismissed;

-- name: CountWorkspaceUnreadInboxMail :one
SELECT CAST(COALESCE(SUM(CASE WHEN f.unread_count > 0 THEN f.unread_count ELSE 0 END), 0) AS INTEGER) AS unread_count
FROM mail_folders f
JOIN mail_accounts a ON a.id = f.mail_account_id AND a.workspace_id = f.workspace_id
WHERE f.workspace_id = ?
  AND f.role = 'inbox'
  AND a.include_in_all_inboxes = 1;

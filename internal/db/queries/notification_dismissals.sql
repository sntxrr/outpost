-- name: ListNotificationDismissals :many
SELECT user_id, workspace_id, item_id, revision, notification_tag, dismissed_at
FROM notification_dismissals
WHERE user_id = ? AND workspace_id = ?
ORDER BY dismissed_at DESC, item_id ASC;

-- name: GetNotificationDismissal :one
SELECT user_id, workspace_id, item_id, revision, notification_tag, dismissed_at
FROM notification_dismissals
WHERE user_id = ? AND workspace_id = ? AND item_id = ?;

-- name: UpsertNotificationDismissal :one
INSERT INTO notification_dismissals (
    user_id,
    workspace_id,
    item_id,
    revision,
    notification_tag,
    dismissed_at
) VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT(user_id, item_id) DO UPDATE SET
    workspace_id = excluded.workspace_id,
    revision = excluded.revision,
    notification_tag = excluded.notification_tag,
    dismissed_at = excluded.dismissed_at
RETURNING user_id, workspace_id, item_id, revision, notification_tag, dismissed_at;

-- name: DeleteNotificationDismissal :execrows
DELETE FROM notification_dismissals
WHERE user_id = ? AND workspace_id = ? AND item_id = ?;

-- name: DeleteNotificationDismissalsBefore :execrows
DELETE FROM notification_dismissals
WHERE dismissed_at < ?;

-- name: GetPushSubscriptionByEndpoint :one
SELECT id, user_id, workspace_id, session_id, endpoint, keys_cipher, device_label, created_at, last_used_at, timezone
FROM push_subscriptions
WHERE workspace_id = ? AND endpoint = ?;

-- name: GetPushSubscription :one
SELECT id, user_id, workspace_id, session_id, endpoint, keys_cipher, device_label, created_at, last_used_at, timezone
FROM push_subscriptions
WHERE workspace_id = ? AND id = ?;

-- name: GetActivePushSubscription :one
SELECT ps.id, ps.user_id, ps.workspace_id, ps.session_id, ps.endpoint, ps.keys_cipher, ps.device_label, ps.created_at, ps.last_used_at, ps.timezone
FROM push_subscriptions ps
JOIN users u ON u.id = ps.user_id
WHERE ps.workspace_id = ? AND ps.id = ? AND u.status = 'active';

-- name: InsertPushSubscription :one
INSERT INTO push_subscriptions (
    id, user_id, workspace_id, session_id, endpoint, keys_cipher, device_label, created_at, last_used_at, timezone
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
RETURNING id, user_id, workspace_id, session_id, endpoint, keys_cipher, device_label, created_at, last_used_at, timezone;

-- name: UpdatePushSubscription :one
UPDATE push_subscriptions
SET session_id = sqlc.arg(session_id),
    keys_cipher = sqlc.arg(keys_cipher),
    device_label = sqlc.arg(device_label),
    timezone = CASE WHEN sqlc.arg(timezone) <> '' THEN sqlc.arg(timezone) ELSE timezone END
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id)
RETURNING id, user_id, workspace_id, session_id, endpoint, keys_cipher, device_label, created_at, last_used_at, timezone;

-- name: ListPushSubscriptionsByWorkspace :many
SELECT id, user_id, workspace_id, session_id, endpoint, keys_cipher, device_label, created_at, last_used_at, timezone
FROM push_subscriptions
WHERE workspace_id = ?
ORDER BY created_at DESC, id DESC;

-- name: ListActivePushSubscriptionsByWorkspace :many
SELECT ps.id, ps.user_id, ps.workspace_id, ps.session_id, ps.endpoint, ps.keys_cipher, ps.device_label, ps.created_at, ps.last_used_at, ps.timezone
FROM push_subscriptions ps
JOIN users u ON u.id = ps.user_id
WHERE ps.workspace_id = ? AND u.status = 'active'
ORDER BY ps.created_at DESC, ps.id DESC;

-- name: TouchPushSubscriptionLastUsed :exec
UPDATE push_subscriptions
SET last_used_at = ?
WHERE workspace_id = ? AND id = ?;

-- name: DeletePushSubscription :execrows
DELETE FROM push_subscriptions
WHERE workspace_id = ? AND user_id = ? AND id = ?;

-- name: DeletePushSubscriptionByID :execrows
DELETE FROM push_subscriptions
WHERE workspace_id = ? AND id = ?;

-- name: DeletePushSubscriptionsBySession :many
DELETE FROM push_subscriptions
WHERE user_id = ? AND session_id = ?
RETURNING id, workspace_id;

-- name: DeleteOtherPushSubscriptionsForUser :many
DELETE FROM push_subscriptions
WHERE user_id = ? AND session_id <> '' AND session_id <> ?
RETURNING id, workspace_id;

-- name: DeletePushSubscriptionsForUser :many
DELETE FROM push_subscriptions
WHERE user_id = ?
RETURNING id, workspace_id;

-- name: DeleteAllPushSubscriptions :many
DELETE FROM push_subscriptions
RETURNING id, workspace_id;

-- name: ListWorkspacesWithActivePushSubscriptions :many
SELECT DISTINCT ps.workspace_id
FROM push_subscriptions ps
JOIN users u ON u.id = ps.user_id
WHERE u.status = 'active'
ORDER BY ps.workspace_id;

-- name: ListCalendarReminderPushesInWindow :many
SELECT event_id, recurrence_id, due_at
FROM calendar_reminder_pushes
WHERE workspace_id = sqlc.arg(workspace_id)
  AND due_at >= sqlc.arg(from_due_at)
  AND due_at <= sqlc.arg(through_due_at);

-- name: RecordCalendarReminderPush :execrows
INSERT OR IGNORE INTO calendar_reminder_pushes (
    workspace_id, event_id, recurrence_id, due_at, sent_at
)
SELECT sqlc.arg(workspace_id), sqlc.arg(event_id), sqlc.arg(recurrence_id), sqlc.arg(due_at), sqlc.arg(sent_at)
WHERE EXISTS (
    SELECT 1 FROM calendar_events
    WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(event_id)
);

-- name: HasExpiredCalendarReminderPushes :one
SELECT EXISTS (
    SELECT 1 FROM calendar_reminder_pushes
    WHERE due_at < ?
) AS has_expired;

-- name: PruneExpiredCalendarReminderPushes :execrows
DELETE FROM calendar_reminder_pushes
WHERE due_at < ?;

-- name: PruneInactivePushSubscriptions :many
DELETE FROM push_subscriptions
WHERE COALESCE(last_used_at, created_at) < sqlc.arg(inactive_before)
RETURNING id, workspace_id;

-- name: CreateSyncConnection :exec
INSERT INTO sync_connections (id, workspace_id, kind) VALUES (?, ?, ?);

-- name: DeleteSyncConnection :exec
DELETE FROM sync_connections WHERE workspace_id = ? AND id = ?;

-- name: CreateCalendarSubscription :exec
INSERT INTO calendar_subscriptions (connection_id, origin, source_cipher) VALUES (?, ?, ?);

-- name: LinkSubscriptionCalendar :one
UPDATE calendars SET sync_connection_id = sqlc.arg(connection_id), read_only = TRUE, dav_exposed = FALSE
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) RETURNING *;

-- name: DetachSubscriptionCalendar :one
UPDATE calendars SET sync_connection_id = NULL, read_only = FALSE, version = version + 1
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) RETURNING *;

-- name: DeleteSubscriptionCalendar :exec
DELETE FROM calendars WHERE workspace_id = ? AND id = ?;

-- name: ListCalendarEventTrashIDsByCalendar :many
SELECT id FROM calendar_event_trash
WHERE workspace_id = ? AND calendar_id = ?
ORDER BY id ASC;

-- name: DeleteCalendarEventTrashByCalendar :execrows
DELETE FROM calendar_event_trash
WHERE workspace_id = ? AND calendar_id = ?;

-- name: ListSubscriptionEvents :many
SELECT * FROM calendar_events WHERE workspace_id = ? AND calendar_id = ?;

-- name: CountSubscriptionEvents :one
SELECT count(*) FROM calendar_events WHERE workspace_id = ? AND calendar_id = ?;

-- Feed subscriptions. DAV connections are listed by ListDAVConnections.
-- name: ListSyncConnections :many
SELECT sc.id, sc.kind, sc.state, sc.detail, sc.last_success_at, sc.job_id, j.status AS job_status,
    c.id AS calendar_id, c.name, s.origin, CAST(s.source_cipher <> '' AS BOOLEAN) AS refreshable
FROM sync_connections sc
JOIN calendar_subscriptions s ON s.connection_id = sc.id
JOIN calendars c ON c.sync_connection_id = sc.id AND c.workspace_id = sc.workspace_id
LEFT JOIN jobs j ON j.id = sc.job_id AND j.workspace_id = sc.workspace_id
WHERE sc.workspace_id = sqlc.arg(workspace_id) AND sc.id > sqlc.arg(after_id)
ORDER BY sc.id LIMIT sqlc.arg(page_size);

-- name: GetCalendarSubscription :one
SELECT sc.id, sc.state, sc.job_id, sc.last_success_at, c.id AS calendar_id,
    u.id AS user_id, u.status AS user_status, s.source_cipher, s.validator_url_hash, s.etag, s.last_modified
FROM sync_connections sc
JOIN calendar_subscriptions s ON s.connection_id = sc.id
JOIN calendars c ON c.sync_connection_id = sc.id AND c.workspace_id = sc.workspace_id
JOIN workspaces w ON w.id = sc.workspace_id
JOIN users u ON u.id = w.user_id
WHERE sc.workspace_id = ? AND sc.id = ? AND sc.kind = 'ical_feed';

-- name: ListDueCalendarSubscriptions :many
SELECT sc.id, sc.workspace_id FROM sync_connections sc
JOIN calendar_subscriptions s ON s.connection_id = sc.id
JOIN workspaces w ON w.id = sc.workspace_id
JOIN users u ON u.id = w.user_id
LEFT JOIN jobs j ON j.id = sc.job_id AND j.workspace_id = sc.workspace_id
WHERE sc.kind = 'ical_feed' AND u.status = 'active' AND s.source_cipher <> ''
    AND sc.last_attempt_at <= sqlc.arg(due_before)
    AND coalesce(j.status, '') NOT IN ('queued', 'running')
ORDER BY sc.last_attempt_at, sc.id LIMIT 50;

-- name: SetSyncConnectionJob :exec
UPDATE sync_connections SET job_id = sqlc.arg(job_id) WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);

-- name: FinishSyncConnectionAttempt :exec
UPDATE sync_connections SET state = ?, detail = ?, last_attempt_at = ?, last_success_at = ?
WHERE workspace_id = ? AND id = ?;

-- name: UpdateSubscriptionValidators :exec
UPDATE calendar_subscriptions SET validator_url_hash = ?, etag = ?, last_modified = ?
WHERE connection_id = ?;

-- name: GetSyncProviderSettings :one
SELECT * FROM sync_provider_settings WHERE singleton = 1;

-- name: UpdateSyncProviderSettings :one
UPDATE sync_provider_settings
SET feed_poll_minutes = ?, private_origins_json = ?, active_poll_minutes = ?, idle_poll_minutes = ?,
    google_webhooks = ?, revision = revision + 1
WHERE singleton = 1 RETURNING *;

-- name: ClearUnreadableSubscriptionURLs :exec
UPDATE calendar_subscriptions
SET source_cipher = '', validator_url_hash = '', etag = '', last_modified = ''
WHERE connection_id IN (
    SELECT sc.id FROM sync_connections sc JOIN workspaces w ON w.id = sc.workspace_id
    WHERE w.user_id = sqlc.arg(user_id)
);

-- name: MarkSubscriptionsForRecovery :exec
UPDATE sync_connections SET state = 'error', detail = 'The feed URL could not be recovered. Disconnect and add the subscription again.'
WHERE kind = 'ical_feed' AND workspace_id IN (SELECT id FROM workspaces WHERE user_id = sqlc.arg(user_id));

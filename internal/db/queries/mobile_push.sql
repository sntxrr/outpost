-- name: GetOAuthFamilyForMobilePush :one
SELECT id, client_id, user_id, purpose, device_name, device_platform
FROM oauth_families
WHERE id = ? AND user_id = ?;

-- name: GetMobilePushDevice :one
SELECT
    id, user_id, workspace_id, oauth_family_id,
    platform, app_id, apns_environment, device_label,
    token_cipher, token_hash,
    device_public_key_alg, device_public_key, key_counter,
    registration_state, enabled, os_notifications_enabled, timezone,
    created_at, last_seen_at, last_push_at, last_sweep_push_at
FROM mobile_push_devices
WHERE workspace_id = ? AND id = ?;

-- name: GetActiveMobilePushDevice :one
SELECT
    d.id, d.user_id, d.workspace_id, d.oauth_family_id,
    d.platform, d.app_id, d.apns_environment, d.device_label,
    d.token_cipher, d.token_hash,
    d.device_public_key_alg, d.device_public_key, d.key_counter,
    d.registration_state, d.enabled, d.os_notifications_enabled, d.timezone,
    d.created_at, d.last_seen_at, d.last_push_at, d.last_sweep_push_at
FROM mobile_push_devices d
JOIN users u ON u.id = d.user_id
WHERE d.workspace_id = ?
  AND d.id = ?
  AND u.status = 'active'
  AND d.registration_state = 'active'
  AND d.enabled = 1
  AND d.os_notifications_enabled = 1;

-- name: GetMobilePushDeviceByFamily :one
SELECT
    id, user_id, workspace_id, oauth_family_id,
    platform, app_id, apns_environment, device_label,
    token_cipher, token_hash,
    device_public_key_alg, device_public_key, key_counter,
    registration_state, enabled, os_notifications_enabled, timezone,
    created_at, last_seen_at, last_push_at, last_sweep_push_at
FROM mobile_push_devices
WHERE workspace_id = ? AND oauth_family_id = ?;

-- name: GetMobilePushDeviceByTokenHash :one
SELECT
    id, user_id, workspace_id, oauth_family_id,
    platform, app_id, apns_environment, device_label,
    token_cipher, token_hash,
    device_public_key_alg, device_public_key, key_counter,
    registration_state, enabled, os_notifications_enabled, timezone,
    created_at, last_seen_at, last_push_at, last_sweep_push_at
FROM mobile_push_devices
WHERE token_hash = ?;

-- name: ListMobilePushDevicesByWorkspace :many
SELECT
    id, user_id, workspace_id, oauth_family_id,
    platform, app_id, apns_environment, device_label,
    token_cipher, token_hash,
    device_public_key_alg, device_public_key, key_counter,
    registration_state, enabled, os_notifications_enabled, timezone,
    created_at, last_seen_at, last_push_at, last_sweep_push_at
FROM mobile_push_devices
WHERE workspace_id = ?
ORDER BY created_at DESC, id DESC;

-- name: ListActiveMobilePushDevicesByWorkspace :many
SELECT
    d.id, d.user_id, d.workspace_id, d.oauth_family_id,
    d.platform, d.app_id, d.apns_environment, d.device_label,
    d.token_cipher, d.token_hash,
    d.device_public_key_alg, d.device_public_key, d.key_counter,
    d.registration_state, d.enabled, d.os_notifications_enabled, d.timezone,
    d.created_at, d.last_seen_at, d.last_push_at, d.last_sweep_push_at
FROM mobile_push_devices d
JOIN users u ON u.id = d.user_id
WHERE d.workspace_id = ?
  AND u.status = 'active'
  AND d.registration_state = 'active'
  AND d.enabled = 1
  AND d.os_notifications_enabled = 1
ORDER BY d.created_at DESC, d.id DESC;

-- name: ListWorkspacesWithActiveMobilePushDevices :many
SELECT DISTINCT d.workspace_id
FROM mobile_push_devices d
JOIN users u ON u.id = d.user_id
WHERE u.status = 'active'
  AND d.registration_state = 'active'
  AND d.enabled = 1
  AND d.os_notifications_enabled = 1
ORDER BY d.workspace_id;

-- name: InsertMobilePushDevice :one
INSERT INTO mobile_push_devices (
    id, user_id, workspace_id, oauth_family_id,
    platform, app_id, apns_environment, device_label,
    token_cipher, token_hash,
    device_public_key_alg, device_public_key, key_counter,
    registration_state, enabled, os_notifications_enabled, timezone,
    created_at, last_seen_at, last_push_at, last_sweep_push_at
) VALUES (
    ?, ?, ?, ?,
    ?, ?, ?, ?,
    ?, ?,
    ?, ?, ?,
    ?, ?, ?, ?,
    ?, ?, NULL, NULL
)
RETURNING
    id, user_id, workspace_id, oauth_family_id,
    platform, app_id, apns_environment, device_label,
    token_cipher, token_hash,
    device_public_key_alg, device_public_key, key_counter,
    registration_state, enabled, os_notifications_enabled, timezone,
    created_at, last_seen_at, last_push_at, last_sweep_push_at;

-- name: UpdateMobilePushDeviceRegistration :one
UPDATE mobile_push_devices
SET platform = sqlc.arg(platform),
    app_id = sqlc.arg(app_id),
    apns_environment = sqlc.arg(apns_environment),
    device_label = sqlc.arg(device_label),
    token_cipher = sqlc.arg(token_cipher),
    token_hash = sqlc.arg(token_hash),
    device_public_key_alg = sqlc.arg(device_public_key_alg),
    device_public_key = sqlc.arg(device_public_key),
    key_counter = sqlc.arg(key_counter),
    registration_state = sqlc.arg(registration_state),
    os_notifications_enabled = sqlc.arg(os_notifications_enabled),
    timezone = CASE WHEN sqlc.arg(timezone) <> '' THEN sqlc.arg(timezone) ELSE timezone END,
    last_seen_at = sqlc.arg(last_seen_at)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id)
RETURNING
    id, user_id, workspace_id, oauth_family_id,
    platform, app_id, apns_environment, device_label,
    token_cipher, token_hash,
    device_public_key_alg, device_public_key, key_counter,
    registration_state, enabled, os_notifications_enabled, timezone,
    created_at, last_seen_at, last_push_at, last_sweep_push_at;

-- name: ActivateMobilePushDevice :one
UPDATE mobile_push_devices
SET registration_state = 'active',
    device_public_key_alg = sqlc.arg(device_public_key_alg),
    device_public_key = sqlc.arg(device_public_key),
    last_seen_at = sqlc.arg(last_seen_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND oauth_family_id = sqlc.arg(oauth_family_id)
  AND token_hash = sqlc.arg(token_hash)
RETURNING
    id, user_id, workspace_id, oauth_family_id,
    platform, app_id, apns_environment, device_label,
    token_cipher, token_hash,
    device_public_key_alg, device_public_key, key_counter,
    registration_state, enabled, os_notifications_enabled, timezone,
    created_at, last_seen_at, last_push_at, last_sweep_push_at;

-- name: UpdateMobilePushDeviceSettings :one
UPDATE mobile_push_devices
SET enabled = sqlc.arg(enabled),
    os_notifications_enabled = sqlc.arg(os_notifications_enabled),
    device_label = sqlc.arg(device_label),
    timezone = sqlc.arg(timezone),
    last_seen_at = sqlc.arg(last_seen_at)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id)
RETURNING
    id, user_id, workspace_id, oauth_family_id,
    platform, app_id, apns_environment, device_label,
    token_cipher, token_hash,
    device_public_key_alg, device_public_key, key_counter,
    registration_state, enabled, os_notifications_enabled, timezone,
    created_at, last_seen_at, last_push_at, last_sweep_push_at;

-- name: TouchMobilePushDeviceLastSeenByFamily :execrows
UPDATE mobile_push_devices
SET last_seen_at = sqlc.arg(last_seen_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND oauth_family_id = sqlc.arg(oauth_family_id)
  AND (last_seen_at IS NULL OR last_seen_at < sqlc.arg(min_stale_before));

-- name: TouchMobilePushDeviceLastPush :exec
UPDATE mobile_push_devices
SET last_push_at = sqlc.arg(last_push_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id);

-- name: TouchMobilePushDeviceLastSweepPush :exec
UPDATE mobile_push_devices
SET last_sweep_push_at = sqlc.arg(last_sweep_push_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id);

-- name: MarkMobilePushDeviceNeedsReregister :execrows
UPDATE mobile_push_devices
SET registration_state = 'needs_reregister'
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND token_hash = sqlc.arg(token_hash)
  AND registration_state <> 'needs_reregister';

-- name: MarkAllMobilePushDevicesNeedsReregister :many
UPDATE mobile_push_devices
SET registration_state = 'needs_reregister'
WHERE registration_state <> 'needs_reregister'
RETURNING id, workspace_id;

-- name: DeleteMobilePushDevice :execrows
DELETE FROM mobile_push_devices
WHERE workspace_id = ? AND id = ?;

-- name: DeleteMobilePushDeviceIfTokenHashMatches :execrows
DELETE FROM mobile_push_devices
WHERE workspace_id = ? AND id = ? AND token_hash = ?;

-- name: DeleteMobilePushDeviceByTokenHash :many
DELETE FROM mobile_push_devices
WHERE token_hash = ?
RETURNING id, workspace_id;

-- name: DeleteMobilePushDevicesByOAuthFamily :many
DELETE FROM mobile_push_devices
WHERE oauth_family_id = ?
RETURNING id, workspace_id;

-- name: DeleteMobilePushDevicesByUserAPIOAuthFamily :many
DELETE FROM mobile_push_devices
WHERE oauth_family_id IN (
    SELECT f.id FROM oauth_families f
    WHERE f.id = ? AND f.user_id = ? AND f.purpose = 'api'
)
RETURNING id, workspace_id;

-- name: DeleteMobilePushDevicesByUserMobileOAuthFamily :many
DELETE FROM mobile_push_devices
WHERE oauth_family_id IN (
    SELECT f.id FROM oauth_families f
    WHERE f.id = ? AND f.user_id = ? AND f.purpose = 'api' AND f.client_id = 'outpost-mobile'
)
RETURNING id, workspace_id;

-- name: DeleteMobilePushDevicesBySessionOAuthFamilies :many
DELETE FROM mobile_push_devices
WHERE oauth_family_id IN (
    SELECT f.id FROM oauth_families f
    WHERE f.session_id = ? AND f.user_id = ? AND f.purpose = 'api'
)
RETURNING id, workspace_id;

-- name: DeleteOtherMobilePushDevicesForUser :many
DELETE FROM mobile_push_devices
WHERE oauth_family_id IN (
    SELECT f.id FROM oauth_families f
    WHERE f.user_id = sqlc.arg(user_id)
      AND f.purpose = 'api'
      AND (f.session_id IS NULL OR f.session_id != CAST(sqlc.arg(session_id) AS TEXT))
)
RETURNING id, workspace_id;

-- name: DeleteOtherMobilePushDevicesExceptFamily :many
DELETE FROM mobile_push_devices
WHERE oauth_family_id IN (
    SELECT f.id FROM oauth_families f
    WHERE f.user_id = sqlc.arg(user_id)
      AND f.purpose = 'api'
      AND f.id != sqlc.arg(keep_family_id)
)
RETURNING id, workspace_id;

-- name: DeleteAllAPIMobilePushDevicesForUser :many
DELETE FROM mobile_push_devices
WHERE oauth_family_id IN (
    SELECT f.id FROM oauth_families f
    WHERE f.user_id = ? AND f.purpose = 'api'
)
RETURNING id, workspace_id;

-- name: PruneInactiveMobilePushDevices :many
DELETE FROM mobile_push_devices
WHERE COALESCE(last_seen_at, created_at) < sqlc.arg(inactive_before)
RETURNING id, workspace_id;

-- name: HasMobilePushDeviceWithPlatformTokenHash :one
SELECT EXISTS (
    SELECT 1 FROM mobile_push_devices
    WHERE platform = ? AND token_hash = ?
) AS present;

-- name: ListMobilePushUnregisterOutbox :many
SELECT id, platform, token_hash, created_at
FROM mobile_push_unregister_outbox
ORDER BY id ASC
LIMIT ?;

-- name: CountMobilePushUnregisterOutbox :one
SELECT COUNT(*) AS count
FROM mobile_push_unregister_outbox;

-- name: DeleteMobilePushUnregisterOutboxByID :execrows
DELETE FROM mobile_push_unregister_outbox
WHERE id = ?;

-- name: DeleteMobilePushUnregisterOutboxByToken :execrows
DELETE FROM mobile_push_unregister_outbox
WHERE platform = ? AND token_hash = ?;

-- name: CountUsers :one
SELECT COUNT(*) FROM users;

-- name: InsertInstanceBootstrap :exec
INSERT INTO instance_bootstrap (id, admin_user_id, source, completed_at)
VALUES (1, ?, ?, ?);

-- name: InsertUser :one
INSERT INTO users (
    id, email, username, display_name, password_hash,
    is_admin, status, storage_slug, created_at, updated_at
) VALUES (
    ?, ?, ?, ?, ?,
    ?, ?, ?, ?, ?
)
RETURNING id, email, username, display_name, password_hash,
    is_admin, status, storage_slug, totp_enabled,
    totp_secret_encrypted, totp_pending_secret_encrypted, totp_last_used_step,
    created_at, updated_at, auth_generation;

-- name: InsertWorkspace :one
INSERT INTO workspaces (id, user_id, created_at)
VALUES (?, ?, ?)
RETURNING id, user_id, created_at;

-- name: GetUserWithWorkspaceByID :one
SELECT u.id, u.email, u.username, u.display_name, u.password_hash,
    u.is_admin, u.status, u.storage_slug, u.totp_enabled,
    u.totp_secret_encrypted, u.totp_pending_secret_encrypted, u.totp_last_used_step,
    u.created_at, u.updated_at, u.auth_generation, w.id AS workspace_id
FROM users u
JOIN workspaces w ON w.user_id = u.id
WHERE u.id = ?;

-- name: GetUserWithWorkspaceByIdentifier :one
SELECT u.id, u.email, u.username, u.display_name, u.password_hash,
    u.is_admin, u.status, u.storage_slug, u.totp_enabled,
    u.totp_secret_encrypted, u.totp_pending_secret_encrypted, u.totp_last_used_step,
    u.created_at, u.updated_at, u.auth_generation, w.id AS workspace_id
FROM users u
JOIN workspaces w ON w.user_id = u.id
WHERE u.email = ? OR u.username = ?;

-- name: UpdateUserPasswordHash :exec
UPDATE users
SET password_hash = ?, updated_at = ?, auth_generation = auth_generation + 1
WHERE id = ?;

-- name: SetUserPendingTOTPSecret :exec
UPDATE users
SET totp_pending_secret_encrypted = ?, updated_at = ?
WHERE id = ?;

-- name: EnableUserTOTP :execrows
UPDATE users
SET totp_enabled = 1,
    auth_generation = auth_generation + 1,
    totp_secret_encrypted = ?,
    totp_pending_secret_encrypted = NULL,
    totp_last_used_step = ?,
    updated_at = ?
WHERE id = ?
  AND totp_enabled = 0
  AND totp_pending_secret_encrypted IS NOT NULL;

-- name: DisableUserTOTP :exec
UPDATE users
SET totp_enabled = 0,
    auth_generation = auth_generation + 1,
    totp_secret_encrypted = NULL,
    totp_pending_secret_encrypted = NULL,
    totp_last_used_step = NULL,
    updated_at = ?
WHERE id = ?;

-- name: ConsumeUserTOTPStep :execrows
UPDATE users
SET totp_last_used_step = ?, updated_at = ?
WHERE id = ?
  AND totp_enabled = 1
  AND (totp_last_used_step IS NULL OR totp_last_used_step < ?);

-- name: DeleteUserRecoveryCodes :exec
DELETE FROM user_recovery_codes
WHERE user_id = ?;

-- name: InsertUserRecoveryCode :exec
INSERT INTO user_recovery_codes (id, user_id, code_hash, created_at)
VALUES (?, ?, ?, ?);

-- name: ConsumeUserRecoveryCode :execrows
UPDATE user_recovery_codes
SET used_at = ?
WHERE user_id = ? AND code_hash = ? AND used_at IS NULL;

-- name: InsertMFAChallenge :exec
INSERT INTO mfa_challenges (
    id, user_id, token_hash, next_url, client_ip, user_agent, created_at, expires_at
) VALUES (
    ?, ?, ?, ?, ?, ?, ?, ?
);

-- name: GetMFAChallengeByTokenHash :one
SELECT id, user_id, token_hash, next_url, client_ip, user_agent, created_at, expires_at, consumed_at
FROM mfa_challenges
WHERE token_hash = ?;

-- name: ConsumeMFAChallenge :execrows
UPDATE mfa_challenges
SET consumed_at = ?
WHERE id = ? AND consumed_at IS NULL AND expires_at > ?;

-- name: DeleteExpiredMFAChallenges :execrows
DELETE FROM mfa_challenges
WHERE expires_at <= ? OR consumed_at IS NOT NULL;

-- name: InsertSession :one
INSERT INTO sessions (
    id, user_id, workspace_id, token_hash, user_agent, client_ip,
    created_at, last_seen_at, idle_expires_at, absolute_expires_at, step_up_at
) VALUES (
    ?, ?, ?, ?, ?, ?,
    ?, ?, ?, ?, ?
)
RETURNING id, user_id, workspace_id, token_hash, user_agent, client_ip,
    created_at, last_seen_at, idle_expires_at, absolute_expires_at, step_up_at, revoked_at;

-- name: GetActiveSessionWithUserByTokenHash :one
SELECT s.id, s.user_id, s.workspace_id, s.user_agent, s.client_ip,
    s.created_at, s.last_seen_at, s.idle_expires_at, s.absolute_expires_at,
    s.step_up_at, s.revoked_at,
    u.is_admin, u.status AS user_status
FROM sessions s
JOIN users u ON u.id = s.user_id
WHERE s.token_hash = ? AND s.revoked_at IS NULL;

-- name: TouchSession :exec
UPDATE sessions
SET last_seen_at = ?, idle_expires_at = ?
WHERE id = ? AND revoked_at IS NULL;

-- name: UpdateSessionStepUp :exec
UPDATE sessions
SET step_up_at = ?
WHERE id = ? AND revoked_at IS NULL;

-- name: RevokeSessionByIDForUser :execrows
UPDATE sessions
SET revoked_at = ?
WHERE id = ? AND user_id = ? AND revoked_at IS NULL;

-- name: ListOtherActiveSessionIDsForUser :many
SELECT id
FROM sessions
WHERE user_id = ? AND id != ? AND revoked_at IS NULL;

-- name: RevokeOtherSessionsForUser :execrows
UPDATE sessions
SET revoked_at = ?
WHERE user_id = ? AND id != ? AND revoked_at IS NULL;

-- name: ListActiveSessionsFirstPage :many
SELECT id, user_id, workspace_id, token_hash, user_agent, client_ip,
    created_at, last_seen_at, idle_expires_at, absolute_expires_at, step_up_at, revoked_at
FROM sessions
WHERE user_id = ?
  AND revoked_at IS NULL
  AND idle_expires_at > ?
  AND absolute_expires_at > ?
ORDER BY created_at DESC, id DESC
LIMIT ?;

-- name: ListActiveSessionsAfterCursor :many
SELECT id, user_id, workspace_id, token_hash, user_agent, client_ip,
    created_at, last_seen_at, idle_expires_at, absolute_expires_at, step_up_at, revoked_at
FROM sessions
WHERE user_id = ?
  AND revoked_at IS NULL
  AND idle_expires_at > ?
  AND absolute_expires_at > ?
  AND (created_at < ? OR (created_at = ? AND id < ?))
ORDER BY created_at DESC, id DESC
LIMIT ?;

-- name: ListActiveDevicesFirstPage :many
SELECT id, kind, status, name, platform, app_version, client_ip, created_at, last_seen_at, idle_expires_at, absolute_expires_at
FROM (
    SELECT
        id,
        CAST(CASE WHEN client_id = 'outpost-drive' THEN 'drive' ELSE 'mobile' END AS TEXT) AS kind,
        CAST('active' AS TEXT) AS status,
        device_name AS name,
        device_platform AS platform,
        app_version,
        last_client_ip AS client_ip,
        created_at,
        CAST(COALESCE(last_seen_at, created_at) AS TEXT) AS last_seen_at,
        idle_expires_at,
        absolute_expires_at
    FROM oauth_families
    WHERE user_id = CAST(sqlc.arg(user_id) AS TEXT)
      AND purpose = 'api'
      AND client_id IN ('outpost-mobile', 'outpost-drive')
      AND (idle_expires_at IS NULL OR idle_expires_at > CAST(sqlc.arg(now) AS TEXT))
      AND (absolute_expires_at IS NULL OR absolute_expires_at > CAST(sqlc.arg(now) AS TEXT))
    UNION ALL
    SELECT
        family_id AS id,
        CAST('drive' AS TEXT) AS kind,
        CAST('locked' AS TEXT) AS status,
        device_name AS name,
        device_platform AS platform,
        app_version,
        CAST('' AS TEXT) AS client_ip,
        created_at,
        CAST(COALESCE(NULLIF(last_seen_at, ''), created_at) AS TEXT) AS last_seen_at,
        CAST(NULL AS TEXT) AS idle_expires_at,
        CAST(NULL AS TEXT) AS absolute_expires_at
    FROM oauth_drive_revocations
    WHERE user_id = CAST(sqlc.arg(user_id) AS TEXT)
      AND action = 'lock'
      AND listed = 1
      AND created_at > CAST(sqlc.arg(revocation_cutoff) AS TEXT)
    UNION ALL
    SELECT
        id,
        CAST('browser' AS TEXT) AS kind,
        CAST('active' AS TEXT) AS status,
        user_agent AS name,
        CAST('' AS TEXT) AS platform,
        CAST('' AS TEXT) AS app_version,
        client_ip,
        created_at,
        last_seen_at,
        NULLIF(idle_expires_at, '') AS idle_expires_at,
        NULLIF(absolute_expires_at, '') AS absolute_expires_at
    FROM sessions
    WHERE user_id = CAST(sqlc.arg(user_id) AS TEXT)
      AND revoked_at IS NULL
      AND idle_expires_at > CAST(sqlc.arg(now) AS TEXT)
      AND absolute_expires_at > CAST(sqlc.arg(now) AS TEXT)
) AS devices
ORDER BY created_at DESC, id DESC
LIMIT sqlc.arg(page_limit);

-- name: ListActiveDevicesAfterCursor :many
SELECT id, kind, status, name, platform, app_version, client_ip, created_at, last_seen_at, idle_expires_at, absolute_expires_at
FROM (
    SELECT
        id,
        CAST(CASE WHEN client_id = 'outpost-drive' THEN 'drive' ELSE 'mobile' END AS TEXT) AS kind,
        CAST('active' AS TEXT) AS status,
        device_name AS name,
        device_platform AS platform,
        app_version,
        last_client_ip AS client_ip,
        created_at,
        CAST(COALESCE(last_seen_at, created_at) AS TEXT) AS last_seen_at,
        idle_expires_at,
        absolute_expires_at
    FROM oauth_families
    WHERE user_id = CAST(sqlc.arg(user_id) AS TEXT)
      AND purpose = 'api'
      AND client_id IN ('outpost-mobile', 'outpost-drive')
      AND (idle_expires_at IS NULL OR idle_expires_at > CAST(sqlc.arg(now) AS TEXT))
      AND (absolute_expires_at IS NULL OR absolute_expires_at > CAST(sqlc.arg(now) AS TEXT))
      AND (created_at < CAST(sqlc.arg(cursor_created_at) AS TEXT)
           OR (created_at = CAST(sqlc.arg(cursor_created_at) AS TEXT) AND id < CAST(sqlc.arg(cursor_id) AS TEXT)))
    UNION ALL
    SELECT
        family_id AS id,
        CAST('drive' AS TEXT) AS kind,
        CAST('locked' AS TEXT) AS status,
        device_name AS name,
        device_platform AS platform,
        app_version,
        CAST('' AS TEXT) AS client_ip,
        created_at,
        CAST(COALESCE(NULLIF(last_seen_at, ''), created_at) AS TEXT) AS last_seen_at,
        CAST(NULL AS TEXT) AS idle_expires_at,
        CAST(NULL AS TEXT) AS absolute_expires_at
    FROM oauth_drive_revocations
    WHERE user_id = CAST(sqlc.arg(user_id) AS TEXT)
      AND action = 'lock'
      AND listed = 1
      AND created_at > CAST(sqlc.arg(revocation_cutoff) AS TEXT)
      AND (created_at < CAST(sqlc.arg(cursor_created_at) AS TEXT)
           OR (created_at = CAST(sqlc.arg(cursor_created_at) AS TEXT) AND family_id < CAST(sqlc.arg(cursor_id) AS TEXT)))
    UNION ALL
    SELECT
        id,
        CAST('browser' AS TEXT) AS kind,
        CAST('active' AS TEXT) AS status,
        user_agent AS name,
        CAST('' AS TEXT) AS platform,
        CAST('' AS TEXT) AS app_version,
        client_ip,
        created_at,
        last_seen_at,
        NULLIF(idle_expires_at, '') AS idle_expires_at,
        NULLIF(absolute_expires_at, '') AS absolute_expires_at
    FROM sessions
    WHERE user_id = CAST(sqlc.arg(user_id) AS TEXT)
      AND revoked_at IS NULL
      AND idle_expires_at > CAST(sqlc.arg(now) AS TEXT)
      AND absolute_expires_at > CAST(sqlc.arg(now) AS TEXT)
      AND (created_at < CAST(sqlc.arg(cursor_created_at) AS TEXT)
           OR (created_at = CAST(sqlc.arg(cursor_created_at) AS TEXT) AND id < CAST(sqlc.arg(cursor_id) AS TEXT)))
) AS devices
ORDER BY created_at DESC, id DESC
LIMIT sqlc.arg(page_limit);

-- name: DeleteExpiredOrRevokedSessions :execrows
DELETE FROM sessions
WHERE revoked_at IS NOT NULL OR idle_expires_at <= ? OR absolute_expires_at <= ?;

-- name: ListUserSecurityActivityFirstPage :many
SELECT id, workspace_id, actor_type, actor_id, action,
    target_type, target_id, client_ip, metadata_json, created_at
FROM audit_logs
WHERE workspace_id = ?
  AND (action LIKE 'auth.%' OR action LIKE 'app_password.%' OR action LIKE 'share.%' OR action LIKE 'mcp.%')
ORDER BY created_at DESC, id DESC
LIMIT ?;

-- name: ListUserSecurityActivityAfterCursor :many
SELECT id, workspace_id, actor_type, actor_id, action,
    target_type, target_id, client_ip, metadata_json, created_at
FROM audit_logs
WHERE workspace_id = ?
  AND (action LIKE 'auth.%' OR action LIKE 'app_password.%' OR action LIKE 'share.%' OR action LIKE 'mcp.%')
  AND (created_at < ? OR (created_at = ? AND id < ?))
ORDER BY created_at DESC, id DESC
LIMIT ?;

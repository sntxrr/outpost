-- name: GetOAuthClient :one
SELECT * FROM oauth_clients WHERE id = ?;

-- name: InsertOAuthApproval :exec
INSERT INTO oauth_approvals (
    approval_hash, client_id, session_id, redirect_uri, challenge, scopes, state,
    device_name, device_platform, app_version, expires_at
)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);

-- name: TakeOAuthApproval :one
DELETE FROM oauth_approvals
WHERE approval_hash = ? AND session_id = ? AND purpose = 'api' AND expires_at > sqlc.arg(now)
RETURNING *;

-- name: DeleteExpiredOAuthApprovals :execrows
DELETE FROM oauth_approvals WHERE expires_at <= ?;

-- name: InsertOAuthCode :exec
INSERT INTO oauth_auth_codes (
    code_hash, client_id, session_id, redirect_uri, challenge, scopes,
    device_name, device_platform, app_version, expires_at
)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);

-- name: GetOAuthCode :one
SELECT c.*, s.user_id, s.workspace_id
FROM oauth_auth_codes c JOIN sessions s ON s.id = c.session_id
WHERE c.code_hash = ?;

-- name: MarkOAuthCodeUsed :exec
UPDATE oauth_auth_codes SET family_id = ? WHERE code_hash = ?;

-- name: InsertOAuthFamily :exec
INSERT INTO oauth_families (
    id, client_id, user_id, session_id,
    idle_expires_at, absolute_expires_at,
    created_at, device_name, device_platform, app_version, last_seen_at, last_client_ip
)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);

-- name: InsertOAuthToken :exec
INSERT INTO oauth_tokens (token_hash, family_id, kind, expires_at, scopes, parent_refresh_hash)
VALUES (?, ?, ?, ?, ?, ?);

-- name: GetOAuthTokenByHash :one
SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = ?;

-- name: DeleteOAuthTokenByHash :exec
DELETE FROM oauth_tokens WHERE token_hash = ? AND kind = ?;

-- name: GetOAuthCredential :one
SELECT t.*, f.client_id, f.user_id, f.purpose, f.resource, f.idle_expires_at, f.absolute_expires_at,
    f.device_name, f.device_platform, f.app_version,
    u.is_admin, u.mcp_enabled, w.id AS workspace_id
FROM oauth_tokens t
JOIN oauth_families f ON f.id = t.family_id
JOIN users u ON u.id = f.user_id AND u.status = 'active'
JOIN workspaces w ON w.user_id = u.id
WHERE t.token_hash = ? AND t.kind = ?;

-- name: RotateOAuthRefresh :exec
UPDATE oauth_tokens
SET rotated_at = ?, retry_envelope = ?, retry_attempt_id = ?, parent_refresh_hash = NULL
WHERE token_hash = ?;

-- name: UpdateOAuthRetryEnvelope :exec
UPDATE oauth_tokens
SET retry_envelope = ?
WHERE token_hash = ? AND retry_envelope IS NOT NULL;

-- name: ClearOAuthRetryEnvelopeByHash :execrows
UPDATE oauth_tokens
SET retry_envelope = NULL, retry_attempt_id = NULL
WHERE token_hash = ? AND (retry_envelope IS NOT NULL OR retry_attempt_id IS NOT NULL);

-- name: ClearOAuthTokenParentRefreshHash :exec
UPDATE oauth_tokens
SET parent_refresh_hash = NULL
WHERE token_hash = ? AND parent_refresh_hash IS NOT NULL;

-- name: TouchOAuthFamily :exec
UPDATE oauth_families
SET idle_expires_at = sqlc.arg(idle_expires_at),
    last_seen_at = sqlc.arg(last_seen_at),
    last_client_ip = COALESCE(NULLIF(CAST(sqlc.arg(last_client_ip) AS TEXT), ''), last_client_ip),
    device_name = COALESCE(NULLIF(CAST(sqlc.arg(device_name) AS TEXT), ''), device_name),
    device_platform = COALESCE(NULLIF(CAST(sqlc.arg(device_platform) AS TEXT), ''), device_platform),
    app_version = COALESCE(NULLIF(CAST(sqlc.arg(app_version) AS TEXT), ''), app_version)
WHERE id = sqlc.arg(id);

-- name: DeleteOAuthFamilyReturning :one
DELETE FROM oauth_families
WHERE id = ?
RETURNING id, client_id, user_id, purpose, device_platform;

-- name: DeleteUserAPIOAuthFamilyReturning :one
DELETE FROM oauth_families
WHERE id = ? AND user_id = ? AND purpose = 'api'
RETURNING id, client_id, user_id, purpose, device_platform;

-- name: DeleteUserMobileOAuthFamilyReturning :one
DELETE FROM oauth_families
WHERE id = ? AND user_id = ? AND purpose = 'api' AND client_id = 'outpost-mobile'
RETURNING id, client_id, user_id, purpose, device_platform;

-- name: DeleteOAuthFamiliesForSession :many
DELETE FROM oauth_families
WHERE session_id = ? AND user_id = ? AND purpose = 'api'
RETURNING id, client_id, user_id, purpose, device_platform;

-- name: DeleteOtherOAuthFamiliesForUser :many
DELETE FROM oauth_families
WHERE user_id = sqlc.arg(user_id)
  AND purpose = 'api'
  AND (session_id IS NULL OR session_id != CAST(sqlc.arg(session_id) AS TEXT))
RETURNING id, client_id, user_id, purpose, device_platform;

-- name: DeleteAPIOAuthFamiliesForUser :many
DELETE FROM oauth_families
WHERE user_id = ? AND purpose = 'api'
RETURNING id, client_id, user_id, purpose, device_platform;

-- name: DeleteExpiredOAuthCodes :execrows
DELETE FROM oauth_auth_codes WHERE expires_at <= ?;

-- name: DeleteExpiredOAuthAccess :execrows
DELETE FROM oauth_tokens WHERE kind = 'access' AND expires_at <= ?;

-- Daily expiry pruning silently deletes expired desktop and MCP OAuth families
-- (without audit logs or Push Relay hooks). Mobile offline_access families store
-- NULL idle/absolute expiry columns and are never pruned here.
-- name: DeleteExpiredOAuthFamilies :execrows
DELETE FROM oauth_families
WHERE (
    (idle_expires_at IS NOT NULL AND idle_expires_at <= CAST(sqlc.arg(now) AS TEXT))
    OR (absolute_expires_at IS NOT NULL AND absolute_expires_at <= CAST(sqlc.arg(now) AS TEXT))
)
AND NOT EXISTS (SELECT 1 FROM oauth_tokens WHERE family_id = oauth_families.id AND kind = 'access');

-- name: ClearOAuthRetryEnvelopes :execrows
UPDATE oauth_tokens
SET retry_envelope = NULL, retry_attempt_id = NULL
WHERE retry_envelope IS NOT NULL
  AND rotated_at IS NOT NULL
  AND (
      (
          EXISTS (SELECT 1 FROM oauth_families f WHERE f.id = oauth_tokens.family_id AND f.client_id = 'outpost-mobile')
          AND rotated_at <= CAST(sqlc.arg(mobile_before) AS TEXT)
      )
      OR (
          NOT EXISTS (SELECT 1 FROM oauth_families f WHERE f.id = oauth_tokens.family_id AND f.client_id = 'outpost-mobile')
          AND rotated_at <= CAST(sqlc.arg(default_before) AS TEXT)
      )
  );

-- name: FindOAuthTokenFamily :one
SELECT f.id, f.user_id, f.purpose, w.id AS workspace_id
FROM oauth_tokens t
JOIN oauth_families f ON f.id = t.family_id
JOIN workspaces w ON w.user_id = f.user_id
WHERE f.client_id = sqlc.arg(client_id)
    AND (t.token_hash = sqlc.arg(access_hash) OR t.token_hash = sqlc.arg(refresh_hash));

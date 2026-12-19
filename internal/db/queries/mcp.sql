-- name: GetUserMCPEnabled :one
SELECT mcp_enabled FROM users WHERE id = ?;

-- name: SetUserMCPEnabled :exec
UPDATE users SET mcp_enabled = ?, updated_at = ? WHERE id = ?;

-- name: CountMCPEnabledUsers :one
SELECT COUNT(*) FROM users WHERE mcp_enabled = 1;

-- name: CountMCPAffectedUsers :one
SELECT COUNT(*) FROM users u
WHERE u.mcp_enabled = 1
   OR EXISTS (SELECT 1 FROM mcp_connections c WHERE c.user_id = u.id)
   OR EXISTS (SELECT 1 FROM mcp_access_tokens t WHERE t.user_id = u.id);

-- name: InsertMCPConnection :one
INSERT INTO mcp_connections (
    id, user_id, workspace_id, oauth_family_id, client_id,
    display_name, redirect_uri, permissions_json, allowed_identity_ids_json,
    created_at, updated_at, max_expires_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
RETURNING *;

-- name: GetMCPConnectionByID :one
SELECT * FROM mcp_connections WHERE id = ? AND user_id = ?;

-- name: GetMCPConnectionByWorkspaceAndID :one
SELECT * FROM mcp_connections WHERE workspace_id = ? AND id = ?;

-- name: GetMCPConnectionByFamilyID :one
SELECT * FROM mcp_connections WHERE oauth_family_id = ?;

-- name: ListMCPConnectionsForUser :many
SELECT
    c.id, c.user_id, c.workspace_id, c.oauth_family_id, c.client_id,
    c.display_name, c.redirect_uri, c.permissions_json, c.allowed_identity_ids_json,
    c.created_at, c.updated_at, c.last_used_at, c.max_expires_at,
    oc.registration_type, oc.client_name, oc.metadata_origin,
    f.idle_expires_at, f.absolute_expires_at
FROM mcp_connections c
JOIN oauth_clients oc ON oc.id = c.client_id
JOIN oauth_families f ON f.id = c.oauth_family_id
WHERE c.user_id = ?
ORDER BY c.created_at DESC, c.id DESC;

-- name: UpdateMCPConnectionPermissions :one
UPDATE mcp_connections
SET permissions_json = ?, allowed_identity_ids_json = ?, updated_at = ?
WHERE id = ? AND user_id = ?
RETURNING *;

-- name: RenameMCPConnection :one
UPDATE mcp_connections
SET display_name = ?, updated_at = ?
WHERE id = ? AND user_id = ?
RETURNING *;

-- name: TouchMCPConnection :exec
UPDATE mcp_connections
SET last_used_at = ?
WHERE id = ? AND (last_used_at IS NULL OR last_used_at < sqlc.arg(last_used_at));

-- name: CountMCPConnectionsForUser :one
SELECT COUNT(*) FROM mcp_connections WHERE user_id = ?;

-- name: CountAllMCPConnections :one
SELECT COUNT(*) FROM mcp_connections;

-- name: DeleteMCPConnectionOAuthFamily :many
DELETE FROM oauth_families
WHERE id = (
    SELECT c.oauth_family_id FROM mcp_connections c WHERE c.id = sqlc.arg(id) AND c.user_id = sqlc.arg(user_id)
) AND purpose = 'mcp'
RETURNING id;

-- name: DeleteUserMCPOAuthFamilies :many
DELETE FROM oauth_families WHERE user_id = ? AND purpose = 'mcp' RETURNING id;

-- name: DeleteAllMCPOAuthFamilies :many
DELETE FROM oauth_families WHERE purpose = 'mcp' RETURNING id;

-- name: InsertMCPAccessToken :one
INSERT INTO mcp_access_tokens (
    id, user_id, workspace_id, prefix, secret_mac, key_id,
    label, permissions_json, allowed_identity_ids_json, expires_at,
    created_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
RETURNING *;

-- name: GetMCPAccessTokenByID :one
SELECT * FROM mcp_access_tokens WHERE id = ? AND user_id = ?;

-- name: GetMCPAccessTokenByWorkspaceAndID :one
SELECT * FROM mcp_access_tokens WHERE workspace_id = ? AND id = ?;

-- name: GetMCPAccessTokenCredentialByPrefix :one
SELECT
    t.id, t.user_id, t.workspace_id, t.prefix, t.secret_mac, t.key_id,
    t.label, t.permissions_json, t.allowed_identity_ids_json, t.expires_at,
    u.status AS user_status, u.is_admin, u.mcp_enabled
FROM mcp_access_tokens t
JOIN users u ON u.id = t.user_id
WHERE t.prefix = ?;

-- name: ListMCPAccessTokensForUser :many
SELECT
    id, user_id, workspace_id, label, permissions_json, allowed_identity_ids_json,
    expires_at, created_at, updated_at, last_used_at
FROM mcp_access_tokens
WHERE user_id = ?
ORDER BY created_at DESC, id DESC;

-- name: UpdateMCPAccessTokenPermissions :one
UPDATE mcp_access_tokens
SET permissions_json = ?, allowed_identity_ids_json = ?, updated_at = ?
WHERE id = ? AND user_id = ?
RETURNING *;

-- name: RenameMCPAccessToken :one
UPDATE mcp_access_tokens
SET label = ?, updated_at = ?
WHERE id = ? AND user_id = ?
RETURNING *;

-- name: TouchMCPAccessToken :exec
UPDATE mcp_access_tokens
SET last_used_at = ?
WHERE id = ? AND (last_used_at IS NULL OR last_used_at < sqlc.arg(last_used_at));

-- name: DeleteMCPAccessToken :execrows
DELETE FROM mcp_access_tokens WHERE id = ? AND user_id = ?;

-- name: DeleteUserMCPAccessTokens :execrows
DELETE FROM mcp_access_tokens WHERE user_id = ?;

-- name: DeleteAllMCPAccessTokens :execrows
DELETE FROM mcp_access_tokens;

-- name: CountMCPAccessTokensForUser :one
SELECT COUNT(*) FROM mcp_access_tokens WHERE user_id = ?;

-- name: CountAllMCPAccessTokens :one
SELECT COUNT(*) FROM mcp_access_tokens;

-- name: DeleteExpiredMCPAccessTokens :execrows
DELETE FROM mcp_access_tokens WHERE expires_at IS NOT NULL AND expires_at <= ?;

-- name: UpsertMCPOAuthClient :one
INSERT INTO oauth_clients (
    id, redirect_uri, loopback, redirect_uris_json, purpose, registration_type,
    client_name, client_uri, logo_uri, metadata_origin, grant_types_json,
    created_at, approved_at, last_used_at
) VALUES (?, ?, ?, ?, 'mcp', ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (id) DO UPDATE SET
    redirect_uri = excluded.redirect_uri,
    loopback = excluded.loopback,
    redirect_uris_json = excluded.redirect_uris_json,
    client_name = excluded.client_name,
    client_uri = excluded.client_uri,
    logo_uri = excluded.logo_uri,
    metadata_origin = excluded.metadata_origin,
    grant_types_json = excluded.grant_types_json,
    approved_at = COALESCE(oauth_clients.approved_at, excluded.approved_at),
    last_used_at = COALESCE(excluded.last_used_at, oauth_clients.last_used_at)
WHERE oauth_clients.purpose = 'mcp'
RETURNING *;

-- name: InsertDCROAuthClient :one
INSERT INTO oauth_clients (
    id, redirect_uri, loopback, redirect_uris_json, purpose, registration_type,
    client_name, client_uri, logo_uri, metadata_origin, grant_types_json,
    created_at, approved_at, last_used_at
) VALUES (?, ?, ?, ?, 'mcp', 'dcr', ?, ?, ?, '', ?, ?, NULL, NULL)
RETURNING *;

-- name: MarkOAuthClientApproved :exec
UPDATE oauth_clients
SET approved_at = COALESCE(approved_at, ?), last_used_at = ?
WHERE id = ?;

-- name: TouchOAuthClient :exec
UPDATE oauth_clients
SET last_used_at = ?
WHERE id = ?;

-- name: CountActiveDCRClients :one
SELECT COUNT(*) FROM oauth_clients WHERE registration_type = 'dcr' AND purpose = 'mcp';

-- name: DeleteUnapprovedDCRClientsBefore :execrows
DELETE FROM oauth_clients
WHERE registration_type = 'dcr'
  AND purpose = 'mcp'
  AND approved_at IS NULL
  AND oauth_clients.created_at <= ?
  AND NOT EXISTS (SELECT 1 FROM oauth_families f WHERE f.client_id = oauth_clients.id)
  AND NOT EXISTS (SELECT 1 FROM oauth_auth_codes c WHERE c.client_id = oauth_clients.id);

-- name: DeleteIdleDCRClientsBefore :execrows
DELETE FROM oauth_clients
WHERE registration_type = 'dcr'
  AND purpose = 'mcp'
  AND COALESCE(oauth_clients.last_used_at, oauth_clients.approved_at, oauth_clients.created_at) <= ?
  AND NOT EXISTS (SELECT 1 FROM oauth_families f WHERE f.client_id = oauth_clients.id)
  AND NOT EXISTS (SELECT 1 FROM oauth_auth_codes c WHERE c.client_id = oauth_clients.id);

-- name: InsertMCPOAuthApproval :exec
INSERT INTO oauth_approvals (
    approval_hash, client_id, session_id, redirect_uri, challenge, scopes, state,
    purpose, resource, cimd_metadata_json, selected_permissions_json,
    allowed_identity_ids_json, display_name, expires_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);

-- name: GetOAuthApproval :one
SELECT * FROM oauth_approvals
WHERE approval_hash = ? AND session_id = ? AND expires_at > sqlc.arg(now);

-- name: UpdateOAuthApprovalSelection :execrows
UPDATE oauth_approvals
SET selected_permissions_json = ?, allowed_identity_ids_json = ?, display_name = ?
WHERE approval_hash = ? AND session_id = ? AND purpose = 'mcp' AND expires_at > sqlc.arg(now);

-- name: InsertMCPOAuthCode :exec
INSERT INTO oauth_auth_codes (
    code_hash, client_id, session_id, redirect_uri, challenge, scopes,
    purpose, resource, permissions_json, allowed_identity_ids_json, display_name, expires_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);

-- name: InsertMCPOAuthFamily :exec
INSERT INTO oauth_families (
    id, client_id, user_id, session_id, purpose, resource, idle_expires_at, absolute_expires_at, created_at
) VALUES (?, ?, ?, NULL, 'mcp', ?, ?, ?, ?);

-- name: DeleteUserPendingMCPApprovals :execrows
DELETE FROM oauth_approvals
WHERE purpose = 'mcp'
  AND session_id IN (SELECT id FROM sessions WHERE user_id = ?);

-- name: DeleteUserPendingMCPCodes :execrows
DELETE FROM oauth_auth_codes
WHERE purpose = 'mcp'
  AND session_id IN (SELECT id FROM sessions WHERE user_id = ?);

-- name: DeleteAllPendingMCPApprovals :execrows
DELETE FROM oauth_approvals WHERE purpose = 'mcp';

-- name: DeleteAllPendingMCPCodes :execrows
DELETE FROM oauth_auth_codes WHERE purpose = 'mcp';

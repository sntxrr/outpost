-- name: ListUsersMissingDEK :many
SELECT u.id
FROM users u
LEFT JOIN encryption_keys k ON k.owner_id = u.id
WHERE k.owner_id IS NULL
ORDER BY u.id;

-- name: InvalidateWorkspaceIdempotencyResponses :exec
UPDATE idempotency_keys
SET response_body = x''
WHERE workspace_id = ?;

-- name: ClearStoredOIDCClientSecret :execrows
DELETE FROM instance_settings
WHERE key = 'auth.oidc.client_secret' AND value <> '';

-- name: ClearStoredSMTPPassword :execrows
DELETE FROM instance_settings
WHERE key = 'smtp.password' AND value <> '';

-- name: DeleteOIDCLogoutHints :exec
DELETE FROM oidc_sessions;

-- name: ClearAllOAuthRetryEnvelopes :exec
UPDATE oauth_tokens
SET retry_envelope = NULL, retry_attempt_id = NULL
WHERE retry_envelope IS NOT NULL OR retry_attempt_id IS NOT NULL;

-- name: ListAppPasswordKeyIDs :many
SELECT DISTINCT key_id FROM app_passwords ORDER BY key_id;

-- name: ListAppPasswordWorkspacesForMasterKey :many
SELECT DISTINCT w.id
FROM app_passwords a
JOIN workspaces w ON w.user_id = a.user_id
WHERE a.key_id = ?
ORDER BY w.id;

-- name: DeleteAppPasswordsForMasterKey :execrows
DELETE FROM app_passwords WHERE key_id = ?;

-- name: ListMCPAccessTokenKeyIDs :many
SELECT DISTINCT key_id FROM mcp_access_tokens ORDER BY key_id;

-- name: ListMCPAccessTokenWorkspacesForMasterKey :many
SELECT DISTINCT workspace_id
FROM mcp_access_tokens
WHERE key_id = ?
ORDER BY workspace_id;

-- name: DeleteMCPAccessTokensForMasterKey :execrows
DELETE FROM mcp_access_tokens WHERE key_id = ?;

-- name: RevokePendingS3InvitesForRecovery :execrows
UPDATE invites
SET revoked_at = ?
WHERE used_at IS NULL
  AND revoked_at IS NULL
  AND expires_at > sqlc.arg(now)
  AND id IN (SELECT invite_id FROM invite_storage_assignments WHERE backend = 's3');

-- name: DeleteS3InviteStorageAssignments :execrows
DELETE FROM invite_storage_assignments WHERE backend = 's3';

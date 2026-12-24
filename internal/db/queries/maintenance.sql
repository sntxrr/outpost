-- name: DeleteExpiredIdempotencyKeys :execrows
DELETE FROM idempotency_keys
WHERE expires_at <= ?;

-- name: InsertIdempotencyKey :exec
INSERT INTO idempotency_keys (
    workspace_id, method, path, key, request_hash,
    response_status, response_headers_json, response_body,
    created_at, expires_at
) VALUES (
    ?, ?, ?, ?, ?,
    ?, ?, ?,
    ?, ?
);

-- name: UpdateIdempotencyKeyResponse :exec
UPDATE idempotency_keys
SET response_status = ?, response_headers_json = ?, response_body = ?
WHERE workspace_id = ? AND method = ? AND path = ? AND key = ?;

-- name: GetIdempotencyKey :one
SELECT workspace_id, method, path, key, request_hash,
    response_status, response_headers_json, response_body,
    created_at, expires_at
FROM idempotency_keys
WHERE workspace_id = ? AND method = ? AND path = ? AND key = ?;

-- name: InsertAuditLog :exec
INSERT INTO audit_logs (
    id, workspace_id, actor_type, actor_id, action,
    target_type, target_id, client_ip, metadata_json, created_at
) VALUES (
    ?, ?, ?, ?, ?,
    ?, ?, ?, ?, ?
);

-- name: DeleteAuditLogsBefore :execrows
DELETE FROM audit_logs
WHERE created_at < ?;

-- name: CountAuditLogs :one
SELECT COUNT(*) FROM audit_logs;

-- name: CountIdempotencyKeys :one
SELECT COUNT(*) FROM idempotency_keys;

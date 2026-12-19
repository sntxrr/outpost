-- name: InsertMobilePairingCode :exec
INSERT INTO mobile_pairing_codes (
    id, user_id, workspace_id, session_id, auth_generation, code_hash, created_at, expires_at
) VALUES (
    ?, ?, ?, ?, ?, ?, ?, ?
);

-- name: ConsumeMobilePairingCode :one
DELETE FROM mobile_pairing_codes
WHERE code_hash = ?
  AND expires_at > sqlc.arg(now)
RETURNING id, user_id, workspace_id, session_id, auth_generation, code_hash, created_at, expires_at;

-- name: DeleteUserMobilePairingCodes :exec
DELETE FROM mobile_pairing_codes
WHERE user_id = ?;

-- name: DeleteSessionMobilePairingCodes :exec
DELETE FROM mobile_pairing_codes
WHERE session_id = ?;

-- name: DeleteExpiredMobilePairingCodes :execrows
DELETE FROM mobile_pairing_codes
WHERE expires_at <= ?;

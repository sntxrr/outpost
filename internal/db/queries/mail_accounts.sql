-- name: CreateMailAccount :one
INSERT INTO mail_accounts (
    id, workspace_id, name, email, color, provider, protocol, auth_kind,
    imap_host, imap_port, imap_security, imap_username,
    smtp_host, smtp_port, smtp_security, smtp_username,
    saves_sent_mail, tls_pinned_cert_pem, tls_pinned_cert_sha256,
    credential_cipher, state, last_error, last_synced_at,
    sort_position, version, created_at, updated_at
) VALUES (
    sqlc.arg(id), sqlc.arg(workspace_id), sqlc.arg(name), sqlc.arg(email), sqlc.arg(color),
    sqlc.arg(provider), sqlc.arg(protocol), sqlc.arg(auth_kind),
    sqlc.arg(imap_host), sqlc.arg(imap_port), sqlc.arg(imap_security), sqlc.arg(imap_username),
    sqlc.arg(smtp_host), sqlc.arg(smtp_port), sqlc.arg(smtp_security), sqlc.arg(smtp_username),
    sqlc.arg(saves_sent_mail), sqlc.arg(tls_pinned_cert_pem), sqlc.arg(tls_pinned_cert_sha256),
    sqlc.arg(credential_cipher), sqlc.arg(state), sqlc.arg(last_error), sqlc.arg(last_synced_at),
    (SELECT COALESCE(MAX(sort_position) + 1, 0) FROM mail_accounts WHERE workspace_id = sqlc.arg(workspace_id)),
    1, sqlc.arg(created_at), sqlc.arg(updated_at)
)
RETURNING *;

-- name: GetMailAccount :one
SELECT *
FROM mail_accounts
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);

-- name: ListMailAccounts :many
SELECT *
FROM mail_accounts
WHERE workspace_id = sqlc.arg(workspace_id)
  AND (
      CAST(sqlc.arg(after_id) AS TEXT) = ''
      OR sort_position > sqlc.arg(after_sort_position)
      OR (sort_position = sqlc.arg(after_sort_position) AND id > CAST(sqlc.arg(after_id) AS TEXT))
  )
ORDER BY sort_position ASC, id ASC
LIMIT sqlc.arg(page_size);

-- name: ListAllMailAccounts :many
SELECT *
FROM mail_accounts
WHERE workspace_id = sqlc.arg(workspace_id)
ORDER BY sort_position ASC, id ASC;

-- name: UpdateMailAccountSortPosition :one
UPDATE mail_accounts
SET sort_position = sqlc.arg(sort_position),
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id)
RETURNING *;

-- name: UpdateMailAccount :one
UPDATE mail_accounts
SET name = sqlc.arg(name),
    color = sqlc.arg(color),
    saves_sent_mail = sqlc.arg(saves_sent_mail),
    tls_pinned_cert_pem = sqlc.arg(tls_pinned_cert_pem),
    tls_pinned_cert_sha256 = sqlc.arg(tls_pinned_cert_sha256),
    local_copy_window = sqlc.arg(local_copy_window),
    include_in_all_inboxes = sqlc.arg(include_in_all_inboxes),
    plain_text_default = sqlc.arg(plain_text_default),
    search_all_mail = sqlc.arg(search_all_mail),
    search_all_mail_generation = sqlc.arg(search_all_mail_generation),
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id)
RETURNING *;

-- name: ClearUnreadableMailCredentials :execrows
UPDATE mail_accounts
SET credential_cipher = '',
    credential_generation = credential_generation + 1,
    state = 'reauthorization_required',
    last_error = 'The saved credentials could not be recovered. Reconnect this Mail Account to resume sync.',
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id IN (SELECT id FROM workspaces WHERE user_id = sqlc.arg(user_id))
  AND (credential_cipher <> '' OR state <> 'reauthorization_required');

-- name: GetMailAccountAuthFilter :one
SELECT *
FROM mail_account_auth_filters
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id);

-- name: ListMailAccountAuthFiltersForWorkspace :many
SELECT *
FROM mail_account_auth_filters
WHERE workspace_id = sqlc.arg(workspace_id);

-- name: UpsertMailAccountAuthFilter :one
INSERT INTO mail_account_auth_filters (
    workspace_id,
    mail_account_id,
    trusted_authserv_id,
    learned_at,
    recent_top_authserv_json,
    candidate_authserv_id,
    agreement_count,
    agreed_domains_json,
    seen_messages_json,
    updated_at
) VALUES (
    sqlc.arg(workspace_id),
    sqlc.arg(mail_account_id),
    sqlc.arg(trusted_authserv_id),
    sqlc.arg(learned_at),
    sqlc.arg(recent_top_authserv_json),
    sqlc.arg(candidate_authserv_id),
    sqlc.arg(agreement_count),
    sqlc.arg(agreed_domains_json),
    sqlc.arg(seen_messages_json),
    sqlc.arg(updated_at)
)
ON CONFLICT(workspace_id, mail_account_id) DO UPDATE SET
    trusted_authserv_id = excluded.trusted_authserv_id,
    learned_at = excluded.learned_at,
    recent_top_authserv_json = excluded.recent_top_authserv_json,
    candidate_authserv_id = excluded.candidate_authserv_id,
    agreement_count = excluded.agreement_count,
    agreed_domains_json = excluded.agreed_domains_json,
    seen_messages_json = excluded.seen_messages_json,
    updated_at = excluded.updated_at
RETURNING *;

-- name: DeleteMailAccountAuthFilter :execrows
DELETE FROM mail_account_auth_filters
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id);

-- name: UpdateMailMessageAuthResults :exec
UPDATE mail_messages
SET auth_dmarc_pass = CASE WHEN auth_dmarc_pass = 0 THEN sqlc.arg(auth_dmarc_pass) ELSE auth_dmarc_pass END,
    auth_bimi_selector = CASE WHEN auth_bimi_selector = '' THEN sqlc.arg(auth_bimi_selector) ELSE auth_bimi_selector END,
    auth_sender_verified = CASE WHEN auth_sender_verified = 0 THEN sqlc.arg(auth_sender_verified) ELSE auth_sender_verified END,
    list_unsubscribe_dkim_ok = CASE WHEN list_unsubscribe_dkim_ok = 0 THEN sqlc.arg(list_unsubscribe_dkim_ok) ELSE list_unsubscribe_dkim_ok END
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id);

-- name: ListRecentCachedIncomingMessagesForAccount :many
SELECT m.id, m.raw_blob_sha256, m.auth_sender_verified, f.role AS folder_role
FROM mail_messages m
JOIN mail_folders f
  ON f.workspace_id = m.workspace_id
 AND f.id = m.folder_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.mail_account_id = sqlc.arg(mail_account_id)
  AND m.is_draft = 0
  AND m.raw_blob_sha256 <> ''
  AND f.role NOT IN ('spam', 'trash', 'drafts', 'sent')
ORDER BY m.received_at DESC, m.id DESC
LIMIT sqlc.arg(page_limit);

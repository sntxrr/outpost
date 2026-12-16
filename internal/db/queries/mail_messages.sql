-- name: GetMailAccountForSync :one
SELECT
    m.*,
    u.id AS user_id,
    u.status AS user_status,
    CAST(coalesce(s.poll_interval_minutes, 15) AS INTEGER) AS poll_interval_minutes,
    CAST(coalesce(s.last_attempt_at, '') AS TEXT) AS last_attempt_at,
    s.job_id AS sync_job_id
FROM mail_accounts m
JOIN workspaces w ON w.id = m.workspace_id
JOIN users u ON u.id = w.user_id
LEFT JOIN mail_account_sync_state s ON s.mail_account_id = m.id
WHERE m.workspace_id = sqlc.arg(workspace_id) AND m.id = sqlc.arg(id);

-- name: ListDueMailAccounts :many
SELECT
    m.id,
    m.workspace_id,
    CAST(coalesce(s.poll_interval_minutes, 15) AS INTEGER) AS poll_interval_minutes,
    CAST(coalesce(s.last_attempt_at, '') AS TEXT) AS last_attempt_at
FROM mail_accounts m
JOIN workspaces w ON w.id = m.workspace_id
JOIN users u ON u.id = w.user_id
LEFT JOIN mail_account_sync_state s ON s.mail_account_id = m.id
LEFT JOIN jobs j ON j.id = s.job_id AND j.workspace_id = m.workspace_id
WHERE m.protocol IN ('imap', 'pop3')
  AND u.status = 'active'
  AND m.credential_cipher <> ''
  AND m.state <> 'reauthorization_required'
  AND coalesce(j.status, '') NOT IN ('queued', 'running')
ORDER BY coalesce(s.last_attempt_at, '') ASC, m.id ASC
LIMIT 100;

-- name: ListIdleMailAccounts :many
-- Mail Accounts that may hold an IDLE connection on INBOX: the same accounts
-- the poll would sync. The caller keeps those whose User is active in Outpost.
SELECT
    m.id,
    m.workspace_id,
    m.imap_host,
    m.imap_port,
    m.imap_security,
    m.imap_username,
    m.credential_cipher,
    m.credential_generation,
    m.tls_pinned_cert_sha256,
    u.id AS user_id
FROM mail_accounts m
JOIN workspaces w ON w.id = m.workspace_id
JOIN users u ON u.id = w.user_id
WHERE m.protocol = 'imap'
  AND u.status = 'active'
  AND m.credential_cipher <> ''
  AND m.state <> 'reauthorization_required'
ORDER BY m.workspace_id, m.id;

-- name: UpsertMailAccountSyncJob :exec
INSERT INTO mail_account_sync_state (mail_account_id, workspace_id, job_id, updated_at)
VALUES (sqlc.arg(mail_account_id), sqlc.arg(workspace_id), sqlc.arg(job_id), sqlc.arg(updated_at))
ON CONFLICT(mail_account_id) DO UPDATE SET
    job_id = excluded.job_id,
    updated_at = excluded.updated_at;

-- name: UpsertMailAccountSyncAttempt :exec
INSERT INTO mail_account_sync_state (mail_account_id, workspace_id, last_attempt_at, updated_at)
VALUES (sqlc.arg(mail_account_id), sqlc.arg(workspace_id), sqlc.arg(last_attempt_at), sqlc.arg(updated_at))
ON CONFLICT(mail_account_id) DO UPDATE SET
    last_attempt_at = excluded.last_attempt_at,
    updated_at = excluded.updated_at;

-- name: UpdateMailAccountSyncResult :exec
UPDATE mail_accounts
SET state = sqlc.arg(state),
    last_error = sqlc.arg(last_error),
    last_synced_at = CASE WHEN sqlc.arg(last_synced_at) <> '' THEN sqlc.arg(last_synced_at) ELSE last_synced_at END,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id)
  -- A paused account stays paused until Reconnect resumes it.
  AND state <> 'reauthorization_required';

-- name: GetMailFolder :one
SELECT *
FROM mail_folders
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);

-- name: GetMailFolderByIMAPName :one
SELECT *
FROM mail_folders
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND imap_name = sqlc.arg(imap_name);

-- name: UpsertMailFolder :one
INSERT INTO mail_folders (
    id, workspace_id, mail_account_id, imap_name, display_name, delimiter, role,
    uidvalidity, highest_modseq, last_synced_uid, unread_count, total_count,
    last_synced_at, created_at, updated_at
) VALUES (
    sqlc.arg(id), sqlc.arg(workspace_id), sqlc.arg(mail_account_id), sqlc.arg(imap_name),
    sqlc.arg(display_name), sqlc.arg(delimiter), sqlc.arg(role),
    sqlc.arg(uidvalidity), sqlc.arg(highest_modseq), sqlc.arg(last_synced_uid),
    sqlc.arg(unread_count), sqlc.arg(total_count),
    sqlc.arg(last_synced_at), sqlc.arg(created_at), sqlc.arg(updated_at)
)
ON CONFLICT(mail_account_id, imap_name) DO UPDATE SET
    display_name = excluded.display_name,
    delimiter = excluded.delimiter,
    role = excluded.role,
    updated_at = excluded.updated_at
RETURNING *;

-- name: UpdateMailFolderSyncState :exec
UPDATE mail_folders
SET uidvalidity = sqlc.arg(uidvalidity),
    highest_modseq = sqlc.arg(highest_modseq),
    last_synced_uid = sqlc.arg(last_synced_uid),
    last_synced_at = sqlc.arg(last_synced_at),
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);

-- name: RefreshMailFolderCounts :exec
UPDATE mail_folders
SET unread_count = (SELECT count(*) FROM mail_messages WHERE mail_messages.folder_id = mail_folders.id AND mail_messages.is_read = 0),
    total_count = (SELECT count(*) FROM mail_messages WHERE mail_messages.folder_id = mail_folders.id),
    updated_at = sqlc.arg(updated_at)
WHERE mail_folders.workspace_id = sqlc.arg(workspace_id) AND mail_folders.id = sqlc.arg(id);

-- name: ListMailFolders :many
SELECT *
FROM mail_folders
WHERE workspace_id = sqlc.arg(workspace_id)
  AND (sqlc.arg(account_id) = '' OR mail_account_id = sqlc.arg(account_id))
ORDER BY
    mail_account_id ASC,
    CASE role
        WHEN 'inbox' THEN 0
        WHEN 'drafts' THEN 1
        WHEN 'sent' THEN 2
        WHEN 'archive' THEN 3
        WHEN 'trash' THEN 4
        WHEN 'spam' THEN 5
        WHEN 'snoozed' THEN 6
        ELSE 7
    END ASC,
    display_name ASC,
    id ASC;

-- name: UpsertMailBlob :exec
INSERT INTO mail_blobs (
    workspace_id, sha256, raw_bytes, compressed_bytes, pinned, last_accessed_at, created_at
) VALUES (
    sqlc.arg(workspace_id), sqlc.arg(sha256), sqlc.arg(raw_bytes), sqlc.arg(compressed_bytes),
    sqlc.arg(pinned), sqlc.arg(last_accessed_at), sqlc.arg(created_at)
)
ON CONFLICT(workspace_id, sha256) DO UPDATE SET
    -- A pinned blob stays pinned when an IMAP copy of the same bytes arrives.
    pinned = max(mail_blobs.pinned, excluded.pinned),
    last_accessed_at = excluded.last_accessed_at;

-- name: TouchMailBlob :exec
UPDATE mail_blobs
SET last_accessed_at = sqlc.arg(last_accessed_at)
WHERE workspace_id = sqlc.arg(workspace_id) AND sha256 = sqlc.arg(sha256);

-- name: FindMailMessageIDByMatch :one
SELECT id
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND folder_id = sqlc.arg(folder_id)
  AND message_id_header <> ''
  AND message_id_header = sqlc.arg(message_id_header)
  AND raw_blob_sha256 = sqlc.arg(raw_blob_sha256)
  -- Only a row from the old UIDVALIDITY hands on its ID. A row already
  -- stored under the new one is a different server message, even when it is
  -- a byte-identical copy.
  AND uidvalidity <> sqlc.arg(uidvalidity)
LIMIT 1;

-- name: ListMailThreadIDsForOldUIDValidity :many
SELECT DISTINCT thread_id
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND folder_id = sqlc.arg(folder_id)
  AND uidvalidity <> 0
  AND uidvalidity <> sqlc.arg(uidvalidity)
  AND thread_id <> '';

-- name: GetMailMessageThreadByUID :one
SELECT thread_id
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND folder_id = sqlc.arg(folder_id)
  AND uidvalidity = sqlc.arg(uidvalidity)
  AND uid = sqlc.arg(uid);

-- name: DeleteMailMessagesForOldUIDValidity :exec
DELETE FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND folder_id = sqlc.arg(folder_id)
  AND uidvalidity <> 0
  AND uidvalidity <> sqlc.arg(uidvalidity);

-- name: DeleteMailMessageByID :exec
DELETE FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id);

-- name: ListSyncedUIDsForFolder :many
SELECT uid
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND folder_id = sqlc.arg(folder_id)
  AND uidvalidity = sqlc.arg(uidvalidity);

-- name: UpsertMailMessage :one
INSERT INTO mail_messages (
    id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
    message_id_header, in_reply_to, references_json,
    subject, from_name, from_address, from_json, to_json, cc_json, bcc_json, reply_to_json,
    sent_at, received_at, size_bytes, flags_json,
    is_read, is_flagged, is_answered, is_draft, has_attachments,
    body_structure_json, attachments_json, snippet, text_body, has_html,
    raw_blob_sha256, body_fetched, auth_dmarc_pass, auth_bimi_selector, auth_sender_verified,
    list_id, list_unsubscribe, list_unsubscribe_post, list_unsubscribe_dkim_ok, list_key, auto_submitted_kind,
    has_calendar_invite, view_override_key,
    purchase_base_score, shipping_base_score, purchase_kind,
    version, created_at, updated_at, sort_at
) VALUES (
    sqlc.arg(id), sqlc.arg(workspace_id), sqlc.arg(mail_account_id), sqlc.arg(folder_id),
    sqlc.arg(uidvalidity), sqlc.arg(uid), sqlc.arg(thread_id),
    sqlc.arg(message_id_header), sqlc.arg(in_reply_to), sqlc.arg(references_json),
    sqlc.arg(subject), sqlc.arg(from_name), sqlc.arg(from_address),
    sqlc.arg(from_json), sqlc.arg(to_json), sqlc.arg(cc_json), sqlc.arg(bcc_json), sqlc.arg(reply_to_json),
    sqlc.arg(sent_at), sqlc.arg(received_at), sqlc.arg(size_bytes), sqlc.arg(flags_json),
    sqlc.arg(is_read), sqlc.arg(is_flagged), sqlc.arg(is_answered), sqlc.arg(is_draft), sqlc.arg(has_attachments),
    sqlc.arg(body_structure_json), sqlc.arg(attachments_json), sqlc.arg(snippet), sqlc.arg(text_body), sqlc.arg(has_html),
    sqlc.arg(raw_blob_sha256), sqlc.arg(body_fetched), sqlc.arg(auth_dmarc_pass), sqlc.arg(auth_bimi_selector), sqlc.arg(auth_sender_verified),
    sqlc.arg(list_id), sqlc.arg(list_unsubscribe), sqlc.arg(list_unsubscribe_post), sqlc.arg(list_unsubscribe_dkim_ok), sqlc.arg(list_key), COALESCE(NULLIF(sqlc.arg(auto_submitted_kind), ''), 'none'),
    sqlc.arg(has_calendar_invite), sqlc.arg(view_override_key),
    sqlc.arg(purchase_base_score), sqlc.arg(shipping_base_score), COALESCE(NULLIF(sqlc.arg(purchase_kind), ''), 'none'),
    1, sqlc.arg(created_at), sqlc.arg(updated_at), sqlc.arg(received_at)
)
ON CONFLICT(folder_id, uidvalidity, uid) DO UPDATE SET
    message_id_header = excluded.message_id_header,
    in_reply_to = excluded.in_reply_to,
    references_json = excluded.references_json,
    subject = excluded.subject,
    from_name = excluded.from_name,
    from_address = excluded.from_address,
    from_json = excluded.from_json,
    to_json = excluded.to_json,
    cc_json = excluded.cc_json,
    bcc_json = excluded.bcc_json,
    reply_to_json = excluded.reply_to_json,
    sent_at = excluded.sent_at,
    received_at = excluded.received_at,
    -- Mail that came back from Snooze or holds a linked draft keeps its place at the top.
    sort_at = max(excluded.received_at, COALESCE(mail_messages.resurfaced_at, ''), COALESCE(mail_messages.draft_bumped_at, '')),
    size_bytes = excluded.size_bytes,
    flags_json = excluded.flags_json,
    is_read = excluded.is_read,
    is_flagged = excluded.is_flagged,
    is_answered = excluded.is_answered,
    is_draft = excluded.is_draft,
    -- A copy that carries headers only keeps the body already stored.
    has_attachments = CASE WHEN excluded.body_fetched = 1 OR mail_messages.body_fetched = 0 THEN excluded.has_attachments ELSE mail_messages.has_attachments END,
    body_structure_json = excluded.body_structure_json,
    attachments_json = CASE WHEN excluded.body_fetched = 1 OR mail_messages.body_fetched = 0 THEN excluded.attachments_json ELSE mail_messages.attachments_json END,
    snippet = CASE WHEN excluded.body_fetched = 1 OR mail_messages.body_fetched = 0 THEN excluded.snippet ELSE mail_messages.snippet END,
    text_body = CASE WHEN excluded.body_fetched = 1 OR mail_messages.body_fetched = 0 THEN excluded.text_body ELSE mail_messages.text_body END,
    has_html = CASE WHEN excluded.body_fetched = 1 OR mail_messages.body_fetched = 0 THEN excluded.has_html ELSE mail_messages.has_html END,
    raw_blob_sha256 = CASE WHEN excluded.body_fetched = 1 OR mail_messages.body_fetched = 0 THEN excluded.raw_blob_sha256 ELSE mail_messages.raw_blob_sha256 END,
    body_fetched = max(excluded.body_fetched, mail_messages.body_fetched),
    archived_text = CASE WHEN excluded.body_fetched = 1 THEN 0 ELSE mail_messages.archived_text END,
    auth_dmarc_pass = excluded.auth_dmarc_pass,
    auth_bimi_selector = excluded.auth_bimi_selector,
    auth_sender_verified = excluded.auth_sender_verified,
    list_id = CASE WHEN excluded.list_id <> '' THEN excluded.list_id ELSE mail_messages.list_id END,
    list_unsubscribe = CASE WHEN excluded.list_unsubscribe <> '' THEN excluded.list_unsubscribe ELSE mail_messages.list_unsubscribe END,
    list_unsubscribe_post = CASE WHEN excluded.list_unsubscribe_post <> '' THEN excluded.list_unsubscribe_post ELSE mail_messages.list_unsubscribe_post END,
    list_unsubscribe_dkim_ok = excluded.list_unsubscribe_dkim_ok,
    list_key = CASE WHEN excluded.list_key <> '' THEN excluded.list_key ELSE mail_messages.list_key END,
    auto_submitted_kind = CASE WHEN excluded.auto_submitted_kind <> 'none' THEN excluded.auto_submitted_kind ELSE mail_messages.auto_submitted_kind END,
    has_calendar_invite = CASE WHEN excluded.body_fetched = 1 OR mail_messages.body_fetched = 0 THEN excluded.has_calendar_invite ELSE mail_messages.has_calendar_invite END,
    view_override_key = CASE WHEN excluded.view_override_key <> '' THEN excluded.view_override_key ELSE mail_messages.view_override_key END,
    purchase_base_score = CASE WHEN excluded.body_fetched = 1 OR mail_messages.body_fetched = 0 THEN excluded.purchase_base_score ELSE mail_messages.purchase_base_score END,
    shipping_base_score = CASE WHEN excluded.body_fetched = 1 OR mail_messages.body_fetched = 0 THEN excluded.shipping_base_score ELSE mail_messages.shipping_base_score END,
    purchase_kind = CASE WHEN excluded.body_fetched = 1 OR mail_messages.body_fetched = 0 THEN excluded.purchase_kind ELSE mail_messages.purchase_kind END,
    version = version + 1,
    updated_at = excluded.updated_at
RETURNING *;

-- name: GetMailMessage :one
SELECT *
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);

-- name: ListMailMessages :many
SELECT m.*
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND (sqlc.arg(account_id) = '' OR m.mail_account_id = sqlc.arg(account_id))
  AND (sqlc.arg(folder_id) = '' OR m.folder_id = sqlc.arg(folder_id))
  AND (
      sqlc.arg(view_filter) = ''
      OR (sqlc.arg(view_filter) = 'all_inboxes' AND f.role = 'inbox')
      OR (sqlc.arg(view_filter) = 'flagged' AND m.is_flagged = 1)
      OR (sqlc.arg(view_filter) = 'all_mail' AND f.role NOT IN ('trash', 'spam'))
  )
  AND (
      sqlc.arg(cursor_sort_at) = ''
      OR m.sort_at < sqlc.arg(cursor_sort_at)
      OR (m.sort_at = sqlc.arg(cursor_sort_at) AND m.id < sqlc.arg(cursor_id))
  )
ORDER BY m.sort_at DESC, m.id DESC
LIMIT sqlc.arg(page_size);

-- name: UpdateMailMessageReadState :one
UPDATE mail_messages
SET is_read = sqlc.arg(is_read),
    flags_json = sqlc.arg(flags_json),
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id)
RETURNING *;

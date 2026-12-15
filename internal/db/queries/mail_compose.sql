-- name: CreateMailDraft :one
INSERT INTO mail_drafts (
    id, workspace_id, mail_account_id, to_json, cc_json, bcc_json, subject, body_html,
    body_text, snippet, in_reply_to, references_json, source_message_id, source_kind, quote_html,
    plain_text, identity_id, thread_id, calendar_invite_json, follow_up_json, version, created_at, updated_at
) VALUES (
    sqlc.arg(id), sqlc.arg(workspace_id), sqlc.arg(mail_account_id),
    sqlc.arg(to_json), sqlc.arg(cc_json), sqlc.arg(bcc_json), sqlc.arg(subject), sqlc.arg(body_html),
    sqlc.arg(body_text), sqlc.arg(snippet), sqlc.arg(in_reply_to), sqlc.arg(references_json),
    sqlc.arg(source_message_id), sqlc.arg(source_kind), sqlc.arg(quote_html), sqlc.arg(plain_text),
    sqlc.arg(identity_id), sqlc.arg(thread_id), sqlc.arg(calendar_invite_json), sqlc.arg(follow_up_json), 1, sqlc.arg(created_at), sqlc.arg(updated_at)
)
RETURNING *;

-- name: CreateMailDraftFromRemote :one
INSERT INTO mail_drafts (
    id, workspace_id, mail_account_id, to_json, cc_json, bcc_json, subject, body_html,
    body_text, snippet, in_reply_to, references_json, source_message_id, source_kind, thread_id,
    synced_version, remote_account_id, remote_folder_name, remote_uidvalidity, remote_uid, remote_message_id,
    version, created_at, updated_at
) VALUES (
    sqlc.arg(id), sqlc.arg(workspace_id), sqlc.arg(mail_account_id),
    sqlc.arg(to_json), sqlc.arg(cc_json), sqlc.arg(bcc_json), sqlc.arg(subject), sqlc.arg(body_html),
    sqlc.arg(body_text), sqlc.arg(snippet), sqlc.arg(in_reply_to), sqlc.arg(references_json),
    sqlc.arg(source_message_id), sqlc.arg(source_kind), sqlc.arg(thread_id),
    1, sqlc.arg(remote_account_id), sqlc.arg(remote_folder_name), sqlc.arg(remote_uidvalidity), sqlc.arg(remote_uid), sqlc.arg(remote_message_id),
    1, sqlc.arg(created_at), sqlc.arg(updated_at)
)
RETURNING *;

-- name: RestoreMailDraft :one
-- Brings back a draft taken out of the Outbox under its old ID, one version
-- past the one that was sent, so a tab or request still holding that
-- version's ETag can't overwrite, discard or resend it.
INSERT INTO mail_drafts (
    id, workspace_id, mail_account_id, to_json, cc_json, bcc_json, subject, body_html,
    body_text, snippet, in_reply_to, references_json, source_message_id, source_kind, quote_html,
    synced_version, remote_account_id, remote_folder_name, remote_uidvalidity, remote_uid, remote_message_id,
    pending_sync_message_id, plain_text, identity_id, thread_id, calendar_invite_json, follow_up_json, version, created_at, updated_at
) VALUES (
    sqlc.arg(id), sqlc.arg(workspace_id), sqlc.arg(mail_account_id),
    sqlc.arg(to_json), sqlc.arg(cc_json), sqlc.arg(bcc_json), sqlc.arg(subject), sqlc.arg(body_html),
    sqlc.arg(body_text), sqlc.arg(snippet), sqlc.arg(in_reply_to), sqlc.arg(references_json),
    sqlc.arg(source_message_id), sqlc.arg(source_kind), sqlc.arg(quote_html),
    sqlc.arg(synced_version), sqlc.arg(remote_account_id), sqlc.arg(remote_folder_name),
    sqlc.arg(remote_uidvalidity), sqlc.arg(remote_uid), sqlc.arg(remote_message_id),
    sqlc.arg(pending_sync_message_id), sqlc.arg(plain_text), sqlc.arg(identity_id), sqlc.arg(thread_id), sqlc.arg(calendar_invite_json), sqlc.arg(follow_up_json), sqlc.arg(version), sqlc.arg(created_at), sqlc.arg(updated_at)
)
RETURNING *;

-- name: RepointMailDraftThreads :exec
-- Drafts linked to a conversation that merged into another follow it.
UPDATE mail_drafts
SET thread_id = sqlc.arg(new_thread_id)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND thread_id = sqlc.arg(old_thread_id);

-- name: GetMailDraft :one
SELECT *
FROM mail_drafts
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);

-- name: FindMailDraftByRemoteUID :one
SELECT *
FROM mail_drafts
WHERE workspace_id = sqlc.arg(workspace_id)
  AND remote_account_id = sqlc.arg(remote_account_id)
  AND remote_folder_name = sqlc.arg(remote_folder_name)
  AND remote_uidvalidity = sqlc.arg(remote_uidvalidity)
  AND remote_uid = sqlc.arg(remote_uid)
LIMIT 1;

-- name: ListMailDrafts :many
SELECT *
FROM mail_drafts
WHERE workspace_id = sqlc.arg(workspace_id)
ORDER BY updated_at DESC, id DESC
LIMIT sqlc.arg(page_size);

-- name: UpdateMailDraft :one
UPDATE mail_drafts
SET mail_account_id = sqlc.arg(mail_account_id),
    to_json = sqlc.arg(to_json),
    cc_json = sqlc.arg(cc_json),
    bcc_json = sqlc.arg(bcc_json),
    subject = sqlc.arg(subject),
    body_html = sqlc.arg(body_html),
    body_text = sqlc.arg(body_text),
    snippet = sqlc.arg(snippet),
    quote_html = sqlc.arg(quote_html),
    plain_text = sqlc.arg(plain_text),
    identity_id = sqlc.arg(identity_id),
    calendar_invite_json = sqlc.arg(calendar_invite_json),
    follow_up_json = sqlc.arg(follow_up_json),
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND version = sqlc.arg(version)
RETURNING *;

-- name: SetMailDraftPendingSync :execrows
UPDATE mail_drafts
SET pending_sync_version = sqlc.arg(pending_sync_version),
    pending_sync_message_id = sqlc.arg(pending_sync_message_id)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND version = sqlc.arg(version);

-- name: RecordMailDraftSynced :one
UPDATE mail_drafts
SET synced_version = sqlc.arg(synced_version),
    remote_account_id = sqlc.arg(remote_account_id),
    remote_folder_name = sqlc.arg(remote_folder_name),
    remote_uidvalidity = sqlc.arg(remote_uidvalidity),
    remote_uid = sqlc.arg(remote_uid),
    remote_message_id = sqlc.arg(remote_message_id),
    pending_sync_version = CASE
        WHEN pending_sync_version = sqlc.arg(synced_version) OR pending_sync_message_id = sqlc.arg(remote_message_id) THEN 0
        ELSE pending_sync_version END,
    pending_sync_message_id = CASE
        WHEN pending_sync_version = sqlc.arg(synced_version) OR pending_sync_message_id = sqlc.arg(remote_message_id) THEN ''
        ELSE pending_sync_message_id END
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id)
RETURNING *;

-- name: ClearMailDraftRemote :exec
UPDATE mail_drafts
SET synced_version = sqlc.arg(synced_version),
    remote_account_id = '',
    remote_folder_name = '',
    remote_uidvalidity = 0,
    remote_uid = 0,
    remote_message_id = '',
    pending_sync_version = 0,
    pending_sync_message_id = ''
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);

-- name: DeleteMailDraft :execrows
DELETE FROM mail_drafts
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);

-- name: CreateMailOutbox :one
INSERT INTO mail_outbox (
    id, workspace_id, mail_account_id, draft_id, idempotency_key, message_id_header,
    subject, envelope_from, recipients_json, raw_message, draft_json,
    remote_draft_account_id, remote_draft_folder, remote_draft_uidvalidity,
    remote_draft_uid, remote_draft_message_id, remote_draft_pending_message_id,
    status, attempts, last_error, deliver_at, scheduled, smtp_accepted_at, sent_copy_state,
    calendar_event_state, calendar_event_ical, follow_up_json,
    version, created_at, updated_at
) VALUES (
    sqlc.arg(id), sqlc.arg(workspace_id), sqlc.arg(mail_account_id), sqlc.arg(draft_id),
    sqlc.arg(idempotency_key), sqlc.arg(message_id_header),
    sqlc.arg(subject), sqlc.arg(envelope_from), sqlc.arg(recipients_json),
    sqlc.arg(raw_message), sqlc.arg(draft_json),
    sqlc.arg(remote_draft_account_id), sqlc.arg(remote_draft_folder), sqlc.arg(remote_draft_uidvalidity),
    sqlc.arg(remote_draft_uid), sqlc.arg(remote_draft_message_id), sqlc.arg(remote_draft_pending_message_id),
    'queued', 0, '', sqlc.arg(deliver_at), sqlc.arg(scheduled), '', 'pending',
    sqlc.arg(calendar_event_state), sqlc.arg(calendar_event_ical), sqlc.arg(follow_up_json),
    1, sqlc.arg(created_at), sqlc.arg(updated_at)
)
RETURNING *;

-- name: CreatePendingApprovalMailOutbox :one
INSERT INTO mail_outbox (
    id, workspace_id, mail_account_id, draft_id, idempotency_key, message_id_header,
    subject, envelope_from, recipients_json, raw_message, draft_json,
    remote_draft_account_id, remote_draft_folder, remote_draft_uidvalidity,
    remote_draft_uid, remote_draft_message_id, remote_draft_pending_message_id,
    status, attempts, last_error, deliver_at, scheduled, smtp_accepted_at, sent_copy_state,
    calendar_event_state, calendar_event_ical,
    mcp_source_kind, mcp_source_id, mcp_source_label,
    version, created_at, updated_at
) VALUES (
    sqlc.arg(id), sqlc.arg(workspace_id), sqlc.arg(mail_account_id), sqlc.arg(draft_id),
    sqlc.arg(idempotency_key), sqlc.arg(message_id_header),
    sqlc.arg(subject), sqlc.arg(envelope_from), sqlc.arg(recipients_json),
    sqlc.arg(raw_message), sqlc.arg(draft_json),
    '', '', 0, 0, '', '',
    'pending_approval', 0, '', '', FALSE, '', 'pending',
    'none', '',
    sqlc.arg(mcp_source_kind), sqlc.arg(mcp_source_id), sqlc.arg(mcp_source_label),
    1, sqlc.arg(created_at), sqlc.arg(updated_at)
)
RETURNING *;

-- name: CountPendingApprovalMailOutbox :one
SELECT COUNT(*)
FROM mail_outbox
WHERE workspace_id = sqlc.arg(workspace_id)
  AND status = 'pending_approval';

-- name: ApproveMailOutbox :one
UPDATE mail_outbox
SET status = 'queued',
    scheduled = FALSE,
    raw_message = sqlc.arg(raw_message),
    deliver_at = sqlc.arg(deliver_at),
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND status = 'pending_approval'
  AND version = sqlc.arg(version)
  AND smtp_accepted_at = ''
RETURNING *;

-- name: ListKnownMailCorrespondentAddresses :many
SELECT DISTINCT address_key
FROM mail_correspondents
WHERE workspace_id = sqlc.arg(workspace_id)
  AND address_key IN (sqlc.slice(address_keys));

-- name: GetMailOutbox :one
SELECT *
FROM mail_outbox
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);

-- name: GetMailOutboxByIdempotencyKey :one
SELECT *
FROM mail_outbox
WHERE workspace_id = sqlc.arg(workspace_id)
  AND idempotency_key <> ''
  AND idempotency_key = sqlc.arg(idempotency_key);

-- name: GetLatestMailOutboxForDraft :one
SELECT *
FROM mail_outbox
WHERE workspace_id = sqlc.arg(workspace_id)
  AND draft_id <> ''
  AND draft_id = sqlc.arg(draft_id)
ORDER BY created_at DESC, id DESC
LIMIT 1;

-- name: ListMailOutbox :many
SELECT *
FROM mail_outbox
WHERE workspace_id = sqlc.arg(workspace_id)
  AND status <> 'sent'
  AND NOT (scheduled = 1 AND status = 'queued' AND attempts = 0)
ORDER BY created_at DESC, id DESC
LIMIT sqlc.arg(page_size);

-- name: MarkMailOutboxSending :one
UPDATE mail_outbox
SET status = 'sending',
    scheduled = FALSE,
    attempts = attempts + 1,
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND status IN ('queued', 'sending')
  -- A worker that lost its lease must not send what another already sent.
  AND smtp_accepted_at = ''
RETURNING *;

-- name: MarkMailOutboxAccepted :exec
UPDATE mail_outbox
SET smtp_accepted_at = sqlc.arg(smtp_accepted_at),
    last_error = '',
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) AND smtp_accepted_at = '';

-- name: SetMailOutboxCalendarEventState :exec
UPDATE mail_outbox
SET calendar_event_state = sqlc.arg(calendar_event_state),
    calendar_event_ical = '',
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND calendar_event_state = 'pending';

-- name: MarkMailOutboxSent :exec
UPDATE mail_outbox
SET status = 'sent',
    scheduled = FALSE,
    sent_copy_state = sqlc.arg(sent_copy_state),
    last_error = sqlc.arg(last_error),
    raw_message = CAST(X'' AS BLOB),
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);

-- name: MarkMailOutboxRetry :exec
UPDATE mail_outbox
SET status = 'queued',
    scheduled = FALSE,
    last_error = sqlc.arg(last_error),
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) AND status = 'sending';

-- name: MarkMailOutboxFailed :exec
UPDATE mail_outbox
SET status = 'failed',
    scheduled = FALSE,
    last_error = sqlc.arg(last_error),
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) AND status IN ('queued', 'sending');

-- name: SentFolderHasMessageID :one
-- Whether a Sent folder already holds a message with this Message-ID at
-- another UID: the provider's own copy and the one Outpost appended.
SELECT EXISTS (
    SELECT 1
    FROM mail_messages m
    JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
    WHERE m.workspace_id = sqlc.arg(workspace_id)
      AND m.folder_id = sqlc.arg(folder_id)
      AND f.role = 'sent'
      AND m.message_id_header = sqlc.arg(message_id_header)
      AND NOT (m.uidvalidity = sqlc.arg(uidvalidity) AND m.uid = sqlc.arg(uid))
) AS found;

-- name: SendMailOutboxNow :one
UPDATE mail_outbox
SET deliver_at = sqlc.arg(now),
    scheduled = FALSE,
    version = version + 1,
    updated_at = sqlc.arg(now)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND status = 'queued'
  AND (deliver_at > sqlc.arg(now) OR scheduled = TRUE)
RETURNING *;

-- name: RequeueFailedMailOutbox :one
-- An entry the mail server already took goes back as sending: its job skips
-- the send and only finishes the work after it, so it is never offered Undo.
UPDATE mail_outbox
SET status = CASE WHEN smtp_accepted_at = '' THEN 'queued' ELSE 'sending' END,
    last_error = '',
    deliver_at = sqlc.arg(now),
    version = version + 1,
    updated_at = sqlc.arg(now)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) AND status = 'failed'
RETURNING *;

-- name: DeleteUnsentMailOutbox :one
DELETE FROM mail_outbox
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id)
  AND status IN ('pending_approval', 'queued', 'failed') AND smtp_accepted_at = ''
RETURNING *;

-- name: DeleteDiscardableMailOutbox :one
-- What Discard may remove: an unsent entry (including pending_approval), or a
-- failed one the mail server already took, which has nothing left to take back.
DELETE FROM mail_outbox
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id)
  AND ((status IN ('pending_approval', 'queued', 'failed') AND smtp_accepted_at = '') OR (status = 'failed' AND smtp_accepted_at <> ''))
RETURNING *;

-- name: AttachRemoteDraftToUnsentOutbox :one
UPDATE mail_outbox
SET remote_draft_account_id = sqlc.arg(remote_draft_account_id),
    remote_draft_folder = sqlc.arg(remote_draft_folder),
    remote_draft_uidvalidity = sqlc.arg(remote_draft_uidvalidity),
    remote_draft_uid = sqlc.arg(remote_draft_uid),
    remote_draft_message_id = sqlc.arg(remote_draft_message_id),
    remote_draft_pending_message_id = ''
WHERE workspace_id = sqlc.arg(workspace_id)
  AND draft_id <> ''
  AND draft_id = sqlc.arg(draft_id)
  AND status IN ('queued', 'sending', 'failed')
  AND smtp_accepted_at = ''
RETURNING *;

-- name: ClearOutboxRemoteDraft :exec
UPDATE mail_outbox
SET remote_draft_account_id = '',
    remote_draft_folder = '',
    remote_draft_uidvalidity = 0,
    remote_draft_uid = 0,
    remote_draft_message_id = '',
    remote_draft_pending_message_id = ''
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);

-- name: EnqueueMailDraftRemoteDelete :exec
INSERT INTO mail_draft_remote_deletes (
    workspace_id, mail_account_id, folder_name, uidvalidity, uid, message_id_header, created_at
) VALUES (
    sqlc.arg(workspace_id), sqlc.arg(mail_account_id), sqlc.arg(folder_name),
    sqlc.arg(uidvalidity), sqlc.arg(uid), sqlc.arg(message_id_header), sqlc.arg(created_at)
);

-- name: ListMailDraftRemoteDeletesForAccount :many
SELECT *
FROM mail_draft_remote_deletes
WHERE workspace_id = sqlc.arg(workspace_id) AND mail_account_id = sqlc.arg(mail_account_id)
ORDER BY id ASC;

-- name: DeleteMailDraftRemoteDelete :exec
DELETE FROM mail_draft_remote_deletes
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);

-- name: DraftsFolderMessageOwned :one
-- Reports whether an IMAP message in a Drafts folder is already owned by an
-- Outpost draft, an unsent Outbox entry, or a pending remote-draft cleanup, so
-- sync never imports Outpost's own appended copy as a second draft.
SELECT EXISTS (
    SELECT 1
    FROM mail_folders f
    WHERE f.workspace_id = sqlc.arg(workspace_id)
      AND f.id = sqlc.arg(folder_id)
      AND f.role = 'drafts'
      AND (
          EXISTS (
              SELECT 1 FROM mail_drafts d
              WHERE d.workspace_id = f.workspace_id
                AND (
                    (d.remote_account_id = f.mail_account_id
                     AND d.remote_folder_name = f.imap_name
                     AND d.remote_uid > 0
                     AND d.remote_uidvalidity = sqlc.arg(uidvalidity)
                     AND d.remote_uid = sqlc.arg(uid))
                    OR (sqlc.arg(message_id_header) <> ''
                        AND d.remote_account_id = f.mail_account_id
                        AND d.remote_message_id = sqlc.arg(message_id_header)
                        AND (d.remote_uid = 0 OR d.remote_uidvalidity <> sqlc.arg(uidvalidity)))
                    OR (sqlc.arg(message_id_header) <> ''
                        AND d.mail_account_id = f.mail_account_id
                        AND d.pending_sync_message_id = sqlc.arg(message_id_header))
                )
          )
          OR EXISTS (
              SELECT 1 FROM mail_outbox o
              WHERE o.workspace_id = f.workspace_id
                AND o.status NOT IN ('sent', 'pending_approval')
                AND (
                    (o.remote_draft_account_id = f.mail_account_id
                     AND o.remote_draft_folder = f.imap_name
                     AND o.remote_draft_uid > 0
                     AND o.remote_draft_uidvalidity = sqlc.arg(uidvalidity)
                     AND o.remote_draft_uid = sqlc.arg(uid))
                    OR (sqlc.arg(message_id_header) <> ''
                        AND o.remote_draft_account_id = f.mail_account_id
                        AND o.remote_draft_message_id = sqlc.arg(message_id_header)
                        AND (o.remote_draft_uid = 0 OR o.remote_draft_uidvalidity <> sqlc.arg(uidvalidity)))
                    OR (sqlc.arg(message_id_header) <> ''
                        AND o.mail_account_id = f.mail_account_id
                        AND o.remote_draft_pending_message_id = sqlc.arg(message_id_header))
                )
          )
          OR EXISTS (
              SELECT 1 FROM mail_draft_remote_deletes rd
              WHERE rd.workspace_id = f.workspace_id
                AND rd.mail_account_id = f.mail_account_id
                AND rd.folder_name = f.imap_name
                AND (
                    (rd.uid > 0 AND rd.uidvalidity = sqlc.arg(uidvalidity) AND rd.uid = sqlc.arg(uid))
                    OR (sqlc.arg(message_id_header) <> '' AND rd.message_id_header = sqlc.arg(message_id_header))
                )
          )
      )
) AS owned;

-- name: DeleteCachedDraftMessage :exec
DELETE FROM mail_messages
WHERE mail_messages.workspace_id = sqlc.arg(workspace_id)
  AND mail_messages.mail_account_id = sqlc.arg(mail_account_id)
  AND mail_messages.folder_id IN (
      SELECT mf.id FROM mail_folders mf
      WHERE mf.workspace_id = sqlc.arg(workspace_id)
        AND mf.mail_account_id = sqlc.arg(mail_account_id)
        AND mf.imap_name = sqlc.arg(folder_name)
  )
  AND (
      (sqlc.arg(uid) > 0 AND mail_messages.uidvalidity = sqlc.arg(uidvalidity) AND mail_messages.uid = sqlc.arg(uid))
      OR (sqlc.arg(message_id_header) <> '' AND mail_messages.message_id_header = sqlc.arg(message_id_header))
  );

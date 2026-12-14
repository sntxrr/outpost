-- Conversations (threads) of Mail messages. See internal/mail/threading.

-- name: InsertMailMessageRef :exec
INSERT INTO mail_message_refs (message_id, workspace_id, mail_account_id, ref)
VALUES (sqlc.arg(message_id), sqlc.arg(workspace_id), sqlc.arg(mail_account_id), sqlc.arg(ref))
ON CONFLICT DO NOTHING;

-- name: ListMailMessageIDsByRef :many
-- Capped by row_limit, so a header ID that thousands of messages name costs no
-- more than the cap.
SELECT message_id
FROM mail_message_refs
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND ref = sqlc.arg(ref)
LIMIT sqlc.arg(row_limit);

-- name: FindMailThreadByRef :many
-- The conversation of any message that links through ref, for threading one
-- new message into a conversation too big to regroup.
SELECT m.thread_id
FROM mail_message_refs r
JOIN mail_messages m ON m.id = r.message_id AND m.workspace_id = r.workspace_id
WHERE r.workspace_id = sqlc.arg(workspace_id)
  AND r.mail_account_id = sqlc.arg(mail_account_id)
  AND r.ref = sqlc.arg(ref)
  AND m.thread_id <> ''
LIMIT 1;

-- name: FindMailMessageAndThreadByMessageIDHeader :many
-- Finds a non-draft message matching a normalized Message-ID header for linking
-- a draft to its parent message and conversation. Compares raw column values so
-- idx_mail_messages_account_msgid is used.
SELECT m.id, m.thread_id
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.mail_account_id = sqlc.arg(mail_account_id)
  AND m.message_id_header IN (sqlc.arg(ref), '<' || sqlc.arg(ref) || '>')
  AND m.id <> sqlc.arg(exclude_message_id)
  AND m.thread_id <> ''
  AND m.is_draft = 0
  AND f.role <> 'drafts'
ORDER BY CASE WHEN f.role IN ('trash', 'spam') THEN 1 ELSE 0 END ASC,
         m.received_at DESC, m.id DESC
LIMIT 1;

-- name: FindMailMessageAndThreadByRef :many
-- Finds a non-draft message linked through ref for resolving a draft's
-- conversation when the direct parent message is not stored.
SELECT m.id, m.thread_id
FROM mail_message_refs r
JOIN mail_messages m ON m.id = r.message_id AND m.workspace_id = r.workspace_id
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE r.workspace_id = sqlc.arg(workspace_id)
  AND r.mail_account_id = sqlc.arg(mail_account_id)
  AND r.ref = sqlc.arg(ref)
  AND m.id <> sqlc.arg(exclude_message_id)
  AND m.thread_id <> ''
  AND m.is_draft = 0
  AND f.role <> 'drafts'
ORDER BY CASE WHEN f.role IN ('trash', 'spam') THEN 1 ELSE 0 END ASC,
         m.received_at DESC, m.id DESC
LIMIT 1;

-- name: ListMailThreadingRowsByIDs :many
SELECT id, thread_id, message_id_header, in_reply_to, references_json, received_at
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND id IN (sqlc.slice(ids));

-- name: ListMailThreadingRowsByThreads :many
SELECT id, thread_id, message_id_header, in_reply_to, references_json, received_at
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND thread_id IN (sqlc.slice(thread_ids));

-- name: ListMailThreadingRowsForAccount :many
SELECT id, thread_id, message_id_header, in_reply_to, references_json, received_at
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id);

-- name: CountMailThreadMessages :one
SELECT count(*)
FROM mail_messages
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND thread_id IN (sqlc.slice(thread_ids));

-- name: SetMailMessageThreadID :exec
UPDATE mail_messages
SET thread_id = sqlc.arg(thread_id),
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND thread_id <> sqlc.arg(thread_id);

-- name: UpsertMailThreadAlias :exec
INSERT INTO mail_thread_aliases (workspace_id, old_thread_id, mail_account_id, thread_id)
VALUES (sqlc.arg(workspace_id), sqlc.arg(old_thread_id), sqlc.arg(mail_account_id), sqlc.arg(thread_id))
ON CONFLICT (workspace_id, old_thread_id) DO UPDATE SET thread_id = excluded.thread_id;

-- name: RepointMailThreadAliases :exec
-- Aliases that pointed at a conversation that has just merged into another
-- now point at that one, so every alias resolves in one step.
UPDATE mail_thread_aliases
SET thread_id = sqlc.arg(new_thread_id)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND thread_id = sqlc.arg(old_thread_id);

-- name: GetMailThreadAlias :one
SELECT thread_id
FROM mail_thread_aliases
WHERE workspace_id = sqlc.arg(workspace_id)
  AND old_thread_id = sqlc.arg(old_thread_id);

-- name: ListMailThreadBackfill :many
SELECT workspace_id, mail_account_id
FROM mail_thread_backfill
ORDER BY mail_account_id;

-- name: MailThreadBackfillPending :one
SELECT EXISTS (
    SELECT 1 FROM mail_thread_backfill
    WHERE workspace_id = sqlc.arg(workspace_id) AND mail_account_id = sqlc.arg(mail_account_id)
) AS pending;

-- name: DeleteMailThreadBackfill :exec
DELETE FROM mail_thread_backfill
WHERE workspace_id = sqlc.arg(workspace_id) AND mail_account_id = sqlc.arg(mail_account_id);

-- name: ListMailConversationHeads :many
-- One row per conversation in a folder or view: the conversation's newest
-- message there. Keyset pagination runs over (sort_at, id) of that message.
SELECT m.*
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND (sqlc.arg(account_id) = '' OR m.mail_account_id = sqlc.arg(account_id))
  AND (sqlc.arg(folder_id) = '' OR m.folder_id = sqlc.arg(folder_id))
  AND (
      sqlc.arg(view_filter) = ''
      OR (sqlc.arg(view_filter) = 'all_inboxes' AND f.role = 'inbox')
      OR (sqlc.arg(view_filter) = 'flagged' AND m.is_flagged = 1 AND f.role NOT IN ('trash', 'spam'))
      OR (sqlc.arg(view_filter) = 'all_mail' AND f.role NOT IN ('trash', 'spam'))
  )
  AND (
      sqlc.arg(cursor_sort_at) = ''
      OR m.sort_at < sqlc.arg(cursor_sort_at)
      OR (m.sort_at = sqlc.arg(cursor_sort_at) AND m.id < sqlc.arg(cursor_id))
  )
  AND NOT EXISTS (
      SELECT 1
      FROM mail_messages n
      JOIN mail_folders nf ON nf.id = n.folder_id AND nf.workspace_id = n.workspace_id
      WHERE n.workspace_id = m.workspace_id
        AND m.thread_id <> ''
        AND n.thread_id = m.thread_id
        AND (n.sort_at > m.sort_at OR (n.sort_at = m.sort_at AND n.id > m.id))
        AND (sqlc.arg(account_id) = '' OR n.mail_account_id = sqlc.arg(account_id))
        AND (sqlc.arg(folder_id) = '' OR n.folder_id = sqlc.arg(folder_id))
        AND (
            sqlc.arg(view_filter) = ''
            OR (sqlc.arg(view_filter) = 'all_inboxes' AND nf.role = 'inbox')
            OR (sqlc.arg(view_filter) = 'flagged' AND n.is_flagged = 1 AND nf.role NOT IN ('trash', 'spam'))
            OR (sqlc.arg(view_filter) = 'all_mail' AND nf.role NOT IN ('trash', 'spam'))
        )
  )
ORDER BY m.sort_at DESC, m.id DESC
LIMIT sqlc.arg(page_size);

-- name: ListMailConversationMessages :many
-- Every stored non-draft copy of every message in the given conversations,
-- newest first. Drafts are excluded here and returned separately in
-- GetConversation.drafts. Copies in Trash or Spam are left out unless
-- include_hidden is set (when the User is looking at Trash or Spam itself).
SELECT sqlc.embed(m), f.role AS folder_role
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.thread_id IN (sqlc.slice(thread_ids))
  AND m.is_draft = 0
  AND f.role <> 'drafts'
  AND (sqlc.arg(include_hidden) = 1 OR f.role NOT IN ('trash', 'spam'))
ORDER BY m.received_at DESC, m.id DESC;

-- name: ListMailConversationStats :many
-- The few columns a conversation row needs from each non-draft message, oldest
-- first, with the same Drafts, Trash and Spam rule as ListMailConversationMessages.
SELECT m.id, m.thread_id, m.message_id_header, m.subject, m.from_name, m.from_address,
       m.is_read, m.is_flagged, m.has_attachments, m.received_at, m.pinned_at
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.thread_id IN (sqlc.slice(thread_ids))
  AND m.is_draft = 0
  AND f.role <> 'drafts'
  AND (sqlc.arg(include_hidden) = 1 OR f.role NOT IN ('trash', 'spam'))
ORDER BY m.received_at ASC, m.id ASC;

-- name: GetMailThreadLatestDraftAt :one
-- Latest edit timestamp across deduplicated Outpost drafts and unowned remote
-- Drafts-folder messages linked to thread_id (including via mail_thread_aliases).
-- Direct and aliased branches are split via UNION ALL so SQLite uses
-- idx_mail_drafts_ws_thread and idx_mail_messages_thread on every lookup.
-- Ownership predicate must stay in sync with unownedRemoteDraftWhere in
-- internal/mail/draft_sync.go and 00098_mail_thread_drafts_bump.sql.
SELECT CAST(COALESCE(MAX(draft_at), '') AS TEXT) AS max_draft_at
FROM (
    SELECT d.updated_at AS draft_at
    FROM mail_drafts d
    WHERE d.workspace_id = sqlc.arg(workspace_id)
      AND d.thread_id = sqlc.arg(thread_id)
    UNION ALL
    SELECT d.updated_at AS draft_at
    FROM mail_thread_aliases a
    JOIN mail_drafts d
        ON d.workspace_id = a.workspace_id
       AND d.thread_id = a.old_thread_id
    WHERE a.workspace_id = sqlc.arg(workspace_id)
      AND a.thread_id = sqlc.arg(thread_id)
    UNION ALL
    SELECT m.received_at AS draft_at
    FROM mail_messages m
    JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
    WHERE m.workspace_id = sqlc.arg(workspace_id)
      AND m.thread_id = sqlc.arg(thread_id)
      AND f.role = 'drafts'
      AND NOT EXISTS (
          SELECT 1 FROM mail_drafts d
          WHERE d.workspace_id = m.workspace_id
            AND (
                (d.remote_account_id = m.mail_account_id AND d.remote_folder_name = f.imap_name AND d.remote_uid > 0 AND d.remote_uidvalidity = m.uidvalidity AND d.remote_uid = m.uid)
                OR (m.message_id_header <> '' AND d.remote_account_id = m.mail_account_id AND d.remote_message_id = m.message_id_header AND (d.remote_uid = 0 OR d.remote_uidvalidity <> m.uidvalidity))
                OR (m.message_id_header <> '' AND d.mail_account_id = m.mail_account_id AND d.pending_sync_message_id = m.message_id_header)
            )
      )
      AND NOT EXISTS (
          SELECT 1 FROM mail_outbox o
          WHERE o.workspace_id = m.workspace_id
            AND o.status NOT IN ('sent', 'pending_approval')
            AND (
                (o.remote_draft_account_id = m.mail_account_id AND o.remote_draft_folder = f.imap_name AND o.remote_draft_uid > 0 AND o.remote_draft_uidvalidity = m.uidvalidity AND o.remote_draft_uid = m.uid)
                OR (m.message_id_header <> '' AND o.remote_draft_account_id = m.mail_account_id AND o.remote_draft_message_id = m.message_id_header AND (o.remote_draft_uid = 0 OR o.remote_draft_uidvalidity <> m.uidvalidity))
                OR (m.message_id_header <> '' AND o.mail_account_id = m.mail_account_id AND o.remote_draft_pending_message_id = m.message_id_header)
            )
      )
      AND NOT EXISTS (
          SELECT 1 FROM mail_draft_remote_deletes rd
          WHERE rd.workspace_id = m.workspace_id
            AND rd.mail_account_id = m.mail_account_id
            AND rd.folder_name = f.imap_name
            AND (
                (rd.uid > 0 AND rd.uidvalidity = m.uidvalidity AND rd.uid = m.uid)
                OR (m.message_id_header <> '' AND rd.message_id_header = m.message_id_header)
            )
      )
    UNION ALL
    SELECT m.received_at AS draft_at
    FROM mail_thread_aliases a
    JOIN mail_messages m
        ON m.workspace_id = a.workspace_id
       AND m.thread_id = a.old_thread_id
    JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
    WHERE a.workspace_id = sqlc.arg(workspace_id)
      AND a.thread_id = sqlc.arg(thread_id)
      AND f.role = 'drafts'
      AND NOT EXISTS (
          SELECT 1 FROM mail_drafts d
          WHERE d.workspace_id = m.workspace_id
            AND (
                (d.remote_account_id = m.mail_account_id AND d.remote_folder_name = f.imap_name AND d.remote_uid > 0 AND d.remote_uidvalidity = m.uidvalidity AND d.remote_uid = m.uid)
                OR (m.message_id_header <> '' AND d.remote_account_id = m.mail_account_id AND d.remote_message_id = m.message_id_header AND (d.remote_uid = 0 OR d.remote_uidvalidity <> m.uidvalidity))
                OR (m.message_id_header <> '' AND d.mail_account_id = m.mail_account_id AND d.pending_sync_message_id = m.message_id_header)
            )
      )
      AND NOT EXISTS (
          SELECT 1 FROM mail_outbox o
          WHERE o.workspace_id = m.workspace_id
            AND o.status NOT IN ('sent', 'pending_approval')
            AND (
                (o.remote_draft_account_id = m.mail_account_id AND o.remote_draft_folder = f.imap_name AND o.remote_draft_uid > 0 AND o.remote_draft_uidvalidity = m.uidvalidity AND o.remote_draft_uid = m.uid)
                OR (m.message_id_header <> '' AND o.remote_draft_account_id = m.mail_account_id AND o.remote_draft_message_id = m.message_id_header AND (o.remote_draft_uid = 0 OR o.remote_draft_uidvalidity <> m.uidvalidity))
                OR (m.message_id_header <> '' AND o.mail_account_id = m.mail_account_id AND o.remote_draft_pending_message_id = m.message_id_header)
            )
      )
      AND NOT EXISTS (
          SELECT 1 FROM mail_draft_remote_deletes rd
          WHERE rd.workspace_id = m.workspace_id
            AND rd.mail_account_id = m.mail_account_id
            AND rd.folder_name = f.imap_name
            AND (
                (rd.uid > 0 AND rd.uidvalidity = m.uidvalidity AND rd.uid = m.uid)
                OR (m.message_id_header <> '' AND rd.message_id_header = m.message_id_header)
            )
      )
);

-- name: ClearMailThreadDraftBump :exec
-- Restores sort_at on every message of thread_id when no linked draft remains.
UPDATE mail_messages
SET draft_bumped_at = '',
    sort_at = max(received_at, COALESCE(resurfaced_at, ''))
WHERE workspace_id = sqlc.arg(workspace_id)
  AND thread_id = sqlc.arg(thread_id)
  AND (draft_bumped_at <> '' OR sort_at <> max(received_at, COALESCE(resurfaced_at, '')));

-- name: ApplyMailThreadDraftBump :exec
-- Sets draft_bumped_at and recomputes stored sort_at on the newest non-draft
-- message per non-draft/non-hidden/non-sent folder in thread_id, clearing stale
-- bumps on older messages in the same thread. Sent is excluded so autosaving an
-- unsent draft never reorders Sent or creates duplicate draft rows in flat All Mail.
UPDATE mail_messages
SET draft_bumped_at = CASE
        WHEN mail_messages.is_draft = 0
         AND EXISTS (
             SELECT 1 FROM mail_folders f
             WHERE f.id = mail_messages.folder_id
               AND f.workspace_id = mail_messages.workspace_id
               AND f.role NOT IN ('drafts', 'trash', 'spam', 'sent')
         )
         AND NOT EXISTS (
             SELECT 1 FROM mail_messages n
             WHERE n.workspace_id = mail_messages.workspace_id
               AND n.folder_id = mail_messages.folder_id
               AND n.thread_id = mail_messages.thread_id
               AND n.is_draft = 0
               AND (
                   max(n.received_at, COALESCE(n.resurfaced_at, '')) > max(mail_messages.received_at, COALESCE(mail_messages.resurfaced_at, ''))
                   OR (
                       max(n.received_at, COALESCE(n.resurfaced_at, '')) = max(mail_messages.received_at, COALESCE(mail_messages.resurfaced_at, ''))
                       AND n.id > mail_messages.id
                   )
               )
         )
        THEN CAST(sqlc.arg(draft_bumped_at) AS TEXT)
        ELSE ''
    END,
    sort_at = max(
        mail_messages.received_at,
        COALESCE(mail_messages.resurfaced_at, ''),
        CASE
            WHEN mail_messages.is_draft = 0
             AND EXISTS (
                 SELECT 1 FROM mail_folders f
                 WHERE f.id = mail_messages.folder_id
                   AND f.workspace_id = mail_messages.workspace_id
                   AND f.role NOT IN ('drafts', 'trash', 'spam', 'sent')
             )
             AND NOT EXISTS (
                 SELECT 1 FROM mail_messages n
                 WHERE n.workspace_id = mail_messages.workspace_id
                   AND n.folder_id = mail_messages.folder_id
                   AND n.thread_id = mail_messages.thread_id
                   AND n.is_draft = 0
                   AND (
                       max(n.received_at, COALESCE(n.resurfaced_at, '')) > max(mail_messages.received_at, COALESCE(mail_messages.resurfaced_at, ''))
                       OR (
                           max(n.received_at, COALESCE(n.resurfaced_at, '')) = max(mail_messages.received_at, COALESCE(mail_messages.resurfaced_at, ''))
                           AND n.id > mail_messages.id
                       )
                   )
             )
            THEN CAST(sqlc.arg(draft_bumped_at) AS TEXT)
            ELSE ''
        END
    )
WHERE mail_messages.workspace_id = sqlc.arg(workspace_id)
  AND mail_messages.thread_id = sqlc.arg(thread_id);

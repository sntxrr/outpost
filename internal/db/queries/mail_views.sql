-- Built-in Mail Views: materialized memberships, move-resilient overrides,
-- live unread counts, filtered message/conversation lists, and local backfill.
--
-- Folder scope: memberships are kept for mail in any non-Trash/Spam/Drafts
-- folder, but views only show (and count) Inbox mail. A Rule-backed view also
-- shows mail in the folder its rule files mail into (the move_to_folder target,
-- or Archive for an archive action). The read queries below repeat that
-- predicate; ruleViewScope.shows in internal/mail/views_classify.go mirrors it.

-- name: UpsertMailViewMembership :exec
INSERT INTO mail_view_memberships (
    workspace_id, view_id, message_id, source, created_at, updated_at
) VALUES (
    sqlc.arg(workspace_id), sqlc.arg(view_id), sqlc.arg(message_id),
    sqlc.arg(source), sqlc.arg(created_at), sqlc.arg(updated_at)
)
ON CONFLICT(workspace_id, view_id, message_id) DO UPDATE SET
    source = excluded.source,
    updated_at = excluded.updated_at;

-- name: DeleteMailViewAutoMembership :execrows
DELETE FROM mail_view_memberships
WHERE workspace_id = sqlc.arg(workspace_id)
  AND view_id = sqlc.arg(view_id)
  AND message_id = sqlc.arg(message_id)
  AND source = 'auto';

-- name: DeleteMailViewMembership :execrows
DELETE FROM mail_view_memberships
WHERE workspace_id = sqlc.arg(workspace_id)
  AND view_id = sqlc.arg(view_id)
  AND message_id = sqlc.arg(message_id);

-- name: ListMailViewMembershipsForMessage :many
SELECT view_id, source
FROM mail_view_memberships
WHERE workspace_id = sqlc.arg(workspace_id)
  AND message_id = sqlc.arg(message_id)
ORDER BY view_id ASC;

-- name: ListActiveMailViewIDsForMessages :many
SELECT v.message_id, v.view_id
FROM mail_view_memberships v
JOIN mail_messages m ON m.id = v.message_id AND m.workspace_id = v.workspace_id
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE v.workspace_id = sqlc.arg(workspace_id)
  AND v.message_id IN (sqlc.slice('message_ids'))
  AND v.source IN ('auto', 'manual_add')
  AND m.is_draft = 0
  AND (
      f.role = 'inbox'
      OR (
          substr(v.view_id, 1, 4) = 'mrl_'
          AND f.role NOT IN ('trash', 'spam', 'drafts')
          AND EXISTS (
              SELECT 1
              FROM mail_rules sr, json_each(sr.actions_json) sa
              WHERE sr.workspace_id = m.workspace_id
                AND sr.id = v.view_id
                AND (
                    (json_extract(sa.value, '$.type') = 'move_to_folder'
                     AND json_extract(sa.value, '$.folder_id') = f.id)
                    OR (json_extract(sa.value, '$.type') = 'archive' AND f.role = 'archive')
                )
          )
      )
  )
  AND (
      substr(v.view_id, 1, 4) <> 'mrl_'
      OR EXISTS (
          SELECT 1
          FROM mail_rules r
          WHERE r.workspace_id = v.workspace_id
            AND r.id = v.view_id
            AND r.enabled = 1
            AND r.show_as_view = 1
      )
  )
ORDER BY v.message_id ASC, v.view_id ASC;

-- name: ListMailViewOverridesForKey :many
SELECT view_id, action
FROM mail_view_overrides
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND view_override_key = sqlc.arg(view_override_key)
ORDER BY view_id ASC;

-- name: GetMailViewOverride :one
SELECT *
FROM mail_view_overrides
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND view_id = sqlc.arg(view_id)
  AND view_override_key = sqlc.arg(view_override_key);

-- name: UpsertMailViewOverride :exec
INSERT INTO mail_view_overrides (
    workspace_id, mail_account_id, view_id, view_override_key, action, updated_at
) VALUES (
    sqlc.arg(workspace_id), sqlc.arg(mail_account_id), sqlc.arg(view_id),
    sqlc.arg(view_override_key), sqlc.arg(action), sqlc.arg(updated_at)
)
ON CONFLICT(workspace_id, mail_account_id, view_id, view_override_key) DO UPDATE SET
    action = excluded.action,
    updated_at = excluded.updated_at;

-- name: DeleteMailViewOverride :execrows
DELETE FROM mail_view_overrides
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id)
  AND view_id = sqlc.arg(view_id)
  AND view_override_key = sqlc.arg(view_override_key);

-- name: ListMailMessagesByViewOverrideKey :many
SELECT sqlc.embed(m), f.role AS folder_role
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.mail_account_id = sqlc.arg(mail_account_id)
  AND m.view_override_key = sqlc.arg(view_override_key)
ORDER BY m.sort_at DESC, m.id DESC;

-- name: CountUnreadMailViews :many
SELECT
    v.view_id,
    CAST(COUNT(DISTINCT m.id) AS INTEGER) AS unread_messages,
    CAST(COUNT(DISTINCT CASE WHEN m.thread_id <> '' THEN m.thread_id ELSE m.id END) AS INTEGER) AS unread_conversations
FROM mail_view_memberships v
JOIN mail_messages m ON m.id = v.message_id AND m.workspace_id = v.workspace_id
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE v.workspace_id = sqlc.arg(workspace_id)
  AND v.source IN ('auto', 'manual_add')
  AND m.is_read = 0
  AND m.is_draft = 0
  AND (
      f.role = 'inbox'
      OR (
          substr(v.view_id, 1, 4) = 'mrl_'
          AND f.role NOT IN ('trash', 'spam', 'drafts')
          AND EXISTS (
              SELECT 1
              FROM mail_rules sr, json_each(sr.actions_json) sa
              WHERE sr.workspace_id = m.workspace_id
                AND sr.id = v.view_id
                AND (
                    (json_extract(sa.value, '$.type') = 'move_to_folder'
                     AND json_extract(sa.value, '$.folder_id') = f.id)
                    OR (json_extract(sa.value, '$.type') = 'archive' AND f.role = 'archive')
                )
          )
      )
  )
GROUP BY v.view_id;

-- name: AccountHasAnyMailViewMemberships :one
SELECT CAST(EXISTS (
    SELECT 1
    FROM mail_view_memberships v
    JOIN mail_messages m ON m.id = v.message_id AND m.workspace_id = v.workspace_id
    WHERE v.workspace_id = sqlc.arg(workspace_id)
      AND m.mail_account_id = sqlc.arg(mail_account_id)
      AND v.source IN ('auto', 'manual_add')
) AS INTEGER) AS has_any;

-- name: ListMailViewMessagesBefore :many
SELECT m.*
FROM mail_messages m
JOIN mail_view_memberships v
  ON v.workspace_id = m.workspace_id
 AND v.view_id = sqlc.arg(view_id)
 AND v.message_id = m.id
 AND v.source IN ('auto', 'manual_add')
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND (sqlc.arg(account_id) = '' OR m.mail_account_id = sqlc.arg(account_id))
  AND m.is_draft = 0
  AND (
      f.role = 'inbox'
      OR (
          substr(v.view_id, 1, 4) = 'mrl_'
          AND f.role NOT IN ('trash', 'spam', 'drafts')
          AND EXISTS (
              SELECT 1
              FROM mail_rules sr, json_each(sr.actions_json) sa
              WHERE sr.workspace_id = m.workspace_id
                AND sr.id = v.view_id
                AND (
                    (json_extract(sa.value, '$.type') = 'move_to_folder'
                     AND json_extract(sa.value, '$.folder_id') = f.id)
                    OR (json_extract(sa.value, '$.type') = 'archive' AND f.role = 'archive')
                )
          )
      )
  )
  AND (CAST(sqlc.arg(only_unread) AS INTEGER) = 0 OR m.is_read = 0)
  AND (CAST(sqlc.arg(only_starred) AS INTEGER) = 0 OR m.is_flagged = 1)
  AND (CAST(sqlc.arg(only_has_attachment) AS INTEGER) = 0 OR m.has_attachments = 1)
  AND (m.sort_at, m.id) < (sqlc.arg(before_sort_at), sqlc.arg(before_id))
ORDER BY m.sort_at DESC, m.id DESC
LIMIT sqlc.arg(page_size);

-- name: ListMailViewConversationHeadsBefore :many
SELECT m.*
FROM mail_messages m
JOIN mail_view_memberships v
  ON v.workspace_id = m.workspace_id
 AND v.view_id = sqlc.arg(view_id)
 AND v.message_id = m.id
 AND v.source IN ('auto', 'manual_add')
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND (sqlc.arg(account_id) = '' OR m.mail_account_id = sqlc.arg(account_id))
  AND m.is_draft = 0
  AND (
      f.role = 'inbox'
      OR (
          substr(v.view_id, 1, 4) = 'mrl_'
          AND f.role NOT IN ('trash', 'spam', 'drafts')
          AND EXISTS (
              SELECT 1
              FROM mail_rules sr, json_each(sr.actions_json) sa
              WHERE sr.workspace_id = m.workspace_id
                AND sr.id = v.view_id
                AND (
                    (json_extract(sa.value, '$.type') = 'move_to_folder'
                     AND json_extract(sa.value, '$.folder_id') = f.id)
                    OR (json_extract(sa.value, '$.type') = 'archive' AND f.role = 'archive')
                )
          )
      )
  )
  AND (CAST(sqlc.arg(only_unread) AS INTEGER) = 0 OR m.is_read = 0)
  AND (CAST(sqlc.arg(only_starred) AS INTEGER) = 0 OR m.is_flagged = 1)
  AND (CAST(sqlc.arg(only_has_attachment) AS INTEGER) = 0 OR m.has_attachments = 1)
  AND (m.sort_at, m.id) < (sqlc.arg(before_sort_at), sqlc.arg(before_id))
  AND NOT EXISTS (
      SELECT 1
      FROM mail_messages n
      JOIN mail_view_memberships nv
        ON nv.workspace_id = n.workspace_id
       AND nv.view_id = sqlc.arg(view_id)
       AND nv.message_id = n.id
       AND nv.source IN ('auto', 'manual_add')
      JOIN mail_folders nf ON nf.id = n.folder_id AND nf.workspace_id = n.workspace_id
      WHERE n.workspace_id = m.workspace_id
        AND m.thread_id <> ''
        AND n.thread_id = m.thread_id
        AND (sqlc.arg(account_id) = '' OR n.mail_account_id = sqlc.arg(account_id))
        AND n.is_draft = 0
        AND (
            nf.role = 'inbox'
            OR (
                substr(nv.view_id, 1, 4) = 'mrl_'
                AND nf.role NOT IN ('trash', 'spam', 'drafts')
                AND EXISTS (
                    SELECT 1
                    FROM mail_rules sr, json_each(sr.actions_json) sa
                    WHERE sr.workspace_id = n.workspace_id
                      AND sr.id = nv.view_id
                      AND (
                          (json_extract(sa.value, '$.type') = 'move_to_folder'
                           AND json_extract(sa.value, '$.folder_id') = nf.id)
                          OR (json_extract(sa.value, '$.type') = 'archive' AND nf.role = 'archive')
                      )
                )
            )
        )
        AND (CAST(sqlc.arg(only_unread) AS INTEGER) = 0 OR n.is_read = 0)
        AND (CAST(sqlc.arg(only_starred) AS INTEGER) = 0 OR n.is_flagged = 1)
        AND (CAST(sqlc.arg(only_has_attachment) AS INTEGER) = 0 OR n.has_attachments = 1)
        AND (n.sort_at, n.id) > (m.sort_at, m.id)
  )
ORDER BY m.sort_at DESC, m.id DESC
LIMIT sqlc.arg(page_size);

-- name: ListActiveThreadMessagesForView :many
SELECT
    sqlc.embed(m),
    f.role AS folder_role,
    CAST(coalesce(v.source, '') AS TEXT) AS membership_source
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
LEFT JOIN mail_view_memberships v
  ON v.workspace_id = m.workspace_id
 AND v.view_id = sqlc.arg(view_id)
 AND v.message_id = m.id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.thread_id = sqlc.arg(thread_id)
  AND m.is_draft = 0
  AND (
      f.role = 'inbox'
      OR (
          substr(sqlc.arg(view_id), 1, 4) = 'mrl_'
          AND f.role NOT IN ('trash', 'spam', 'drafts')
          AND EXISTS (
              SELECT 1
              FROM mail_rules sr, json_each(sr.actions_json) sa
              WHERE sr.workspace_id = m.workspace_id
                AND sr.id = sqlc.arg(view_id)
                AND (
                    (json_extract(sa.value, '$.type') = 'move_to_folder'
                     AND json_extract(sa.value, '$.folder_id') = f.id)
                    OR (json_extract(sa.value, '$.type') = 'archive' AND f.role = 'archive')
                )
          )
      )
  )
ORDER BY m.sort_at DESC, m.id DESC;

-- name: GetMailViewsBackfillState :one
SELECT *
FROM mail_views_backfill_state
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id);

-- name: UpsertMailViewsBackfillState :exec
INSERT INTO mail_views_backfill_state (
    mail_account_id, workspace_id, status, processed_count,
    cursor_received_at, cursor_message_id, updated_at
) VALUES (
    sqlc.arg(mail_account_id), sqlc.arg(workspace_id), sqlc.arg(status),
    sqlc.arg(processed_count), sqlc.arg(cursor_received_at), sqlc.arg(cursor_message_id),
    sqlc.arg(updated_at)
)
ON CONFLICT(mail_account_id) DO UPDATE SET
    status = excluded.status,
    processed_count = excluded.processed_count,
    cursor_received_at = excluded.cursor_received_at,
    cursor_message_id = excluded.cursor_message_id,
    updated_at = excluded.updated_at;

-- name: ListMailAccountsNeedingViewsBackfill :many
SELECT a.id, a.workspace_id
FROM mail_accounts a
JOIN workspaces w ON w.id = a.workspace_id
JOIN users u ON u.id = w.user_id
LEFT JOIN mail_views_backfill_state s ON s.mail_account_id = a.id
WHERE u.status = 'active'
  AND (s.mail_account_id IS NULL OR s.status <> 'completed')
  AND (
      s.mail_account_id IS NOT NULL
      OR EXISTS (
          SELECT 1
          FROM mail_messages m
          WHERE m.workspace_id = a.workspace_id
            AND m.mail_account_id = a.id
      )
  )
ORDER BY a.workspace_id ASC, a.id ASC;

-- name: ListMailViewsBackfillBatch :many
SELECT sqlc.embed(m), f.role AS folder_role
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.mail_account_id = sqlc.arg(mail_account_id)
  AND (
      sqlc.arg(cursor_message_id) = ''
      OR (m.received_at, m.id) < (sqlc.arg(cursor_received_at), sqlc.arg(cursor_message_id))
  )
ORDER BY m.received_at DESC, m.id DESC
LIMIT sqlc.arg(batch_limit);

-- name: BackfillMailMessageViewColumns :exec
UPDATE mail_messages
SET view_override_key = CASE WHEN view_override_key = '' THEN sqlc.arg(view_override_key) ELSE view_override_key END,
    has_calendar_invite = CASE WHEN has_calendar_invite = 0 THEN sqlc.arg(has_calendar_invite) ELSE has_calendar_invite END
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id);

-- name: DeleteMailViewMembershipsForView :execrows
DELETE FROM mail_view_memberships
WHERE workspace_id = sqlc.arg(workspace_id)
  AND view_id = sqlc.arg(view_id);

-- name: DeleteMailViewOverridesForView :execrows
DELETE FROM mail_view_overrides
WHERE workspace_id = sqlc.arg(workspace_id)
  AND view_id = sqlc.arg(view_id);

-- name: DeleteStaleRuleViewAutoMemberships :execrows
DELETE FROM mail_view_memberships
WHERE mail_view_memberships.workspace_id = sqlc.arg(workspace_id)
  AND mail_view_memberships.view_id = sqlc.arg(view_id)
  AND mail_view_memberships.source = 'auto'
  AND EXISTS (
      SELECT 1
      FROM mail_messages m
      JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
      WHERE m.workspace_id = mail_view_memberships.workspace_id
        AND m.id = mail_view_memberships.message_id
        AND (
            m.is_draft <> 0
            OR f.role IN ('trash', 'spam', 'drafts')
            OR (sqlc.arg(mail_account_id) <> '' AND m.mail_account_id <> sqlc.arg(mail_account_id))
        )
  );

-- name: ListMailRuleViewBackfillBatch :many
SELECT sqlc.embed(m), f.role AS folder_role, CAST(m.rowid AS INTEGER) AS message_rowid
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND (sqlc.arg(mail_account_id) = '' OR m.mail_account_id = sqlc.arg(mail_account_id))
  AND m.is_draft = 0
  AND f.role NOT IN ('trash', 'spam', 'drafts')
  AND (
      CAST(sqlc.arg(cursor_rowid) AS INTEGER) = 0
      OR m.rowid < CAST(sqlc.arg(cursor_rowid) AS INTEGER)
  )
ORDER BY m.rowid DESC
LIMIT sqlc.arg(batch_limit);

-- name: GetMailViewMembershipSource :one
SELECT source
FROM mail_view_memberships
WHERE workspace_id = sqlc.arg(workspace_id)
  AND view_id = sqlc.arg(view_id)
  AND message_id = sqlc.arg(message_id);

-- name: MailWorkspaceActive :one
SELECT CAST(EXISTS (
    SELECT 1
    FROM workspaces w
    JOIN users u ON u.id = w.user_id
    WHERE w.id = sqlc.arg(workspace_id)
      AND u.status = 'active'
) AS INTEGER) AS active;

-- name: CancelQueuedRuleViewBackfillJob :execrows
UPDATE jobs
SET status = 'cancelled',
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND kind = 'maintenance.mail_rule_view_backfill'
  AND dedupe_key = sqlc.arg(dedupe_key)
  AND status = 'queued';

-- name: UpdateMailMessagePurchaseScores :exec
UPDATE mail_messages
SET purchase_base_score = sqlc.arg(purchase_base_score),
    shipping_base_score = sqlc.arg(shipping_base_score),
    purchase_kind = COALESCE(NULLIF(sqlc.arg(purchase_kind), ''), 'none')
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id);

-- name: GetMailPurchaseSenderFeedback :one
SELECT *
FROM mail_purchase_sender_feedback
WHERE workspace_id = sqlc.arg(workspace_id)
  AND sender_address = sqlc.arg(sender_address);

-- name: ListMailPurchaseSenderFeedback :many
SELECT *
FROM mail_purchase_sender_feedback
WHERE workspace_id = sqlc.arg(workspace_id)
ORDER BY sender_address ASC;

-- name: UpsertMailPurchaseSenderFeedback :exec
INSERT INTO mail_purchase_sender_feedback (
    workspace_id, sender_address, bias_level, updated_at
) VALUES (
    sqlc.arg(workspace_id), sqlc.arg(sender_address), sqlc.arg(bias_level), sqlc.arg(updated_at)
)
ON CONFLICT(workspace_id, sender_address) DO UPDATE SET
    bias_level = excluded.bias_level,
    updated_at = excluded.updated_at;

-- name: DeleteMailPurchaseSenderFeedback :execrows
DELETE FROM mail_purchase_sender_feedback
WHERE workspace_id = sqlc.arg(workspace_id)
  AND sender_address = sqlc.arg(sender_address);

-- name: DeleteAllMailPurchaseSenderFeedback :execrows
DELETE FROM mail_purchase_sender_feedback
WHERE workspace_id = sqlc.arg(workspace_id);

-- name: ListActiveIncomingMailMessagesBySender :many
SELECT sqlc.embed(m), f.role AS folder_role
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.is_draft = 0
  AND m.from_address <> ''
  AND lower(trim(m.from_address)) = sqlc.arg(sender_address)
  AND f.role NOT IN ('trash', 'spam', 'drafts', 'sent')
ORDER BY m.sort_at DESC, m.id DESC;

-- name: ListMailPurchasesReconcileBatch :many
SELECT sqlc.embed(m), f.role AS folder_role, CAST(m.rowid AS INTEGER) AS message_rowid
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND m.is_draft = 0
  AND f.role NOT IN ('trash', 'spam', 'drafts', 'sent')
  AND (
      CAST(sqlc.arg(cursor_rowid) AS INTEGER) = 0
      OR m.rowid < CAST(sqlc.arg(cursor_rowid) AS INTEGER)
  )
ORDER BY m.rowid DESC
LIMIT sqlc.arg(batch_limit);

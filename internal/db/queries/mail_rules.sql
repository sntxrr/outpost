-- name: ListMailRules :many
SELECT *
FROM mail_rules
WHERE workspace_id = sqlc.arg(workspace_id)
ORDER BY position ASC, id ASC;

-- name: GetMailRule :one
SELECT *
FROM mail_rules
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id);

-- name: NextMailRulePosition :one
SELECT CAST(coalesce(MAX(position) + 1, 0) AS INTEGER) AS next_position
FROM mail_rules
WHERE workspace_id = sqlc.arg(workspace_id);

-- name: CountMailRules :one
SELECT count(*)
FROM mail_rules
WHERE workspace_id = sqlc.arg(workspace_id);

-- name: CreateMailRule :one
INSERT INTO mail_rules (
    id, workspace_id, mail_account_id, name, enabled, position,
    match_mode, conditions_json, actions_json, stop_processing,
    show_as_view, view_name,
    match_count, last_matched_at, version, created_at, updated_at
) VALUES (
    sqlc.arg(id),
    sqlc.arg(workspace_id),
    sqlc.arg(mail_account_id),
    sqlc.arg(name),
    sqlc.arg(enabled),
    sqlc.arg(position),
    sqlc.arg(match_mode),
    sqlc.arg(conditions_json),
    sqlc.arg(actions_json),
    sqlc.arg(stop_processing),
    sqlc.arg(show_as_view),
    sqlc.arg(view_name),
    0,
    NULL,
    1,
    sqlc.arg(created_at),
    sqlc.arg(updated_at)
)
RETURNING *;

-- name: UpdateMailRule :one
UPDATE mail_rules
SET mail_account_id = sqlc.arg(mail_account_id),
    name = sqlc.arg(name),
    enabled = sqlc.arg(enabled),
    match_mode = sqlc.arg(match_mode),
    conditions_json = sqlc.arg(conditions_json),
    actions_json = sqlc.arg(actions_json),
    stop_processing = sqlc.arg(stop_processing),
    show_as_view = sqlc.arg(show_as_view),
    view_name = sqlc.arg(view_name),
    version = version + 1,
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND version = sqlc.arg(version)
RETURNING *;

-- name: UpdateMailRulePosition :one
UPDATE mail_rules
SET position = sqlc.arg(position),
    updated_at = sqlc.arg(updated_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
RETURNING *;

-- name: DeleteMailRule :execrows
DELETE FROM mail_rules
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND version = sqlc.arg(version);

-- name: DeleteMailRulesForAccount :exec
DELETE FROM mail_rules
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id);

-- name: ListEnabledMailRules :many
SELECT *
FROM mail_rules
WHERE workspace_id = sqlc.arg(workspace_id)
  AND enabled = 1
ORDER BY position ASC, id ASC;

-- name: ListEnabledRuleViews :many
SELECT id, name, view_name, position
FROM mail_rules
WHERE workspace_id = sqlc.arg(workspace_id)
  AND enabled = 1
  AND show_as_view = 1
ORDER BY position ASC, id ASC;

-- name: ListMailAccountRules :many
SELECT id, show_as_view
FROM mail_rules
WHERE workspace_id = sqlc.arg(workspace_id)
  AND mail_account_id = sqlc.arg(mail_account_id);

-- name: RecordMailRuleMatches :exec
UPDATE mail_rules
SET match_count = match_count + sqlc.arg(match_delta),
    last_matched_at = CASE
        WHEN last_matched_at IS NULL OR last_matched_at < sqlc.arg(last_matched_at)
        THEN sqlc.arg(last_matched_at)
        ELSE last_matched_at
    END
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id);

-- name: ListMailInboxMessagesForRuleRun :many
SELECT m.*
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND f.role = 'inbox'
  AND m.is_draft = 0
  AND (sqlc.arg(mail_account_id) = '' OR m.mail_account_id = sqlc.arg(mail_account_id))
ORDER BY m.received_at DESC, m.id DESC
LIMIT sqlc.arg(scan_limit);

-- name: CountMailInboxMessagesUpToLimit :one
SELECT COUNT(*) FROM (
    SELECT 1
    FROM mail_messages m
    JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
    WHERE m.workspace_id = sqlc.arg(workspace_id)
      AND f.role = 'inbox'
      AND m.is_draft = 0
      AND (sqlc.arg(mail_account_id) = '' OR m.mail_account_id = sqlc.arg(mail_account_id))
    LIMIT sqlc.arg(scan_limit)
);

-- name: ListMailInboxMessagesForRuleRunPage :many
SELECT m.*
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
WHERE m.workspace_id = sqlc.arg(workspace_id)
  AND f.role = 'inbox'
  AND m.is_draft = 0
  AND (sqlc.arg(mail_account_id) = '' OR m.mail_account_id = sqlc.arg(mail_account_id))
  AND (
    sqlc.arg(after_received_at) = ''
    OR m.received_at < sqlc.arg(after_received_at)
    OR (m.received_at = sqlc.arg(after_received_at) AND m.id < sqlc.arg(after_id))
  )
ORDER BY m.received_at DESC, m.id DESC
LIMIT sqlc.arg(page_limit);

-- name: InsertMailRuleRun :one
INSERT INTO mail_rule_runs (
    id, workspace_id, rule_id, rule_name, dest_folder_id,
    status, applied_count, skipped_count, completed_at, created_at
) VALUES (
    sqlc.arg(id),
    sqlc.arg(workspace_id),
    sqlc.arg(rule_id),
    sqlc.arg(rule_name),
    sqlc.arg(dest_folder_id),
    sqlc.arg(status),
    sqlc.arg(applied_count),
    sqlc.arg(skipped_count),
    sqlc.arg(completed_at),
    sqlc.arg(created_at)
)
RETURNING *;

-- name: GetMailRuleRun :one
SELECT *
FROM mail_rule_runs
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id);

-- name: MarkMailRuleRunRunning :execrows
UPDATE mail_rule_runs
SET status = 'running'
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND status = 'queued';

-- name: UpdateMailRuleRunCounts :exec
UPDATE mail_rule_runs
SET applied_count = sqlc.arg(applied_count),
    skipped_count = sqlc.arg(skipped_count)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND status IN ('queued', 'running');

-- name: FinishMailRuleRun :execrows
UPDATE mail_rule_runs
SET status = sqlc.arg(status),
    applied_count = sqlc.arg(applied_count),
    skipped_count = sqlc.arg(skipped_count),
    completed_at = sqlc.arg(completed_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND status IN ('queued', 'running');

-- name: FailMailRuleRun :execrows
UPDATE mail_rule_runs
SET status = 'failed',
    completed_at = sqlc.arg(completed_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND status IN ('queued', 'running');

-- name: DeleteIncompleteMailRuleRun :execrows
DELETE FROM mail_rule_runs
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND status IN ('queued', 'running');

-- name: ListRecentMailRuleRuns :many
SELECT r.id, r.workspace_id, r.rule_id, r.rule_name, r.dest_folder_id,
       r.status, r.applied_count, r.skipped_count, r.completed_at, r.created_at,
       CAST(coalesce(f.id, '') AS TEXT) AS live_dest_folder_id,
       CAST(coalesce(NULLIF(f.display_name, ''), f.imap_name, '') AS TEXT) AS live_dest_folder_name
FROM mail_rule_runs r
LEFT JOIN mail_folders f
  ON f.id = r.dest_folder_id
 AND f.workspace_id = r.workspace_id
 AND f.selectable = 1
WHERE r.workspace_id = sqlc.arg(workspace_id)
  AND r.status IN ('completed', 'failed')
  AND r.completed_at IS NOT NULL
ORDER BY r.completed_at DESC, r.id DESC
LIMIT sqlc.arg(page_limit);

-- name: DeleteMailRuleRunsBefore :execrows
DELETE FROM mail_rule_runs
WHERE (completed_at IS NOT NULL AND completed_at < sqlc.arg(cutoff))
   OR (completed_at IS NULL AND created_at < sqlc.arg(cutoff));

-- name: BackfillMailMessageListHeaders :exec
UPDATE mail_messages
SET list_id = CASE WHEN list_id = '' THEN sqlc.arg(list_id) ELSE list_id END,
    list_unsubscribe = CASE WHEN list_unsubscribe = '' OR list_key = '' THEN sqlc.arg(list_unsubscribe) ELSE list_unsubscribe END,
    list_unsubscribe_post = CASE WHEN list_unsubscribe_post = '' OR list_key = '' THEN sqlc.arg(list_unsubscribe_post) ELSE list_unsubscribe_post END,
    list_unsubscribe_dkim_ok = CASE WHEN list_key = '' THEN sqlc.arg(list_unsubscribe_dkim_ok) ELSE list_unsubscribe_dkim_ok END,
    list_key = CASE WHEN list_key = '' THEN sqlc.arg(list_key) ELSE list_key END,
    auto_submitted_kind = CASE WHEN auto_submitted_kind = 'none' OR list_key = '' THEN COALESCE(NULLIF(sqlc.arg(auto_submitted_kind), ''), 'none') ELSE auto_submitted_kind END,
    auth_dmarc_pass = CASE WHEN auth_dmarc_pass = 0 AND list_key = '' THEN sqlc.arg(auth_dmarc_pass) ELSE auth_dmarc_pass END,
    auth_bimi_selector = CASE WHEN auth_bimi_selector = '' AND list_key = '' THEN sqlc.arg(auth_bimi_selector) ELSE auth_bimi_selector END,
    auth_sender_verified = CASE WHEN auth_sender_verified = 0 AND list_key = '' THEN sqlc.arg(auth_sender_verified) ELSE auth_sender_verified END
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND (list_id = '' OR list_unsubscribe = '' OR list_key = '');

-- name: WorkspaceHasAnyMailDrafts :one
SELECT CAST(
    EXISTS (SELECT 1 FROM mail_drafts d WHERE d.workspace_id = sqlc.arg(workspace_id))
    OR EXISTS (SELECT 1 FROM mail_messages m WHERE m.workspace_id = sqlc.arg(workspace_id) AND m.is_draft = 1)
AS INTEGER) AS has_drafts;

-- +goose Up
-- Gated SQLite triggers on mail_messages and mail_folders that enqueue dirty
-- items into embedding_dirty_items whenever a non-draft message with a fetched
-- body (body_fetched = 1) and indexable text is inserted or its body_fetched,
-- text_body, snippet, or subject changes, while writing zero dirty rows when
-- embeddings are disabled (embedding_runtime_state.enabled != 1) or when a
-- message is headers-only (body_fetched = 0, including opt-out purge resets
-- transitioning body_fetched 1 -> 0). Transitions into Drafts purge existing
-- embedding_item_refs and pending dirty rows immediately (even when embeddings
-- are disabled); transitions out of Drafts enqueue dirty items when enabled
-- and body_fetched = 1. Covers IMAP sync, local-copy prefetch, on-demand open,
-- POP3 download, local sent copies, flag/folder transitions, and text-archive
-- writes automatically.

-- +goose StatementBegin
CREATE TRIGGER mark_mail_embedding_dirty_insert
AFTER INSERT ON mail_messages
WHEN (SELECT enabled FROM embedding_runtime_state WHERE id = 1) = 1
  AND NEW.body_fetched = 1
  AND NEW.is_draft = 0
  AND (
      trim(NEW.subject, ' ' || char(9) || char(10) || char(13)) <> ''
      OR (NEW.text_body <> '' AND trim(NEW.text_body, ' ' || char(9) || char(10) || char(13)) <> '')
      OR trim(NEW.snippet, ' ' || char(9) || char(10) || char(13)) <> ''
  )
  AND EXISTS (
      SELECT 1 FROM mail_folders f
      WHERE f.id = NEW.folder_id
        AND f.workspace_id = NEW.workspace_id
        AND f.role <> 'drafts'
  )
BEGIN
    INSERT INTO embedding_dirty_items (workspace_id, item_kind, item_id, dirty_seq, updated_at)
    VALUES (
        NEW.workspace_id,
        'mail',
        NEW.id,
        1,
        CASE WHEN NEW.updated_at <> '' THEN NEW.updated_at ELSE strftime('%Y-%m-%dT%H:%M:%f000Z', 'now') END
    )
    ON CONFLICT (workspace_id, item_kind, item_id) DO UPDATE SET
        dirty_seq = embedding_dirty_items.dirty_seq + 1,
        updated_at = excluded.updated_at;
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER mark_mail_embedding_dirty_update
AFTER UPDATE OF body_fetched, text_body, snippet, subject ON mail_messages
WHEN (SELECT enabled FROM embedding_runtime_state WHERE id = 1) = 1
  AND NEW.body_fetched = 1
  AND NEW.is_draft = 0
  AND (
      OLD.body_fetched IS NOT NEW.body_fetched
      OR OLD.text_body IS NOT NEW.text_body
      OR OLD.snippet IS NOT NEW.snippet
      OR OLD.subject IS NOT NEW.subject
  )
  AND (
      trim(NEW.subject, ' ' || char(9) || char(10) || char(13)) <> ''
      OR (NEW.text_body <> '' AND trim(NEW.text_body, ' ' || char(9) || char(10) || char(13)) <> '')
      OR trim(NEW.snippet, ' ' || char(9) || char(10) || char(13)) <> ''
      OR (
          OLD.body_fetched = 1
          AND (
              trim(OLD.subject, ' ' || char(9) || char(10) || char(13)) <> ''
              OR (OLD.text_body <> '' AND trim(OLD.text_body, ' ' || char(9) || char(10) || char(13)) <> '')
              OR trim(OLD.snippet, ' ' || char(9) || char(10) || char(13)) <> ''
          )
      )
  )
  AND EXISTS (
      SELECT 1 FROM mail_folders f
      WHERE f.id = NEW.folder_id
        AND f.workspace_id = NEW.workspace_id
        AND f.role <> 'drafts'
  )
BEGIN
    INSERT INTO embedding_dirty_items (workspace_id, item_kind, item_id, dirty_seq, updated_at)
    VALUES (
        NEW.workspace_id,
        'mail',
        NEW.id,
        1,
        CASE WHEN NEW.updated_at <> '' THEN NEW.updated_at ELSE strftime('%Y-%m-%dT%H:%M:%f000Z', 'now') END
    )
    ON CONFLICT (workspace_id, item_kind, item_id) DO UPDATE SET
        dirty_seq = embedding_dirty_items.dirty_seq + 1,
        updated_at = excluded.updated_at;
END;
-- +goose StatementEnd

-- When a message becomes a draft (is_draft flips to 1) or moves into a Drafts
-- folder, immediately purge its embedding references (cascading unreferenced
-- chunk and vec0 cleanup) and any pending dirty row, regardless of whether
-- embeddings are currently enabled. Normal non-draft folder moves (e.g. Inbox
-- to Archive) do not satisfy WHEN and incur zero writes.
-- +goose StatementBegin
CREATE TRIGGER cleanup_mail_embedding_on_draft_transition
AFTER UPDATE OF is_draft, folder_id ON mail_messages
WHEN (OLD.is_draft <> NEW.is_draft OR OLD.folder_id <> NEW.folder_id)
  AND (
      NEW.is_draft = 1
      OR EXISTS (
          SELECT 1 FROM mail_folders f
          WHERE f.id = NEW.folder_id
            AND f.workspace_id = NEW.workspace_id
            AND f.role = 'drafts'
      )
  )
BEGIN
    DELETE FROM embedding_item_refs
    WHERE workspace_id = NEW.workspace_id
      AND item_kind = 'mail'
      AND item_id = NEW.id;
    DELETE FROM embedding_dirty_items
    WHERE workspace_id = NEW.workspace_id
      AND item_kind = 'mail'
      AND item_id = NEW.id;
END;
-- +goose StatementEnd

-- When a message leaves draft state (is_draft flips 1 -> 0 or moves out of a
-- Drafts folder into a non-drafts folder), enqueue it for embedding when
-- embeddings are enabled and it has indexable text.
-- +goose StatementBegin
CREATE TRIGGER mark_mail_embedding_dirty_undraft
AFTER UPDATE OF is_draft, folder_id ON mail_messages
WHEN (SELECT enabled FROM embedding_runtime_state WHERE id = 1) = 1
  AND (OLD.is_draft <> NEW.is_draft OR OLD.folder_id <> NEW.folder_id)
  AND NEW.body_fetched = 1
  AND NEW.is_draft = 0
  AND (
      OLD.is_draft = 1
      OR EXISTS (
          SELECT 1 FROM mail_folders f
          WHERE f.id = OLD.folder_id
            AND f.workspace_id = OLD.workspace_id
            AND f.role = 'drafts'
      )
  )
  AND EXISTS (
      SELECT 1 FROM mail_folders f
      WHERE f.id = NEW.folder_id
        AND f.workspace_id = NEW.workspace_id
        AND f.role <> 'drafts'
  )
  AND (
      trim(NEW.subject, ' ' || char(9) || char(10) || char(13)) <> ''
      OR (NEW.text_body <> '' AND trim(NEW.text_body, ' ' || char(9) || char(10) || char(13)) <> '')
      OR trim(NEW.snippet, ' ' || char(9) || char(10) || char(13)) <> ''
  )
BEGIN
    INSERT INTO embedding_dirty_items (workspace_id, item_kind, item_id, dirty_seq, updated_at)
    VALUES (
        NEW.workspace_id,
        'mail',
        NEW.id,
        1,
        CASE WHEN NEW.updated_at <> '' THEN NEW.updated_at ELSE strftime('%Y-%m-%dT%H:%M:%f000Z', 'now') END
    )
    ON CONFLICT (workspace_id, item_kind, item_id) DO UPDATE SET
        dirty_seq = embedding_dirty_items.dirty_seq + 1,
        updated_at = excluded.updated_at;
END;
-- +goose StatementEnd

-- When a folder's role changes to 'drafts', immediately purge embedding
-- references and pending dirty rows for all messages in that folder, regardless
-- of whether embeddings are currently enabled.
-- +goose StatementBegin
CREATE TRIGGER cleanup_mail_embedding_on_folder_role_drafts
AFTER UPDATE OF role ON mail_folders
WHEN OLD.role <> 'drafts' AND NEW.role = 'drafts'
BEGIN
    DELETE FROM embedding_item_refs
    WHERE workspace_id = NEW.workspace_id
      AND item_kind = 'mail'
      AND item_id IN (
          SELECT id FROM mail_messages
          WHERE workspace_id = NEW.workspace_id
            AND folder_id = NEW.id
      );
    DELETE FROM embedding_dirty_items
    WHERE workspace_id = NEW.workspace_id
      AND item_kind = 'mail'
      AND item_id IN (
          SELECT id FROM mail_messages
          WHERE workspace_id = NEW.workspace_id
            AND folder_id = NEW.id
      );
END;
-- +goose StatementEnd

-- When a folder's role changes away from 'drafts' while embeddings are enabled,
-- enqueue eligible non-draft messages in that folder for embedding.
-- +goose StatementBegin
CREATE TRIGGER mark_mail_embedding_dirty_on_folder_role_undraft
AFTER UPDATE OF role ON mail_folders
WHEN (SELECT enabled FROM embedding_runtime_state WHERE id = 1) = 1
  AND OLD.role = 'drafts'
  AND NEW.role <> 'drafts'
BEGIN
    INSERT INTO embedding_dirty_items (workspace_id, item_kind, item_id, dirty_seq, updated_at)
    SELECT
        m.workspace_id,
        'mail',
        m.id,
        1,
        CASE WHEN NEW.updated_at <> '' THEN NEW.updated_at ELSE strftime('%Y-%m-%dT%H:%M:%f000Z', 'now') END
    FROM mail_messages m
    WHERE m.workspace_id = NEW.workspace_id
      AND m.folder_id = NEW.id
      AND m.body_fetched = 1
      AND m.is_draft = 0
      AND (
          trim(m.subject, ' ' || char(9) || char(10) || char(13)) <> ''
          OR (m.text_body <> '' AND trim(m.text_body, ' ' || char(9) || char(10) || char(13)) <> '')
          OR trim(m.snippet, ' ' || char(9) || char(10) || char(13)) <> ''
      )
    ON CONFLICT (workspace_id, item_kind, item_id) DO UPDATE SET
        dirty_seq = embedding_dirty_items.dirty_seq + 1,
        updated_at = excluded.updated_at;
END;
-- +goose StatementEnd

-- Remove any pending dirty queue row when a message is deleted (directly or via
-- folder, Mail Account, or Workspace cascade) so deleted items are never queued
-- for embedding.
-- +goose StatementBegin
CREATE TRIGGER cleanup_mail_embedding_dirty_on_delete
AFTER DELETE ON mail_messages
BEGIN
    DELETE FROM embedding_dirty_items
    WHERE workspace_id = OLD.workspace_id
      AND item_kind = 'mail'
      AND item_id = OLD.id;
END;
-- +goose StatementEnd

-- +goose Down
DROP TRIGGER IF EXISTS cleanup_mail_embedding_dirty_on_delete;
DROP TRIGGER IF EXISTS mark_mail_embedding_dirty_on_folder_role_undraft;
DROP TRIGGER IF EXISTS cleanup_mail_embedding_on_folder_role_drafts;
DROP TRIGGER IF EXISTS mark_mail_embedding_dirty_undraft;
DROP TRIGGER IF EXISTS cleanup_mail_embedding_on_draft_transition;
DROP TRIGGER IF EXISTS mark_mail_embedding_dirty_update;
DROP TRIGGER IF EXISTS mark_mail_embedding_dirty_insert;

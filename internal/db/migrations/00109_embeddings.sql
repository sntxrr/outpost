-- +goose Up
-- Embeddings index generations, content-addressed chunk metadata, cascading
-- item references (Notes, Drive, Mail), durable dirty-item queue, and runtime
-- enablement state. Derived vec0 virtual tables and per-index chunk cleanup
-- triggers are created on the writer pool per index generation.

CREATE TABLE embedding_indexes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    model TEXT NOT NULL,
    dimensions INTEGER NOT NULL CHECK (dimensions > 0),
    quantization TEXT NOT NULL DEFAULT 'float32' CHECK (quantization IN ('float32')),
    vec_table_name TEXT NOT NULL UNIQUE,
    similarity_floor REAL NOT NULL DEFAULT 0.30 CHECK (similarity_floor >= -1.0 AND similarity_floor <= 1.0),
    status TEXT NOT NULL CHECK (status IN ('building', 'active', 'retiring')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    activated_at TEXT NOT NULL DEFAULT ''
);

CREATE UNIQUE INDEX idx_embedding_indexes_single_active
    ON embedding_indexes (status)
    WHERE status = 'active';

CREATE UNIQUE INDEX idx_embedding_indexes_building_spec
    ON embedding_indexes (model, dimensions, quantization)
    WHERE status = 'building';

CREATE TABLE embedding_chunks (
    chunk_rowid INTEGER PRIMARY KEY AUTOINCREMENT,
    index_id INTEGER NOT NULL REFERENCES embedding_indexes(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    content_hash TEXT NOT NULL,
    chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
    chunk_hash TEXT NOT NULL DEFAULT '',
    excerpt_text TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    UNIQUE (index_id, workspace_id, content_hash, chunk_index)
);

CREATE INDEX idx_embedding_chunks_ws
    ON embedding_chunks (workspace_id);

CREATE INDEX idx_embedding_chunks_chunk_hash
    ON embedding_chunks (index_id, workspace_id, chunk_hash)
    WHERE chunk_hash <> '';

CREATE TABLE embedding_item_refs (
    index_id INTEGER NOT NULL REFERENCES embedding_indexes(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    item_kind TEXT NOT NULL CHECK (item_kind IN ('note', 'drive', 'mail')),
    item_id TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    note_item_id TEXT,
    drive_item_id TEXT,
    mail_message_id TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (index_id, workspace_id, item_kind, item_id),
    CHECK (
        (item_kind = 'note' AND note_item_id = item_id AND drive_item_id IS NULL AND mail_message_id IS NULL) OR
        (item_kind = 'drive' AND drive_item_id = item_id AND note_item_id IS NULL AND mail_message_id IS NULL) OR
        (item_kind = 'mail' AND mail_message_id = item_id AND note_item_id IS NULL AND drive_item_id IS NULL)
    ),
    FOREIGN KEY (workspace_id, note_item_id) REFERENCES note_metadata(workspace_id, item_id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, drive_item_id) REFERENCES drive_items(workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, mail_message_id) REFERENCES mail_messages(workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_embedding_item_refs_content
    ON embedding_item_refs (index_id, workspace_id, content_hash, item_kind, item_id);

CREATE INDEX idx_embedding_item_refs_ws
    ON embedding_item_refs (workspace_id);

CREATE INDEX idx_embedding_item_refs_note
    ON embedding_item_refs (workspace_id, note_item_id);

CREATE INDEX idx_embedding_item_refs_drive
    ON embedding_item_refs (workspace_id, drive_item_id);

CREATE INDEX idx_embedding_item_refs_mail
    ON embedding_item_refs (workspace_id, mail_message_id);

-- Delete content-addressed chunks as soon as the last item reference pointing
-- to (index_id, workspace_id, content_hash) is deleted (including via ON DELETE
-- CASCADE from note_metadata, drive_items, mail_messages, mail_folders,
-- mail_accounts, or workspaces). Per-index AFTER DELETE triggers on
-- embedding_chunks then delete the corresponding vec0 rows.
-- +goose StatementBegin
CREATE TRIGGER cleanup_unreferenced_embedding_chunks_on_delete
AFTER DELETE ON embedding_item_refs
BEGIN
    DELETE FROM embedding_chunks
    WHERE index_id = OLD.index_id
      AND workspace_id = OLD.workspace_id
      AND content_hash = OLD.content_hash
      AND NOT EXISTS (
          SELECT 1 FROM embedding_item_refs
          WHERE index_id = OLD.index_id
            AND workspace_id = OLD.workspace_id
            AND content_hash = OLD.content_hash
      );
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER cleanup_unreferenced_embedding_chunks_on_update
AFTER UPDATE OF content_hash ON embedding_item_refs
WHEN OLD.content_hash <> NEW.content_hash
BEGIN
    DELETE FROM embedding_chunks
    WHERE index_id = OLD.index_id
      AND workspace_id = OLD.workspace_id
      AND content_hash = OLD.content_hash
      AND NOT EXISTS (
          SELECT 1 FROM embedding_item_refs
          WHERE index_id = OLD.index_id
            AND workspace_id = OLD.workspace_id
            AND content_hash = OLD.content_hash
      );
END;
-- +goose StatementEnd

CREATE TABLE embedding_dirty_items (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    item_kind TEXT NOT NULL CHECK (item_kind IN ('note', 'drive', 'mail')),
    item_id TEXT NOT NULL,
    dirty_seq INTEGER NOT NULL DEFAULT 1 CHECK (dirty_seq >= 1),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, item_kind, item_id)
);

CREATE INDEX idx_embedding_dirty_items_order
    ON embedding_dirty_items (updated_at ASC, workspace_id ASC, item_kind ASC, item_id ASC);

CREATE TABLE embedding_runtime_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
    active_model TEXT NOT NULL DEFAULT '',
    active_dimensions INTEGER NOT NULL DEFAULT 0 CHECK (active_dimensions >= 0),
    updated_at TEXT NOT NULL DEFAULT ''
);

-- +goose Down
-- Note: dropping embedding_chunks automatically removes any per-index AFTER
-- DELETE triggers. Static SQLite DDL cannot enumerate runtime-created
-- embedding_vec_<id> virtual tables, so drop them via Store.DropIndex /
-- Store.SweepOrphans before rolling back if any index generations were created.
DROP TABLE IF EXISTS embedding_runtime_state;
DROP TABLE IF EXISTS embedding_dirty_items;
DROP TRIGGER IF EXISTS cleanup_unreferenced_embedding_chunks_on_update;
DROP TRIGGER IF EXISTS cleanup_unreferenced_embedding_chunks_on_delete;
DROP TABLE IF EXISTS embedding_item_refs;
DROP TABLE IF EXISTS embedding_chunks;
DROP TABLE IF EXISTS embedding_indexes;

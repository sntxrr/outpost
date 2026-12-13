-- +goose Up
CREATE TABLE drive_item_tags (
    workspace_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    tag TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('explicit', 'content')),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, item_id, tag, source),
    FOREIGN KEY (workspace_id, item_id) REFERENCES drive_items(workspace_id, id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE INDEX drive_item_tags_by_tag
    ON drive_item_tags(workspace_id, tag, item_id);

CREATE TABLE drive_item_tag_paths (
    workspace_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    path TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, item_id, path),
    FOREIGN KEY (workspace_id, item_id) REFERENCES drive_items(workspace_id, id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE INDEX drive_item_tag_paths_by_tag
    ON drive_item_tag_paths(workspace_id, path, item_id);

-- +goose Down
DROP INDEX IF EXISTS drive_item_tag_paths_by_tag;
DROP TABLE IF EXISTS drive_item_tag_paths;
DROP INDEX IF EXISTS drive_item_tags_by_tag;
DROP TABLE IF EXISTS drive_item_tags;

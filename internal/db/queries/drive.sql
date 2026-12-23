-- name: StorageSlugExists :one
SELECT EXISTS(SELECT 1 FROM users WHERE storage_slug = ?);

-- name: ListDriveWorkspaces :many
SELECT workspaces.id AS workspace_id, users.storage_slug
FROM workspaces JOIN users ON users.id = workspaces.user_id
WHERE workspaces.id > sqlc.arg(after_id)
ORDER BY workspaces.id LIMIT 100;

-- name: GetDriveStorageSlug :one
SELECT users.storage_slug FROM workspaces JOIN users ON users.id = workspaces.user_id
WHERE workspaces.id = ?;

-- name: IsDriveProvisioned :one
SELECT EXISTS(SELECT 1 FROM drive_workspaces WHERE workspace_id = ?);

-- name: GetDriveItemByPath :one
SELECT * FROM drive_items WHERE workspace_id = ? AND rel_path = ?;

-- name: GetVisibleDriveItem :one
SELECT * FROM drive_items WHERE workspace_id = ? AND id = ? AND classification = 'visible' AND missing_since = 0;

-- name: GetActiveDriveItem :one
SELECT * FROM drive_items
WHERE workspace_id = ? AND id = ?
AND classification IN ('visible', 'hidden')
AND missing_since = 0
AND rel_path <> '.trash'
AND (rel_path < '.trash/' OR rel_path >= '.trash0');

-- name: ListDriveChildren :many
SELECT * FROM drive_items
WHERE workspace_id = ? AND parent_id = ? AND classification = 'visible' AND missing_since = 0
AND (sqlc.arg(folders_only) = 0 OR sort_key < '1')
AND (sort_key, id) > (sqlc.arg(after_sort_key), sqlc.arg(after_item_id))
ORDER BY sort_key, id LIMIT sqlc.arg(page_size);

-- name: UpsertDriveItem :exec
INSERT INTO drive_items (id, workspace_id, rel_path, parent_id, name, kind,
    size_bytes, modified_ns, classification, scan_generation, self_write)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (workspace_id, rel_path) DO UPDATE SET
    parent_id = excluded.parent_id, kind = excluded.kind, size_bytes = excluded.size_bytes,
    modified_ns = excluded.modified_ns, classification = excluded.classification,
    scan_generation = excluded.scan_generation, self_write = excluded.self_write;

-- name: InsertDiscoveredDriveItem :exec
INSERT INTO drive_items (id, workspace_id, rel_path, parent_id, name, kind,
    size_bytes, modified_ns, classification, local_identity, local_version, content_hash,
    content_sha256, last_modified_device_name, last_modified_source)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);

-- name: DeleteDriveItem :exec
DELETE FROM drive_items WHERE workspace_id = ? AND id = ?;

-- name: ListDriveIndex :many
SELECT * FROM drive_items WHERE workspace_id = ? AND (rel_path < '.trash/' OR rel_path >= '.trash0');

-- name: SetDriveObservation :exec
UPDATE drive_items
SET local_identity = ?,
    local_version = ?,
    content_hash = ?,
    content_sha256 = ?,
    last_modified_device_name = ?,
    last_modified_source = ?,
    missing_since = 0
WHERE workspace_id = ? AND id = ?;

-- name: MarkDriveItemMissing :exec
UPDATE drive_items SET missing_since = ? WHERE workspace_id = ? AND id = ?;

-- name: FreeMissingDriveItemPath :execrows
UPDATE drive_items SET rel_path = ? WHERE workspace_id = ? AND id = ? AND missing_since <> 0;

-- name: ListDriveSubtree :many
SELECT * FROM drive_items
WHERE workspace_id = sqlc.arg(workspace)
AND missing_since = 0
AND (rel_path = sqlc.arg(root_path) OR (rel_path >= sqlc.arg(child_start) AND rel_path < sqlc.arg(child_end)))
ORDER BY rel_path;

-- name: ListDriveVacantSubtree :many
SELECT * FROM drive_items WHERE workspace_id = sqlc.arg(workspace)
AND (rel_path = sqlc.arg(root_path) OR (rel_path >= sqlc.arg(child_start) AND rel_path < sqlc.arg(child_end)))
ORDER BY rel_path;

-- name: RelocateDriveItem :execrows
UPDATE drive_items
SET rel_path = ?, parent_id = ?, name = ?, size_bytes = ?, modified_ns = ?, classification = ?, self_write = ?
WHERE workspace_id = ? AND id = ?;

-- name: ListSharedDriveChildren :many
SELECT * FROM drive_items
WHERE workspace_id = ? AND parent_id = ? AND classification = 'visible' AND missing_since = 0
AND (sort_key, name) > (sqlc.arg(after_sort_key), sqlc.arg(after_name))
AND (CAST(sqlc.arg(name_filter) AS TEXT) = '' OR instr(outpost_filename_key(name), outpost_filename_key(sqlc.arg(name_filter))) > 0)
ORDER BY sort_key, name LIMIT sqlc.arg(page_size);

-- name: ListSharedReferenceCandidates :many
SELECT sqlc.embed(drive_items), parent_id = CAST(sqlc.arg(source_parent) AS TEXT) AS same_parent
FROM drive_items
WHERE workspace_id = sqlc.arg(workspace)
AND rel_path >= sqlc.arg(child_start) AND rel_path < sqlc.arg(child_end)
AND classification = 'visible' AND missing_since = 0 AND kind = 'file'
AND outpost_filename_key(name) IN (
    outpost_filename_key(CAST(sqlc.arg(target_name) AS TEXT)),
    outpost_filename_key(CAST(sqlc.arg(markdown_name) AS TEXT)),
    outpost_filename_key(CAST(sqlc.arg(alternate_markdown_name) AS TEXT)))
ORDER BY same_parent DESC, rel_path
LIMIT sqlc.arg(page_size);

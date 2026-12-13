-- name: ListDriveItemTagsByItem :many
SELECT tag, source, updated_at
FROM drive_item_tags
WHERE workspace_id = ? AND item_id = ?
ORDER BY tag ASC, source ASC;

-- name: ListDriveExplicitTagsByItem :many
SELECT tag
FROM drive_item_tags
WHERE workspace_id = ? AND item_id = ? AND source = 'explicit'
ORDER BY tag ASC;

-- name: ListDriveItemTagsByItemIDs :many
SELECT t.item_id, t.tag, t.source
FROM drive_item_tags AS t
JOIN drive_items AS i
  ON i.workspace_id = t.workspace_id AND i.id = t.item_id
WHERE t.workspace_id = sqlc.arg(workspace_id)
  AND t.item_id IN (SELECT value FROM json_each(sqlc.arg(ids_json)))
  AND NOT (
      i.kind = 'file'
      AND i.classification = 'visible'
      AND length(i.name) > 3
      AND lower(i.name) LIKE '%.md'
      AND EXISTS (
          SELECT 1 FROM active_note_folders AS nf
          WHERE nf.workspace_id = i.workspace_id
            AND i.rel_path >= nf.rel_path || '/'
            AND i.rel_path < nf.rel_path || '0'
      )
  )
ORDER BY t.item_id ASC, t.tag ASC, t.source ASC;

-- name: ListDriveExplicitTagsBySubtree :many
SELECT i.rel_path, t.tag
FROM drive_items AS i
JOIN drive_item_tags AS t
  ON t.workspace_id = i.workspace_id AND t.item_id = i.id
WHERE i.workspace_id = sqlc.arg(workspace)
  AND i.missing_since = 0
  AND t.source = 'explicit'
  AND (i.rel_path = sqlc.arg(root_path)
       OR (i.rel_path >= sqlc.arg(child_start) AND i.rel_path < sqlc.arg(child_end)))
ORDER BY i.rel_path ASC, t.tag ASC;

-- name: UpsertDriveItemTag :exec
INSERT INTO drive_item_tags (workspace_id, item_id, tag, source, updated_at)
VALUES (?, ?, ?, ?, ?)
ON CONFLICT(workspace_id, item_id, tag, source) DO UPDATE SET
    updated_at = excluded.updated_at;

-- name: DeleteDriveItemTag :exec
DELETE FROM drive_item_tags
WHERE workspace_id = ? AND item_id = ? AND tag = ? AND source = ?;

-- name: ListDriveItemTagPathsByItem :many
SELECT path, updated_at
FROM drive_item_tag_paths
WHERE workspace_id = ? AND item_id = ?
ORDER BY path ASC;

-- name: UpsertDriveItemTagPath :exec
INSERT INTO drive_item_tag_paths (workspace_id, item_id, path, updated_at)
VALUES (?, ?, ?, ?)
ON CONFLICT(workspace_id, item_id, path) DO UPDATE SET
    updated_at = excluded.updated_at;

-- name: DeleteDriveItemTagPath :exec
DELETE FROM drive_item_tag_paths
WHERE workspace_id = ? AND item_id = ? AND path = ?;

-- name: IsDriveItemInActiveNoteFolder :one
SELECT EXISTS (
    SELECT 1 FROM active_note_folders AS nf
    WHERE nf.workspace_id = sqlc.arg(workspace_id)
      AND CAST(sqlc.arg(rel_path) AS TEXT) >= nf.rel_path || '/'
      AND CAST(sqlc.arg(rel_path) AS TEXT) < nf.rel_path || '0'
);

-- name: ListActiveDriveTagCounts :many
SELECT tp.path,
       CAST(COUNT(*) AS INTEGER) AS drive_count,
       CAST(MAX(tp.updated_at) AS TEXT) AS last_used_at
FROM drive_item_tag_paths AS tp
JOIN drive_items AS i
  ON i.workspace_id = tp.workspace_id AND i.id = tp.item_id
WHERE tp.workspace_id = ?
  AND i.classification = 'visible'
  AND i.missing_since = 0
  AND (i.rel_path < '.trash/' OR i.rel_path >= '.trash0')
  AND NOT (
      i.kind = 'file'
      AND length(i.name) > 3
      AND lower(i.name) LIKE '%.md'
      AND EXISTS (
          SELECT 1 FROM active_note_folders AS nf
          WHERE nf.workspace_id = i.workspace_id
            AND i.rel_path >= nf.rel_path || '/'
            AND i.rel_path < nf.rel_path || '0'
      )
  )
GROUP BY tp.path
ORDER BY tp.path ASC;

-- name: ListDriveTagsByName :many
SELECT tp.path,
       CAST(COUNT(*) AS INTEGER) AS item_count
FROM drive_item_tag_paths AS tp
JOIN drive_items AS i
  ON i.workspace_id = tp.workspace_id AND i.id = tp.item_id
WHERE tp.workspace_id = sqlc.arg(workspace_id)
  AND tp.path > sqlc.arg(after_path)
  AND i.classification = 'visible'
  AND i.missing_since = 0
  AND (i.rel_path < '.trash/' OR i.rel_path >= '.trash0')
  AND NOT (
      i.kind = 'file'
      AND length(i.name) > 3
      AND lower(i.name) LIKE '%.md'
      AND EXISTS (
          SELECT 1 FROM active_note_folders AS nf
          WHERE nf.workspace_id = i.workspace_id
            AND i.rel_path >= nf.rel_path || '/'
            AND i.rel_path < nf.rel_path || '0'
      )
  )
GROUP BY tp.path
ORDER BY tp.path ASC
LIMIT sqlc.arg(page_size);

-- name: ListDriveTagsByCount :many
WITH tag_counts AS (
    SELECT tp.path AS path,
           CAST(COUNT(*) AS INTEGER) AS item_count
    FROM drive_item_tag_paths AS tp
    JOIN drive_items AS i
      ON i.workspace_id = tp.workspace_id AND i.id = tp.item_id
    WHERE tp.workspace_id = sqlc.arg(workspace_id)
      AND i.classification = 'visible'
      AND i.missing_since = 0
      AND (i.rel_path < '.trash/' OR i.rel_path >= '.trash0')
      AND NOT (
          i.kind = 'file'
          AND length(i.name) > 3
          AND lower(i.name) LIKE '%.md'
          AND EXISTS (
              SELECT 1 FROM active_note_folders AS nf
              WHERE nf.workspace_id = i.workspace_id
                AND i.rel_path >= nf.rel_path || '/'
                AND i.rel_path < nf.rel_path || '0'
          )
      )
    GROUP BY tp.path
)
SELECT path, item_count
FROM tag_counts
WHERE CAST(sqlc.arg(has_cursor) AS INTEGER) = 0
   OR item_count < CAST(sqlc.arg(after_count) AS INTEGER)
   OR (item_count = CAST(sqlc.arg(after_count) AS INTEGER) AND path > CAST(sqlc.arg(after_path) AS TEXT))
ORDER BY item_count DESC, path ASC
LIMIT sqlc.arg(page_size);

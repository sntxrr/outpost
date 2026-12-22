-- name: ListRegisteredNoteFolders :many
SELECT d.*
FROM active_note_folders AS nf
JOIN drive_items AS d ON d.workspace_id = nf.workspace_id AND d.id = nf.item_id
WHERE nf.workspace_id = ?
ORDER BY nf.position, d.rel_path, d.id;

-- name: ListFormerNoteFolders :many
SELECT rel_path FROM visible_note_folders WHERE workspace_id = ?
  AND rel_path <> 'Notes' AND rel_path NOT GLOB 'Notes/*'
ORDER BY rel_path;

-- name: InsertNotePin :execrows
INSERT INTO note_pins(workspace_id, item_id) VALUES (?, ?) ON CONFLICT DO NOTHING;

-- name: DeleteNotePin :execrows
DELETE FROM note_pins WHERE workspace_id = ? AND item_id = ?;

-- name: ListNotesInRegisteredFolders :many
WITH ranked_notes AS (
    SELECT i.id,
           CAST(CASE WHEN p.item_id IS NOT NULL THEN 1 ELSE 0 END AS INTEGER) AS pinned,
           CAST(CASE WHEN CAST(sqlc.arg(pin_first) AS INTEGER) = 0 THEN 0
                     WHEN p.item_id IS NOT NULL THEN 1
                     ELSE 0
                END AS INTEGER) AS sort_pinned,
           -- UUIDv7 item IDs sort by first indexing time and retain their order through edits and moves.
           CAST(CASE WHEN CAST(sqlc.arg(sort_by) AS TEXT) = 'created' THEN i.id ELSE '' END AS TEXT) AS sort_created,
           CAST(CASE WHEN CAST(sqlc.arg(sort_by) AS TEXT) = 'modified' THEN i.modified_ns ELSE 0 END AS INTEGER) AS sort_modified,
           lower(substr(i.name, 1, length(i.name) - 3)) AS sort_name
    FROM drive_items AS i
    LEFT JOIN note_pins AS p ON p.workspace_id = i.workspace_id AND p.item_id = i.id
    WHERE i.workspace_id = sqlc.arg(workspace_id)
      AND i.kind = 'file' AND i.classification = 'visible' AND i.missing_since = 0
      AND (i.rel_path < '.trash/' OR i.rel_path >= '.trash0')
      AND length(i.name) > 3 AND lower(i.name) LIKE '%.md'
      AND EXISTS (
          SELECT 1 FROM active_note_folders AS folder
          WHERE folder.workspace_id = i.workspace_id
            AND i.rel_path >= folder.rel_path || '/' AND i.rel_path < folder.rel_path || '0'
      )
      AND (CAST(sqlc.arg(pinned_only) AS INTEGER) = 0 OR p.item_id IS NOT NULL)
      AND (CAST(sqlc.arg(has_tag_filter) AS INTEGER) = 0 OR EXISTS (
          SELECT 1 FROM note_tag_paths AS tag
          JOIN indexed_note_metadata AS meta ON meta.workspace_id = tag.workspace_id AND meta.item_id = tag.item_id
          WHERE tag.workspace_id = i.workspace_id AND tag.item_id = i.id
            AND tag.path IN (SELECT value FROM json_each(CAST(sqlc.arg(tag_paths_json) AS TEXT)))
      ))
      AND (
          CASE
              WHEN CAST(sqlc.arg(direct) AS INTEGER) = 1 THEN i.parent_id = sqlc.arg(parent_id)
              WHEN CAST(sqlc.arg(filter_prefix_start) AS TEXT) = '' THEN 1
              ELSE i.rel_path >= CAST(sqlc.arg(filter_prefix_start) AS TEXT)
                   AND i.rel_path < CAST(sqlc.arg(filter_prefix_end) AS TEXT)
          END
      )

)
SELECT sqlc.embed(drive_items), r.pinned, r.sort_pinned, r.sort_modified, r.sort_name
FROM ranked_notes AS r
JOIN drive_items ON drive_items.id = r.id AND drive_items.workspace_id = sqlc.arg(workspace_id)
WHERE CAST(sqlc.arg(has_cursor) AS INTEGER) = 0
   OR (r.sort_pinned, r.sort_created, r.sort_modified) < (
       CAST(sqlc.arg(after_pinned) AS INTEGER), CAST(sqlc.arg(after_created) AS TEXT), CAST(sqlc.arg(after_modified) AS INTEGER)
   )
   OR (
       (r.sort_pinned, r.sort_created, r.sort_modified) = (
           CAST(sqlc.arg(after_pinned) AS INTEGER), CAST(sqlc.arg(after_created) AS TEXT), CAST(sqlc.arg(after_modified) AS INTEGER)
       )
       AND (r.sort_name, r.id) > (CAST(sqlc.arg(after_name) AS TEXT), CAST(sqlc.arg(after_id) AS TEXT))
   )
ORDER BY r.sort_pinned DESC, r.sort_created DESC, r.sort_modified DESC, r.sort_name ASC, r.id ASC
LIMIT sqlc.arg(page_size);

-- name: ListUnindexedNoteMetadata :many
SELECT sqlc.embed(drive_items), CAST(e.content_version AS TEXT) AS content_version
FROM drive_items
JOIN eligible_notes AS e ON e.workspace_id = drive_items.workspace_id AND e.item_id = drive_items.id
LEFT JOIN note_metadata AS m ON m.workspace_id = e.workspace_id AND m.item_id = e.item_id
WHERE drive_items.workspace_id = sqlc.arg(workspace_id) AND drive_items.id > CAST(sqlc.arg(after_id) AS TEXT)
  AND (CAST(sqlc.arg(s3_binding_path) AS TEXT) = '' OR EXISTS (
      SELECT 1 FROM drive_workspaces WHERE workspace_id = sqlc.arg(workspace_id)
        AND local_root_path = sqlc.arg(s3_binding_path) AND local_root_inode = 's3'
  ))
  AND (m.item_id IS NULL OR m.content_version <> e.content_version)
ORDER BY drive_items.id
LIMIT sqlc.arg(page_size);

-- name: ListUnindexedNoteProjections :many
SELECT sqlc.embed(drive_items), CAST(e.content_version AS TEXT) AS content_version
FROM drive_items
JOIN eligible_notes AS e ON e.workspace_id = drive_items.workspace_id AND e.item_id = drive_items.id
LEFT JOIN note_metadata AS m ON m.workspace_id = e.workspace_id AND m.item_id = e.item_id
LEFT JOIN notes_fts_entries AS f ON f.workspace_id = e.workspace_id AND f.item_id = e.item_id
LEFT JOIN note_link_sources AS links ON links.workspace_id = e.workspace_id AND links.item_id = e.item_id
WHERE drive_items.workspace_id = sqlc.arg(workspace_id) AND drive_items.id > CAST(sqlc.arg(after_id) AS TEXT)
  AND (CAST(sqlc.arg(s3_binding_path) AS TEXT) = '' OR EXISTS (
      SELECT 1 FROM drive_workspaces WHERE workspace_id = sqlc.arg(workspace_id)
        AND local_root_path = sqlc.arg(s3_binding_path) AND local_root_inode = 's3'
  ))
  AND (m.item_id IS NULL OR m.content_version <> e.content_version OR f.fts_rowid IS NULL
       OR links.item_id IS NULL OR links.content_version <> e.content_version)
ORDER BY drive_items.id
LIMIT sqlc.arg(page_size);

-- name: ListUnindexedNoteProjectionsWithPreview :many
SELECT sqlc.embed(drive_items), CAST(e.content_version AS TEXT) AS content_version
FROM drive_items
JOIN eligible_notes AS e ON e.workspace_id = drive_items.workspace_id AND e.item_id = drive_items.id
LEFT JOIN note_metadata AS m ON m.workspace_id = e.workspace_id AND m.item_id = e.item_id
LEFT JOIN notes_fts_entries AS f ON f.workspace_id = e.workspace_id AND f.item_id = e.item_id
LEFT JOIN note_link_sources AS links ON links.workspace_id = e.workspace_id AND links.item_id = e.item_id
WHERE drive_items.workspace_id = sqlc.arg(workspace_id) AND drive_items.id > CAST(sqlc.arg(after_id) AS TEXT)
  AND (CAST(sqlc.arg(s3_binding_path) AS TEXT) = '' OR EXISTS (
      SELECT 1 FROM drive_workspaces WHERE workspace_id = sqlc.arg(workspace_id)
        AND local_root_path = sqlc.arg(s3_binding_path) AND local_root_inode = 's3'
  ))
  AND (m.item_id IS NULL OR m.content_version <> e.content_version OR m.preview_markdown IS NULL
       OR f.fts_rowid IS NULL
       OR links.item_id IS NULL OR links.content_version <> e.content_version)
ORDER BY drive_items.id
LIMIT sqlc.arg(page_size);

-- name: FindWikiAttachmentMatches :many
SELECT *
FROM drive_items
WHERE workspace_id = sqlc.arg(workspace_id) AND kind = 'file'
  AND classification = 'visible' AND missing_since = 0
  AND name = sqlc.arg(name) COLLATE NOCASE
  AND (rel_path = sqlc.arg(target) COLLATE NOCASE OR
       substr(rel_path, -length(CAST(sqlc.arg(target) AS TEXT)) - 1) = '/' || sqlc.arg(target) COLLATE NOCASE)
  AND (CAST(sqlc.arg(folder_start) AS TEXT) = '' OR (rel_path >= sqlc.arg(folder_start) AND rel_path < sqlc.arg(folder_end)))
LIMIT 2;

-- name: ListUnindexedNoteSearch :many
SELECT sqlc.embed(drive_items), CAST(e.content_version AS TEXT) AS content_version
FROM drive_items
JOIN eligible_notes AS e ON e.workspace_id = drive_items.workspace_id AND e.item_id = drive_items.id
LEFT JOIN note_metadata AS m ON m.workspace_id = e.workspace_id AND m.item_id = e.item_id
LEFT JOIN notes_fts_entries AS f ON f.workspace_id = e.workspace_id AND f.item_id = e.item_id
WHERE drive_items.workspace_id = sqlc.arg(workspace_id) AND drive_items.id > CAST(sqlc.arg(after_id) AS TEXT)
  AND (CAST(sqlc.arg(s3_binding_path) AS TEXT) = '' OR EXISTS (
      SELECT 1 FROM drive_workspaces WHERE workspace_id = sqlc.arg(workspace_id)
        AND local_root_path = sqlc.arg(s3_binding_path) AND local_root_inode = 's3'
  ))
  AND (m.item_id IS NULL OR m.content_version <> e.content_version OR f.fts_rowid IS NULL)
ORDER BY drive_items.id
LIMIT sqlc.arg(page_size);

-- name: DeleteNoteLinks :exec
DELETE FROM note_links WHERE workspace_id = ? AND item_id = ?;

-- name: DeleteNoteTagPaths :exec
DELETE FROM note_tag_paths WHERE workspace_id = ? AND item_id = ?;

-- name: CountNotesByParent :many
SELECT CAST(i.parent_id AS TEXT) AS parent_id, COUNT(*) AS note_count
FROM drive_items AS i
WHERE i.workspace_id = ?
  AND i.kind = 'file' AND i.classification = 'visible' AND i.missing_since = 0
  AND (i.rel_path < '.trash/' OR i.rel_path >= '.trash0')
  AND length(i.name) > 3 AND lower(i.name) LIKE '%.md'
  AND EXISTS (
      SELECT 1 FROM active_note_folders AS folder
      WHERE folder.workspace_id = i.workspace_id
        AND i.rel_path >= folder.rel_path || '/' AND i.rel_path < folder.rel_path || '0'
  )
GROUP BY i.parent_id;

-- name: CountPinnedNotes :one
SELECT COUNT(*) AS pinned_count
FROM note_pins AS p
JOIN drive_items AS i ON i.workspace_id = p.workspace_id AND i.id = p.item_id
WHERE p.workspace_id = ?
  AND i.kind = 'file' AND i.classification = 'visible' AND i.missing_since = 0
  AND (i.rel_path < '.trash/' OR i.rel_path >= '.trash0')
  AND length(i.name) > 3 AND lower(i.name) LIKE '%.md'
  AND EXISTS (
      SELECT 1 FROM active_note_folders AS folder
      WHERE folder.workspace_id = i.workspace_id
        AND i.rel_path >= folder.rel_path || '/' AND i.rel_path < folder.rel_path || '0'
  );

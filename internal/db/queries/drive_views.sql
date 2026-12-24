-- name: ListVisibleDriveViewChildren :many
SELECT sqlc.embed(drive_items),
    EXISTS (SELECT 1 FROM drive_stars WHERE workspace_id = drive_items.workspace_id AND item_id = drive_items.id) AS starred,
    CAST(CASE drive_items.kind WHEN 'folder' THEN (
        SELECT COUNT(*) FROM drive_items AS child
        WHERE child.workspace_id = drive_items.workspace_id AND child.parent_id = drive_items.id
        AND child.classification = 'visible' AND child.missing_since = 0
    ) ELSE 0 END AS INTEGER) AS child_count,
    EXISTS (
        SELECT 1 FROM drive_items AS child
        WHERE drive_items.kind = 'folder'
        AND child.workspace_id = drive_items.workspace_id AND child.parent_id = drive_items.id
        AND child.sort_key < '1' AND child.classification = 'visible' AND child.missing_since = 0
    ) AS has_subfolders,
    -- A folder's time is the newest file time anywhere inside it (folders keep
    -- no time of their own, see indexItemTx). Descendants share
    -- the folder's path prefix, so the rel_path index finds them as one range
    -- ('0' is the character after '/').
    CAST(CASE drive_items.kind WHEN 'folder' THEN COALESCE((
        SELECT MAX(inner_item.modified_ns) FROM drive_items AS inner_item
        WHERE inner_item.workspace_id = drive_items.workspace_id
        AND inner_item.rel_path > drive_items.rel_path || '/' AND inner_item.rel_path < drive_items.rel_path || '0'
        AND inner_item.kind = 'file' AND inner_item.classification = 'visible' AND inner_item.missing_since = 0
    ), 0) ELSE 0 END AS INTEGER) AS child_modified_ns
FROM drive_items
WHERE drive_items.workspace_id = ? AND drive_items.parent_id = ? AND drive_items.classification = 'visible' AND drive_items.missing_since = 0
AND (sqlc.arg(folders_only) = 0 OR drive_items.sort_key < '1')
AND (drive_items.sort_key, drive_items.id) > (sqlc.arg(after_sort_key), sqlc.arg(after_item_id))
ORDER BY drive_items.sort_key, drive_items.id LIMIT sqlc.arg(page_size);

-- name: GetBrowsableDriveItem :one
SELECT * FROM drive_items WHERE workspace_id = ? AND id = ? AND missing_since = 0
AND (rel_path < '.trash/' OR rel_path >= '.trash0')
AND (classification = 'visible' OR (CAST(sqlc.arg(show_hidden) AS INTEGER) = 1 AND classification IN ('hidden', 'external_tool')));

-- name: IsDriveItemStarred :one
SELECT EXISTS (SELECT 1 FROM drive_stars WHERE workspace_id = ? AND item_id = ?);

-- name: InsertDriveStar :execrows
INSERT INTO drive_stars (workspace_id, item_id) VALUES (?, ?) ON CONFLICT DO NOTHING;

-- name: DeleteDriveStar :execrows
DELETE FROM drive_stars WHERE workspace_id = ? AND item_id = ?;

-- name: GetDriveFolderLayout :one
SELECT layout FROM drive_folder_layouts WHERE workspace_id = ? AND item_id = ?;

-- name: SetDriveFolderLayout :exec
INSERT INTO drive_folder_layouts (workspace_id, item_id, layout) VALUES (?, ?, ?)
ON CONFLICT (workspace_id, item_id) DO UPDATE SET layout = excluded.layout;

-- name: DeleteDriveFolderLayout :exec
DELETE FROM drive_folder_layouts WHERE workspace_id = ? AND item_id = ?;

-- name: ListDriveViewItems :many
WITH candidates AS (
    SELECT id FROM drive_items
    WHERE drive_items.workspace_id = sqlc.arg(workspace) AND drive_items.parent_id = sqlc.arg(parent) AND CAST(sqlc.arg(view_name) AS TEXT) = 'folder'
    UNION ALL
    SELECT id FROM drive_items
    WHERE drive_items.workspace_id = sqlc.arg(workspace) AND drive_items.kind = 'file'
    AND drive_items.classification IN ('visible', 'hidden') AND CAST(sqlc.arg(view_name) AS TEXT) = 'recent'
    UNION ALL
    SELECT item_id FROM drive_stars
    WHERE drive_stars.workspace_id = sqlc.arg(workspace) AND CAST(sqlc.arg(view_name) AS TEXT) = 'starred'
), child_summary AS (
    -- A folder sorts and shows by the count of its direct children and the
    -- newest time anywhere inside it (see withFolderSummary): the index keeps
    -- no folder size or time of its own. Both groupings run once per listing
    -- rather than once per place a value is used.
    SELECT child.parent_id,
        COUNT(*) AS child_count,
        MAX(CASE child.kind WHEN 'folder' THEN 1 ELSE 0 END) AS has_subfolders
    FROM candidates JOIN drive_items AS child
        ON child.workspace_id = sqlc.arg(workspace) AND child.parent_id = candidates.id
    WHERE child.missing_since = 0 AND (child.classification = 'visible' OR
        (CAST(sqlc.arg(show_hidden) AS INTEGER) = 1 AND child.classification IN ('hidden', 'external_tool')))
    GROUP BY child.parent_id
), newest_inside AS (
    -- The newest file anywhere inside each folder (folders keep no time of
    -- their own, see indexItemTx). Descendants share the folder's path prefix,
    -- so the rel_path index finds them as one range ('0' is the character
    -- after '/'). Grouped here so each folder is scanned once per listing.
    SELECT folder.id AS folder_id, MAX(inner_item.modified_ns) AS newest_ns
    FROM candidates JOIN drive_items AS folder
        ON folder.id = candidates.id AND folder.workspace_id = sqlc.arg(workspace) AND folder.kind = 'folder'
    JOIN drive_items AS inner_item
        ON inner_item.workspace_id = sqlc.arg(workspace)
        AND inner_item.rel_path > folder.rel_path || '/' AND inner_item.rel_path < folder.rel_path || '0'
    WHERE inner_item.kind = 'file' AND inner_item.missing_since = 0 AND (inner_item.classification = 'visible' OR
        (CAST(sqlc.arg(show_hidden) AS INTEGER) = 1 AND inner_item.classification IN ('hidden', 'external_tool')))
    GROUP BY folder.id
), summarized AS (
    SELECT i.id, i.kind, i.name, i.sort_key, i.size_bytes, i.modified_ns,
        CAST(CASE i.kind WHEN 'folder' THEN COALESCE(cs.child_count, 0) ELSE 0 END AS INTEGER) AS child_count,
        CAST(CASE i.kind WHEN 'folder' THEN COALESCE(cs.has_subfolders, 0) ELSE 0 END AS INTEGER) AS has_subfolders,
        CAST(CASE i.kind WHEN 'folder' THEN COALESCE(ni.newest_ns, 0) ELSE 0 END AS INTEGER) AS child_modified_ns
    FROM drive_items AS i JOIN candidates ON candidates.id = i.id
    LEFT JOIN child_summary AS cs ON cs.parent_id = i.id
    LEFT JOIN newest_inside AS ni ON ni.folder_id = i.id
    WHERE i.missing_since = 0 AND (i.rel_path < '.trash/' OR i.rel_path >= '.trash0')
    AND (i.classification = 'visible' OR
        (CAST(sqlc.arg(show_hidden) AS INTEGER) = 1 AND i.classification IN ('hidden', 'external_tool')))
    AND (CAST(sqlc.arg(folders_only) AS INTEGER) = 0 OR i.kind = 'folder')
), ranked AS (
    SELECT s.id, CAST(sqlc.arg(descending) AS INTEGER) AS sort_desc,
        CASE s.kind WHEN 'folder' THEN 0 ELSE 1 END AS folder_rank,
        CAST(substr(s.sort_key, 2) AS TEXT) AS sort_name,
        s.child_count, s.has_subfolders, s.child_modified_ns,
        CAST(CASE CAST(sqlc.arg(sort_by) AS TEXT)
            -- A sign digit followed by the lower 63 bits preserves signed integer ordering as text.
            WHEN 'modified' THEN printf('%d%019d',
                (CASE s.kind WHEN 'folder' THEN s.child_modified_ns ELSE s.modified_ns END) >= 0,
                (CASE s.kind WHEN 'folder' THEN s.child_modified_ns ELSE s.modified_ns END) & 9223372036854775807)
            WHEN 'size' THEN printf('%019d', CASE s.kind WHEN 'folder' THEN s.child_count ELSE s.size_bytes END)
            -- Trim the non-dot characters from the right to locate the final extension.
            WHEN 'type' THEN CASE
                WHEN s.kind = 'file' AND length(rtrim(s.name, replace(s.name, '.', ''))) > 1
                THEN lower(substr(s.name, length(rtrim(s.name, replace(s.name, '.', ''))) + 1))
                ELSE '' END
            ELSE substr(s.sort_key, 2)
        END AS TEXT) AS sort_value
    FROM summarized AS s
)
SELECT sqlc.embed(drive_items), ranked.folder_rank, ranked.sort_value, ranked.sort_name,
    EXISTS (SELECT 1 FROM drive_stars WHERE workspace_id = drive_items.workspace_id AND item_id = drive_items.id) AS starred,
    CAST(ranked.child_count AS INTEGER) AS child_count,
    CAST(ranked.has_subfolders AS INTEGER) AS has_subfolders,
    CAST(ranked.child_modified_ns AS INTEGER) AS child_modified_ns
FROM ranked JOIN drive_items ON drive_items.id = ranked.id
WHERE ranked.folder_rank > CAST(sqlc.arg(after_rank) AS INTEGER)
OR (ranked.folder_rank = CAST(sqlc.arg(after_rank) AS INTEGER) AND (
    (ranked.sort_desc = 0 AND ranked.sort_value > CAST(sqlc.arg(after_value) AS TEXT))
    OR (ranked.sort_desc = 1 AND ranked.sort_value < CAST(sqlc.arg(after_value) AS TEXT))
    OR (ranked.sort_value = CAST(sqlc.arg(after_value) AS TEXT)
        AND (ranked.sort_name, ranked.id) > (CAST(sqlc.arg(after_name) AS TEXT), CAST(sqlc.arg(after_id) AS TEXT)))
))
ORDER BY ranked.folder_rank,
    CASE WHEN ranked.sort_desc = 0 THEN ranked.sort_value END,
    CASE WHEN ranked.sort_desc = 1 THEN ranked.sort_value END DESC,
    ranked.sort_name, ranked.id
LIMIT sqlc.arg(page_size);

-- name: ListDriveRecursiveItems :many
SELECT sqlc.embed(drive_items),
    EXISTS (SELECT 1 FROM drive_stars WHERE workspace_id = drive_items.workspace_id AND item_id = drive_items.id) AS starred
FROM drive_items
WHERE drive_items.workspace_id = sqlc.arg(workspace_id)
  AND drive_items.id > sqlc.arg(after_id)
  AND drive_items.missing_since = 0
  AND drive_items.rel_path <> '.trash'
  AND (drive_items.rel_path < '.trash/' OR drive_items.rel_path >= '.trash0')
  AND (drive_items.classification = 'visible'
       OR (CAST(sqlc.arg(show_hidden) AS INTEGER) = 1
           AND drive_items.classification IN ('hidden', 'external_tool')))
  AND (CAST(sqlc.arg(exclude_note_folders) AS INTEGER) = 0
       OR (drive_items.rel_path <> 'Notes'
           AND (drive_items.rel_path < 'Notes/' OR drive_items.rel_path >= 'Notes0')))
ORDER BY drive_items.id ASC
LIMIT sqlc.arg(page_size);

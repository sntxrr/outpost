-- name: InsertContactTrash :one
INSERT INTO contact_trash (
    id, workspace_id, address_book_id, original_address_book_id, address_book_name, address_book_trash_id,
    uid, dav_name, first_name, last_name, organization, card,
    groups_json, groups_text, deleted_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
RETURNING *;

-- name: GetContactTrash :one
SELECT t.id, t.workspace_id, t.address_book_id,
    CAST(COALESCE(b.name, t.address_book_name) AS TEXT) AS resolved_address_book_name,
    t.address_book_trash_id, t.uid, t.dav_name,
    t.first_name, t.last_name, t.organization, t.card,
    t.groups_json, t.groups_text, t.deleted_at,
    CAST(COALESCE(b.read_only, 0) AS BOOLEAN) AS address_book_read_only,
    b.sync_connection_id AS address_book_sync_connection_id
FROM contact_trash t
LEFT JOIN address_books b ON b.workspace_id = t.workspace_id AND b.id = t.address_book_id
WHERE t.workspace_id = sqlc.arg(workspace_id)
  AND t.id = sqlc.arg(id)
  AND t.deleted_at > sqlc.arg(cutoff);

-- name: ListContactTrash :many
SELECT t.id, t.workspace_id, t.address_book_id,
    CAST(COALESCE(b.name, t.address_book_name) AS TEXT) AS resolved_address_book_name,
    t.address_book_trash_id, t.uid, t.dav_name,
    t.first_name, t.last_name, t.organization, t.card,
    t.groups_json, t.groups_text, t.deleted_at,
    CAST(COALESCE(b.read_only, 0) AS BOOLEAN) AS address_book_read_only
FROM contact_trash t
LEFT JOIN address_books b ON b.workspace_id = t.workspace_id AND b.id = t.address_book_id
WHERE t.workspace_id = sqlc.arg(workspace_id)
  AND t.address_book_trash_id IS NULL
  AND t.deleted_at > sqlc.arg(cutoff)
  AND (
      sqlc.arg(after_deleted_at) = ''
      OR t.deleted_at < sqlc.arg(after_deleted_at)
      OR (t.deleted_at = sqlc.arg(after_deleted_at) AND t.id < sqlc.arg(after_id))
  )
ORDER BY t.deleted_at DESC, t.id DESC
LIMIT sqlc.arg(page_limit);

-- name: ListContactTrashByAddressBookTrash :many
SELECT *
FROM contact_trash
WHERE workspace_id = sqlc.arg(workspace_id)
  AND address_book_trash_id = sqlc.arg(address_book_trash_id)
  AND deleted_at > sqlc.arg(cutoff)
ORDER BY id ASC;

-- name: ListContactTrashPreviewByAddressBookTrash :many
SELECT *
FROM contact_trash
WHERE workspace_id = sqlc.arg(workspace_id)
  AND address_book_trash_id = sqlc.arg(address_book_trash_id)
  AND deleted_at > sqlc.arg(cutoff)
ORDER BY coalesce(nullif(first_name, ''), nullif(last_name, ''), organization) COLLATE NOCASE ASC, id ASC
LIMIT sqlc.arg(page_limit);

-- name: SyncContactTrashAddressBookName :exec
UPDATE contact_trash
SET address_book_name = sqlc.arg(address_book_name)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND address_book_id = sqlc.arg(address_book_id)
  AND address_book_trash_id IS NULL;

-- name: RelinkIndependentContactTrashOnBookRestore :many
UPDATE contact_trash
SET address_book_id = sqlc.arg(new_address_book_id),
    original_address_book_id = sqlc.arg(new_address_book_id),
    address_book_name = sqlc.arg(address_book_name)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND address_book_trash_id IS NULL
  AND address_book_id IS NULL
  AND original_address_book_id = sqlc.arg(old_address_book_id)
RETURNING id;

-- name: ListContactTrashIDsByAddressBook :many
SELECT id FROM contact_trash
WHERE workspace_id = ? AND address_book_id = ?
ORDER BY id ASC;

-- name: DeleteContactTrashByAddressBook :execrows
DELETE FROM contact_trash
WHERE workspace_id = ? AND address_book_id = ?;

-- name: ListContactTrashIDsByAddressBookTrash :many
SELECT id FROM contact_trash
WHERE workspace_id = ? AND address_book_trash_id = ?
ORDER BY id ASC;

-- name: DeleteContactTrash :execrows
DELETE FROM contact_trash WHERE workspace_id = ? AND id = ?;

-- name: ListContactTrashIDsInWorkspace :many
SELECT id FROM contact_trash WHERE workspace_id = ? ORDER BY id ASC;

-- name: CountIndependentContactTrashInWorkspace :one
SELECT count(*) FROM contact_trash
WHERE workspace_id = ? AND address_book_trash_id IS NULL;

-- name: EmptyContactTrash :execrows
DELETE FROM contact_trash WHERE workspace_id = ?;

-- name: ListExpiredContactTrash :many
SELECT t.id, t.workspace_id FROM contact_trash t
WHERE t.deleted_at <= sqlc.arg(cutoff)
   OR t.address_book_trash_id IN (
       SELECT b.id FROM address_book_trash b WHERE b.deleted_at <= sqlc.arg(cutoff)
   )
ORDER BY t.deleted_at ASC, t.id ASC;

-- name: DeleteExpiredContactTrash :execrows
DELETE FROM contact_trash WHERE deleted_at <= ?;

-- name: InsertAddressBookTrash :one
INSERT INTO address_book_trash (
    id, workspace_id, name, slug, color, dav_exposed, groups_json, deleted_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
RETURNING *;

-- name: GetAddressBookTrash :one
SELECT b.*,
    (SELECT count(*) FROM contact_trash t
     WHERE t.workspace_id = b.workspace_id
       AND t.address_book_trash_id = b.id
       AND t.deleted_at > sqlc.arg(cutoff)) AS contact_count
FROM address_book_trash b
WHERE b.workspace_id = sqlc.arg(workspace_id)
  AND b.id = sqlc.arg(id)
  AND b.deleted_at > sqlc.arg(cutoff);

-- name: ListAddressBookTrash :many
SELECT b.*,
    (SELECT count(*) FROM contact_trash t
     WHERE t.workspace_id = b.workspace_id
       AND t.address_book_trash_id = b.id
       AND t.deleted_at > sqlc.arg(cutoff)) AS contact_count
FROM address_book_trash b
WHERE b.workspace_id = sqlc.arg(workspace_id)
  AND b.deleted_at > sqlc.arg(cutoff)
  AND (
      sqlc.arg(after_deleted_at) = ''
      OR b.deleted_at < sqlc.arg(after_deleted_at)
      OR (b.deleted_at = sqlc.arg(after_deleted_at) AND b.id < sqlc.arg(after_id))
  )
ORDER BY b.deleted_at DESC, b.id DESC
LIMIT sqlc.arg(page_limit);

-- name: DeleteAddressBookTrash :execrows
DELETE FROM address_book_trash WHERE workspace_id = ? AND id = ?;

-- name: ListAddressBookTrashIDsInWorkspace :many
SELECT id FROM address_book_trash WHERE workspace_id = ? ORDER BY id ASC;

-- name: EmptyAddressBookTrash :execrows
DELETE FROM address_book_trash WHERE workspace_id = ?;

-- name: ListExpiredAddressBookTrash :many
SELECT id, workspace_id FROM address_book_trash
WHERE deleted_at <= ?
ORDER BY deleted_at ASC, id ASC;

-- name: DeleteExpiredAddressBookTrash :execrows
DELETE FROM address_book_trash WHERE deleted_at <= ?;

-- name: ListAddressBookGroupsForTrash :many
SELECT * FROM contact_groups
WHERE workspace_id = ? AND address_book_id = ?
ORDER BY id ASC;

-- name: ListAddressBookGroupMembersForTrash :many
SELECT m.group_id, g.name AS group_name, m.member_uid
FROM contact_group_members m
JOIN contact_groups g ON g.id = m.group_id
WHERE g.workspace_id = ? AND g.address_book_id = ?
ORDER BY m.group_id ASC, m.member_uid ASC;

-- name: ListAddressBookContactsForTrash :many
SELECT * FROM contacts
WHERE workspace_id = ? AND address_book_id = ?
ORDER BY id ASC;

-- name: CreateRestoredAddressBook :one
INSERT INTO address_books (id, workspace_id, name, slug, color, dav_exposed)
VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT (workspace_id, slug) DO NOTHING
RETURNING *;

-- name: FindFallbackWritableAddressBook :one
SELECT * FROM address_books
WHERE workspace_id = ?
  AND read_only = FALSE
  AND sync_connection_id IS NULL
ORDER BY
    CASE WHEN slug = 'contacts' THEN 0 ELSE 1 END ASC,
    id ASC
LIMIT 1;

-- name: ContactDAVNameInUse :one
SELECT EXISTS (
    SELECT 1 FROM contacts c
    WHERE c.address_book_id = sqlc.arg(address_book_id)
      AND coalesce(c.dav_name, c.id || '.vcf') = sqlc.arg(name)
) OR EXISTS (
    SELECT 1 FROM contact_groups g
    WHERE g.address_book_id = sqlc.arg(address_book_id)
      AND coalesce(g.dav_name, g.id || '.vcf') = sqlc.arg(name)
);

-- name: ListGroupDetailsForContacts :many
SELECT m.member_uid, g.id AS group_id, g.name AS group_name
FROM contact_group_members m
JOIN contact_groups g ON g.id = m.group_id
WHERE g.workspace_id = sqlc.arg(workspace_id)
  AND g.address_book_id = sqlc.arg(address_book_id)
  AND m.member_uid IN (sqlc.slice('member_uids'))
ORDER BY m.member_uid, g.id;

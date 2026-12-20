-- name: CreateAddressBook :one
INSERT INTO address_books (id, workspace_id, name, slug, color) VALUES (?, ?, ?, ?, ?)
ON CONFLICT (workspace_id, slug) DO NOTHING RETURNING *;

-- Pre-00132 fallback used only when upgrade fixtures populate an older schema.
-- name: CreateAddressBookLegacy :one
INSERT INTO address_books (id, workspace_id, name, slug) VALUES (?, ?, ?, ?)
ON CONFLICT (workspace_id, slug) DO NOTHING
RETURNING id, workspace_id, name, slug, dav_revision, sync_connection_id, read_only, dav_exposed;

-- The Address Book a new Workspace starts with. It names only the columns
-- the table was created with; the rest take their defaults: writable,
-- offered to CardDAV, and starting palette color '#3b82f6'.
-- name: ProvisionDefaultAddressBook :exec
INSERT INTO address_books (id, workspace_id, slug, name) VALUES (?, ?, 'contacts', 'Contacts');

-- name: GetAddressBook :one
SELECT * FROM address_books WHERE workspace_id = ? AND id = ?;

-- name: GetAddressBookLegacy :one
SELECT id, workspace_id, name, slug, dav_revision, sync_connection_id, read_only, dav_exposed
FROM address_books WHERE workspace_id = ? AND id = ?;

-- name: ListAddressBooks :many
SELECT * FROM address_books WHERE workspace_id = ? AND id > ? ORDER BY id LIMIT ?;

-- name: ListAddressBooksLegacy :many
SELECT id, workspace_id, name, slug, dav_revision, sync_connection_id, read_only, dav_exposed
FROM address_books WHERE workspace_id = ? AND id > ? ORDER BY id LIMIT ?;

-- name: ListAddressBookColors :many
SELECT color FROM address_books WHERE workspace_id = ? ORDER BY id;

-- name: UpdateAddressBook :one
UPDATE address_books SET name = sqlc.arg(name), color = sqlc.arg(color)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) RETURNING *;

-- name: CreateContact :one
INSERT INTO contacts (id, workspace_id, address_book_id, first_name, last_name, organization, card, uid, dav_name)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *;

-- name: GetContact :one
SELECT * FROM contacts WHERE workspace_id = ? AND id = ?;

-- name: CheckContactExists :one
SELECT id FROM contacts WHERE workspace_id = ? AND id = ?;

-- List the leading bytes containing FN and the version of an embedded photo.
-- name: ListContactsFirstName :many
SELECT id, address_book_id, version, first_name, last_name, organization,
CAST(coalesce(sort_first, '') AS TEXT) AS first_key, CAST(coalesce(sort_last, '') AS TEXT) AS last_key,
CAST(substr(CAST(card AS BLOB), 1, 20480) AS TEXT) AS card_header,
CASE WHEN card NOT GLOB '*[Pp][Hh][Oo][Tt][Oo]*' THEN 0
     WHEN outpost_contact_has_embedded_photo(card) THEN version ELSE 0 END AS photo_version
FROM contacts
WHERE workspace_id = sqlc.arg(workspace_id) AND address_book_id = sqlc.arg(address_book_id)
AND (sqlc.arg(group_id) = '' OR EXISTS (
    SELECT 1 FROM contact_group_members m WHERE m.group_id = sqlc.arg(group_id) AND m.member_uid = contacts.uid
))
AND (sort_first, sort_last, id) > (CAST(sqlc.arg(first_cursor) AS TEXT), CAST(sqlc.arg(last_cursor) AS TEXT), CAST(sqlc.arg(id_cursor) AS TEXT))
ORDER BY sort_first, sort_last, id LIMIT sqlc.arg(page_limit);

-- name: ListContactsFirstNameFrom :many
SELECT id, address_book_id, version, first_name, last_name, organization,
CAST(coalesce(sort_first, '') AS TEXT) AS first_key, CAST(coalesce(sort_last, '') AS TEXT) AS last_key,
CAST(substr(CAST(card AS BLOB), 1, 20480) AS TEXT) AS card_header,
CASE WHEN card NOT GLOB '*[Pp][Hh][Oo][Tt][Oo]*' THEN 0
     WHEN outpost_contact_has_embedded_photo(card) THEN version ELSE 0 END AS photo_version
FROM contacts
WHERE workspace_id = sqlc.arg(workspace_id) AND address_book_id = sqlc.arg(address_book_id)
AND (sqlc.arg(group_id) = '' OR EXISTS (
    SELECT 1 FROM contact_group_members m WHERE m.group_id = sqlc.arg(group_id) AND m.member_uid = contacts.uid
))
AND (sort_first, sort_last, id) >= (CAST(sqlc.arg(first_cursor) AS TEXT), CAST(sqlc.arg(last_cursor) AS TEXT), CAST(sqlc.arg(id_cursor) AS TEXT))
ORDER BY sort_first, sort_last, id LIMIT sqlc.arg(page_limit);

-- name: ListContactsFirstNameBefore :many
SELECT id, address_book_id, version, first_name, last_name, organization,
CAST(coalesce(sort_first, '') AS TEXT) AS first_key, CAST(coalesce(sort_last, '') AS TEXT) AS last_key,
CAST(substr(CAST(card AS BLOB), 1, 20480) AS TEXT) AS card_header,
CASE WHEN card NOT GLOB '*[Pp][Hh][Oo][Tt][Oo]*' THEN 0
     WHEN outpost_contact_has_embedded_photo(card) THEN version ELSE 0 END AS photo_version
FROM contacts
WHERE workspace_id = sqlc.arg(workspace_id) AND address_book_id = sqlc.arg(address_book_id)
AND (sqlc.arg(group_id) = '' OR EXISTS (
    SELECT 1 FROM contact_group_members m WHERE m.group_id = sqlc.arg(group_id) AND m.member_uid = contacts.uid
))
AND (sort_first, sort_last, id) < (CAST(sqlc.arg(first_cursor) AS TEXT), CAST(sqlc.arg(last_cursor) AS TEXT), CAST(sqlc.arg(id_cursor) AS TEXT))
ORDER BY sort_first DESC, sort_last DESC, id DESC LIMIT sqlc.arg(page_limit);

-- name: ListContactsLastName :many
SELECT id, address_book_id, version, first_name, last_name, organization,
CAST(coalesce(sort_first, '') AS TEXT) AS first_key, CAST(coalesce(sort_last, '') AS TEXT) AS last_key,
CAST(substr(CAST(card AS BLOB), 1, 20480) AS TEXT) AS card_header,
CASE WHEN card NOT GLOB '*[Pp][Hh][Oo][Tt][Oo]*' THEN 0
     WHEN outpost_contact_has_embedded_photo(card) THEN version ELSE 0 END AS photo_version
FROM contacts
WHERE workspace_id = sqlc.arg(workspace_id) AND address_book_id = sqlc.arg(address_book_id)
AND (sqlc.arg(group_id) = '' OR EXISTS (
    SELECT 1 FROM contact_group_members m WHERE m.group_id = sqlc.arg(group_id) AND m.member_uid = contacts.uid
))
AND (sort_last, sort_first, id) > (CAST(sqlc.arg(last_cursor) AS TEXT), CAST(sqlc.arg(first_cursor) AS TEXT), CAST(sqlc.arg(id_cursor) AS TEXT))
ORDER BY sort_last, sort_first, id LIMIT sqlc.arg(page_limit);

-- name: ListContactsLastNameFrom :many
SELECT id, address_book_id, version, first_name, last_name, organization,
CAST(coalesce(sort_first, '') AS TEXT) AS first_key, CAST(coalesce(sort_last, '') AS TEXT) AS last_key,
CAST(substr(CAST(card AS BLOB), 1, 20480) AS TEXT) AS card_header,
CASE WHEN card NOT GLOB '*[Pp][Hh][Oo][Tt][Oo]*' THEN 0
     WHEN outpost_contact_has_embedded_photo(card) THEN version ELSE 0 END AS photo_version
FROM contacts
WHERE workspace_id = sqlc.arg(workspace_id) AND address_book_id = sqlc.arg(address_book_id)
AND (sqlc.arg(group_id) = '' OR EXISTS (
    SELECT 1 FROM contact_group_members m WHERE m.group_id = sqlc.arg(group_id) AND m.member_uid = contacts.uid
))
AND (sort_last, sort_first, id) >= (CAST(sqlc.arg(last_cursor) AS TEXT), CAST(sqlc.arg(first_cursor) AS TEXT), CAST(sqlc.arg(id_cursor) AS TEXT))
ORDER BY sort_last, sort_first, id LIMIT sqlc.arg(page_limit);

-- name: ListContactsLastNameBefore :many
SELECT id, address_book_id, version, first_name, last_name, organization,
CAST(coalesce(sort_first, '') AS TEXT) AS first_key, CAST(coalesce(sort_last, '') AS TEXT) AS last_key,
CAST(substr(CAST(card AS BLOB), 1, 20480) AS TEXT) AS card_header,
CASE WHEN card NOT GLOB '*[Pp][Hh][Oo][Tt][Oo]*' THEN 0
     WHEN outpost_contact_has_embedded_photo(card) THEN version ELSE 0 END AS photo_version
FROM contacts
WHERE workspace_id = sqlc.arg(workspace_id) AND address_book_id = sqlc.arg(address_book_id)
AND (sqlc.arg(group_id) = '' OR EXISTS (
    SELECT 1 FROM contact_group_members m WHERE m.group_id = sqlc.arg(group_id) AND m.member_uid = contacts.uid
))
AND (sort_last, sort_first, id) < (CAST(sqlc.arg(last_cursor) AS TEXT), CAST(sqlc.arg(first_cursor) AS TEXT), CAST(sqlc.arg(id_cursor) AS TEXT))
ORDER BY sort_last DESC, sort_first DESC, id DESC LIMIT sqlc.arg(page_limit);

-- Workspace-wide unified Contacts listing across all Address Books in a Workspace.
-- name: ListWorkspaceContactsFirstName :many
SELECT id, address_book_id, version, first_name, last_name, organization,
CAST(coalesce(sort_first, '') AS TEXT) AS first_key, CAST(coalesce(sort_last, '') AS TEXT) AS last_key,
CAST(substr(CAST(card AS BLOB), 1, 20480) AS TEXT) AS card_header,
CASE WHEN card NOT GLOB '*[Pp][Hh][Oo][Tt][Oo]*' THEN 0
     WHEN outpost_contact_has_embedded_photo(card) THEN version ELSE 0 END AS photo_version
FROM contacts
WHERE workspace_id = sqlc.arg(workspace_id)
AND (sort_first, sort_last, id) > (CAST(sqlc.arg(first_cursor) AS TEXT), CAST(sqlc.arg(last_cursor) AS TEXT), CAST(sqlc.arg(id_cursor) AS TEXT))
ORDER BY sort_first, sort_last, id LIMIT sqlc.arg(page_limit);

-- name: ListWorkspaceContactsFirstNameFrom :many
SELECT id, address_book_id, version, first_name, last_name, organization,
CAST(coalesce(sort_first, '') AS TEXT) AS first_key, CAST(coalesce(sort_last, '') AS TEXT) AS last_key,
CAST(substr(CAST(card AS BLOB), 1, 20480) AS TEXT) AS card_header,
CASE WHEN card NOT GLOB '*[Pp][Hh][Oo][Tt][Oo]*' THEN 0
     WHEN outpost_contact_has_embedded_photo(card) THEN version ELSE 0 END AS photo_version
FROM contacts
WHERE workspace_id = sqlc.arg(workspace_id)
AND (sort_first, sort_last, id) >= (CAST(sqlc.arg(first_cursor) AS TEXT), CAST(sqlc.arg(last_cursor) AS TEXT), CAST(sqlc.arg(id_cursor) AS TEXT))
ORDER BY sort_first, sort_last, id LIMIT sqlc.arg(page_limit);

-- name: ListWorkspaceContactsFirstNameBefore :many
SELECT id, address_book_id, version, first_name, last_name, organization,
CAST(coalesce(sort_first, '') AS TEXT) AS first_key, CAST(coalesce(sort_last, '') AS TEXT) AS last_key,
CAST(substr(CAST(card AS BLOB), 1, 20480) AS TEXT) AS card_header,
CASE WHEN card NOT GLOB '*[Pp][Hh][Oo][Tt][Oo]*' THEN 0
     WHEN outpost_contact_has_embedded_photo(card) THEN version ELSE 0 END AS photo_version
FROM contacts
WHERE workspace_id = sqlc.arg(workspace_id)
AND (sort_first, sort_last, id) < (CAST(sqlc.arg(first_cursor) AS TEXT), CAST(sqlc.arg(last_cursor) AS TEXT), CAST(sqlc.arg(id_cursor) AS TEXT))
ORDER BY sort_first DESC, sort_last DESC, id DESC LIMIT sqlc.arg(page_limit);

-- name: ListWorkspaceContactsLastName :many
SELECT id, address_book_id, version, first_name, last_name, organization,
CAST(coalesce(sort_first, '') AS TEXT) AS first_key, CAST(coalesce(sort_last, '') AS TEXT) AS last_key,
CAST(substr(CAST(card AS BLOB), 1, 20480) AS TEXT) AS card_header,
CASE WHEN card NOT GLOB '*[Pp][Hh][Oo][Tt][Oo]*' THEN 0
     WHEN outpost_contact_has_embedded_photo(card) THEN version ELSE 0 END AS photo_version
FROM contacts
WHERE workspace_id = sqlc.arg(workspace_id)
AND (sort_last, sort_first, id) > (CAST(sqlc.arg(last_cursor) AS TEXT), CAST(sqlc.arg(first_cursor) AS TEXT), CAST(sqlc.arg(id_cursor) AS TEXT))
ORDER BY sort_last, sort_first, id LIMIT sqlc.arg(page_limit);

-- name: ListWorkspaceContactsLastNameFrom :many
SELECT id, address_book_id, version, first_name, last_name, organization,
CAST(coalesce(sort_first, '') AS TEXT) AS first_key, CAST(coalesce(sort_last, '') AS TEXT) AS last_key,
CAST(substr(CAST(card AS BLOB), 1, 20480) AS TEXT) AS card_header,
CASE WHEN card NOT GLOB '*[Pp][Hh][Oo][Tt][Oo]*' THEN 0
     WHEN outpost_contact_has_embedded_photo(card) THEN version ELSE 0 END AS photo_version
FROM contacts
WHERE workspace_id = sqlc.arg(workspace_id)
AND (sort_last, sort_first, id) >= (CAST(sqlc.arg(last_cursor) AS TEXT), CAST(sqlc.arg(first_cursor) AS TEXT), CAST(sqlc.arg(id_cursor) AS TEXT))
ORDER BY sort_last, sort_first, id LIMIT sqlc.arg(page_limit);

-- name: ListWorkspaceContactsLastNameBefore :many
SELECT id, address_book_id, version, first_name, last_name, organization,
CAST(coalesce(sort_first, '') AS TEXT) AS first_key, CAST(coalesce(sort_last, '') AS TEXT) AS last_key,
CAST(substr(CAST(card AS BLOB), 1, 20480) AS TEXT) AS card_header,
CASE WHEN card NOT GLOB '*[Pp][Hh][Oo][Tt][Oo]*' THEN 0
     WHEN outpost_contact_has_embedded_photo(card) THEN version ELSE 0 END AS photo_version
FROM contacts
WHERE workspace_id = sqlc.arg(workspace_id)
AND (sort_last, sort_first, id) < (CAST(sqlc.arg(last_cursor) AS TEXT), CAST(sqlc.arg(first_cursor) AS TEXT), CAST(sqlc.arg(id_cursor) AS TEXT))
ORDER BY sort_last DESC, sort_first DESC, id DESC LIMIT sqlc.arg(page_limit);

-- name: ListContactIndexFirstName :many
SELECT id,
CAST(coalesce(sort_first, '') AS TEXT) AS first_key,
CAST(coalesce(sort_last, '') AS TEXT) AS last_key
FROM contacts
WHERE workspace_id = sqlc.arg(workspace_id) AND address_book_id = sqlc.arg(address_book_id)
AND (sqlc.arg(group_id) = '' OR EXISTS (
    SELECT 1 FROM contact_group_members m WHERE m.group_id = sqlc.arg(group_id) AND m.member_uid = contacts.uid
))
ORDER BY sort_first, sort_last, id;

-- name: ListContactIndexLastName :many
SELECT id,
CAST(coalesce(sort_first, '') AS TEXT) AS first_key,
CAST(coalesce(sort_last, '') AS TEXT) AS last_key
FROM contacts
WHERE workspace_id = sqlc.arg(workspace_id) AND address_book_id = sqlc.arg(address_book_id)
AND (sqlc.arg(group_id) = '' OR EXISTS (
    SELECT 1 FROM contact_group_members m WHERE m.group_id = sqlc.arg(group_id) AND m.member_uid = contacts.uid
))
ORDER BY sort_last, sort_first, id;

-- name: ListWorkspaceContactIndexFirstName :many
SELECT id,
CAST(coalesce(sort_first, '') AS TEXT) AS first_key,
CAST(coalesce(sort_last, '') AS TEXT) AS last_key
FROM contacts
WHERE workspace_id = sqlc.arg(workspace_id)
ORDER BY sort_first, sort_last, id;

-- name: ListWorkspaceContactIndexLastName :many
SELECT id,
CAST(coalesce(sort_first, '') AS TEXT) AS first_key,
CAST(coalesce(sort_last, '') AS TEXT) AS last_key
FROM contacts
WHERE workspace_id = sqlc.arg(workspace_id)
ORDER BY sort_last, sort_first, id;

-- name: UpdateContact :one
UPDATE contacts SET first_name = ?, last_name = ?, organization = ?, card = ?, version = version + 1
WHERE workspace_id = ? AND id = ? RETURNING *;

-- name: DeleteContact :exec
DELETE FROM contacts WHERE workspace_id = ? AND id = ?;

-- name: MoveContact :one
UPDATE contacts SET address_book_id = ?, version = version + 1
WHERE workspace_id = ? AND id = ? RETURNING *;

-- name: ListLocalAddressBooksForRepair :many
SELECT id, workspace_id FROM address_books
WHERE sync_connection_id IS NULL
ORDER BY id;

-- name: ListAddressBookContactsPage :many
SELECT * FROM contacts
WHERE workspace_id = sqlc.arg(workspace_id)
  AND address_book_id = sqlc.arg(address_book_id)
  AND id > sqlc.arg(after_id)
ORDER BY id
LIMIT sqlc.arg(page_limit);

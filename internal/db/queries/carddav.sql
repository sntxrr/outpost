-- Native CardDAV serves only Address Books the User exposed, as native CalDAV
-- serves only exposed Calendars. Mirrors of a Sync Connection start hidden.
-- name: ListDAVAddressBooks :many
SELECT * FROM address_books WHERE workspace_id = ? AND dav_exposed ORDER BY slug;

-- Pre-00132 fallback used only by upgrade fixtures before address_books.color exists.
-- name: ListDAVAddressBooksLegacy :many
SELECT id, workspace_id, name, slug, dav_revision, sync_connection_id, read_only, dav_exposed
FROM address_books WHERE workspace_id = ? AND dav_exposed ORDER BY slug;

-- name: GetDAVAddressBook :one
SELECT * FROM address_books WHERE workspace_id = ? AND slug = ? AND dav_exposed;

-- name: GetDAVAddressBookLegacy :one
SELECT id, workspace_id, name, slug, dav_revision, sync_connection_id, read_only, dav_exposed
FROM address_books WHERE workspace_id = ? AND slug = ? AND dav_exposed;

-- name: GetDAVContact :one
SELECT * FROM contacts
WHERE workspace_id = sqlc.arg(workspace_id) AND address_book_id = sqlc.arg(address_book_id)
  AND coalesce(dav_name, id || '.vcf') = CAST(sqlc.arg(name) AS TEXT);

-- name: GetDAVContactGroup :one
SELECT * FROM contact_groups
WHERE workspace_id = sqlc.arg(workspace_id) AND address_book_id = sqlc.arg(address_book_id)
  AND coalesce(dav_name, id || '.vcf') = CAST(sqlc.arg(name) AS TEXT);

-- name: HasDAVAddressObjectName :one
SELECT EXISTS (
    SELECT 1 FROM contacts p
    WHERE p.workspace_id = sqlc.arg(workspace_id) AND p.address_book_id = sqlc.arg(address_book_id)
      AND coalesce(p.dav_name, p.id || '.vcf') = CAST(sqlc.arg(name) AS TEXT)
) OR EXISTS (
    SELECT 1 FROM contact_groups g
    WHERE g.workspace_id = sqlc.arg(workspace_id) AND g.address_book_id = sqlc.arg(address_book_id)
      AND coalesce(g.dav_name, g.id || '.vcf') = CAST(sqlc.arg(name) AS TEXT)
) AS name_exists;

-- name: ListDAVAddressObjects :many
SELECT p.id, CAST(coalesce(p.dav_name, p.id || '.vcf') AS TEXT) AS name, p.version,
    CAST(length(CAST(p.card AS BLOB)) AS INTEGER) AS byte_length
FROM contacts p WHERE p.workspace_id = sqlc.arg(workspace_id) AND p.address_book_id = sqlc.arg(address_book_id)
UNION ALL
SELECT g.id, CAST(coalesce(g.dav_name, g.id || '.vcf') AS TEXT) AS name, g.version,
    CAST(length(CAST(g.card AS BLOB)) AS INTEGER) AS byte_length
FROM contact_groups g WHERE g.workspace_id = sqlc.arg(workspace_id) AND g.address_book_id = sqlc.arg(address_book_id)
ORDER BY name;

-- Page through Contacts and Contact Groups together in ID order. Their ID
-- prefixes keep the two sets distinct, so one cursor covers both.
-- name: ListDAVAddressQuerySources :many
SELECT p.id, CAST(coalesce(p.dav_name, p.id || '.vcf') AS TEXT) AS name, p.version, p.card
FROM contacts p WHERE p.workspace_id = sqlc.arg(workspace_id) AND p.address_book_id = sqlc.arg(address_book_id)
  AND p.id > sqlc.arg(after_id)
UNION ALL
SELECT g.id, CAST(coalesce(g.dav_name, g.id || '.vcf') AS TEXT) AS name, g.version, g.card
FROM contact_groups g WHERE g.workspace_id = sqlc.arg(workspace_id) AND g.address_book_id = sqlc.arg(address_book_id)
  AND g.id > sqlc.arg(after_id)
ORDER BY id LIMIT sqlc.arg(page_size);

-- name: ListDAVAddressBookChanges :many
SELECT c.name, c.revision, c.object_id,
    CAST(coalesce(p.version, g.version, 0) AS INTEGER) AS version,
    CAST(coalesce(length(CAST(p.card AS BLOB)), length(CAST(g.card AS BLOB)), 0) AS INTEGER) AS byte_length
FROM address_book_dav_changes c
JOIN address_books a ON a.id = c.address_book_id AND a.workspace_id = sqlc.arg(workspace_id)
LEFT JOIN contacts p ON p.id = c.object_id AND p.address_book_id = c.address_book_id
LEFT JOIN contact_groups g ON g.id = c.object_id AND g.address_book_id = c.address_book_id
WHERE c.address_book_id = sqlc.arg(address_book_id) AND c.revision > sqlc.arg(after_revision)
  AND (NOT CAST(sqlc.arg(initial) AS BOOLEAN) OR c.object_id IS NOT NULL)
ORDER BY c.revision LIMIT sqlc.arg(page_size);

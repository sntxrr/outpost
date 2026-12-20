-- +goose Up
-- Give every Address Book a #rrggbb display color. Existing synced Address Books
-- inherit their linked provider Mail Account's color (matching
-- dav_connections.provider + account_label against mail_accounts.provider +
-- email, mapping Google DAV connections to Gmail Mail Accounts). Remaining
-- Address Books take the next unused color from the 6 Mail presets in each
-- Workspace, cycling once all 6 are used.
ALTER TABLE address_books ADD COLUMN color TEXT NOT NULL DEFAULT '#3b82f6';

CREATE TEMP TABLE address_book_palette (idx INTEGER PRIMARY KEY, color TEXT NOT NULL);
INSERT INTO address_book_palette (idx, color) VALUES
    (0, '#3b82f6'), (1, '#10b981'), (2, '#f59e0b'),
    (3, '#f43f5e'), (4, '#8b5cf6'), (5, '#06b6d4');

CREATE TEMP TABLE address_book_inherited AS
SELECT ab.id, ab.workspace_id, (
    SELECT lower(m.color)
    FROM dav_connections AS d
    JOIN mail_accounts AS m ON m.workspace_id = ab.workspace_id
    WHERE d.connection_id = ab.sync_connection_id
      AND trim(d.account_label) <> ''
      AND lower(trim(m.email)) = lower(trim(d.account_label))
      AND (
          lower(m.provider) = lower(d.provider)
          OR (lower(d.provider) = 'google' AND lower(m.provider) = 'gmail')
      )
      AND m.color GLOB '#[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]'
    ORDER BY m.sort_position, m.id
    LIMIT 1
) AS color
FROM address_books AS ab
WHERE ab.sync_connection_id IS NOT NULL;

DELETE FROM address_book_inherited WHERE color IS NULL;

CREATE TEMP TABLE address_book_assigned AS
WITH inherited_counts AS (
    SELECT workspace_id, COUNT(*) AS cnt
    FROM address_book_inherited
    GROUP BY workspace_id
),
unmatched AS (
    SELECT ab.id, ab.workspace_id,
        ROW_NUMBER() OVER (PARTITION BY ab.workspace_id ORDER BY ab.id) AS pos
    FROM address_books AS ab
    WHERE ab.id NOT IN (SELECT id FROM address_book_inherited)
),
free AS (
    SELECT w.workspace_id, p.color,
        ROW_NUMBER() OVER (PARTITION BY w.workspace_id ORDER BY p.idx) AS pos
    FROM (SELECT DISTINCT workspace_id FROM unmatched) AS w
    CROSS JOIN address_book_palette AS p
    WHERE NOT EXISTS (
        SELECT 1 FROM address_book_inherited AS i
        WHERE i.workspace_id = w.workspace_id AND lower(i.color) = p.color
    )
)
SELECT id, color FROM address_book_inherited
UNION ALL
SELECT u.id, COALESCE(
    f.color,
    (SELECT color FROM address_book_palette
     WHERE idx = (COALESCE((SELECT cnt FROM inherited_counts ic WHERE ic.workspace_id = u.workspace_id), 0) + u.pos - 1) % 6)
) AS color
FROM unmatched AS u
LEFT JOIN free AS f ON f.workspace_id = u.workspace_id AND f.pos = u.pos;

UPDATE address_books
SET color = (SELECT color FROM address_book_assigned WHERE address_book_assigned.id = address_books.id)
WHERE id IN (SELECT id FROM address_book_assigned);

-- Clients following the Workspace change feed pick up Address Book colors.
INSERT INTO workspace_changes (workspace_id, pillar, resource_type, resource_id, parent_id, op, etag, changed_at)
SELECT ab.workspace_id, 'contacts', 'address_book', ab.id, NULL, 'upsert',
    NULL, strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z'
FROM address_books AS ab
JOIN address_book_assigned AS a ON a.id = ab.id
ORDER BY ab.workspace_id, ab.id;

DROP TABLE address_book_assigned;
DROP TABLE address_book_inherited;
DROP TABLE address_book_palette;

-- +goose Down
ALTER TABLE address_books DROP COLUMN color;

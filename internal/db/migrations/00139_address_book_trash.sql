-- +goose Up
-- Recoverable 30-day bundle Trash for local Address Books. Trashed local
-- Address Books move into address_book_trash alongside snapshotted Contact
-- Groups and memberships, while their live Contacts move into contact_trash
-- linked via address_book_trash_id. Previously individually-trashed Contacts
-- stay independent (address_book_trash_id IS NULL, address_book_id set NULL
-- via ON DELETE SET NULL, preserving address_book_name).

CREATE TABLE address_book_trash (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    slug TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT '#3b82f6',
    dav_exposed BOOLEAN NOT NULL DEFAULT TRUE CHECK (dav_exposed IN (0, 1)),
    groups_json TEXT NOT NULL DEFAULT '[]',
    deleted_at TEXT NOT NULL
);

CREATE INDEX idx_address_book_trash_workspace_deleted
    ON address_book_trash (workspace_id, deleted_at DESC, id DESC);
CREATE INDEX idx_address_book_trash_deleted
    ON address_book_trash (deleted_at);

CREATE TABLE contact_trash_new (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    address_book_id TEXT REFERENCES address_books(id) ON DELETE SET NULL,
    original_address_book_id TEXT NOT NULL DEFAULT '',
    address_book_name TEXT NOT NULL DEFAULT '',
    address_book_trash_id TEXT REFERENCES address_book_trash(id) ON DELETE CASCADE,
    uid TEXT NOT NULL,
    dav_name TEXT,
    first_name TEXT NOT NULL DEFAULT '',
    last_name TEXT NOT NULL DEFAULT '',
    organization TEXT NOT NULL DEFAULT '',
    card TEXT NOT NULL,
    groups_json TEXT NOT NULL DEFAULT '[]',
    groups_text TEXT NOT NULL DEFAULT '',
    deleted_at TEXT NOT NULL
);

INSERT INTO contact_trash_new (
    id, workspace_id, address_book_id, original_address_book_id, address_book_name, address_book_trash_id,
    uid, dav_name, first_name, last_name, organization, card,
    groups_json, groups_text, deleted_at
)
SELECT
    t.id,
    t.workspace_id,
    t.address_book_id,
    COALESCE(t.address_book_id, ''),
    COALESCE(b.name, ''),
    NULL,
    t.uid,
    t.dav_name,
    t.first_name,
    t.last_name,
    t.organization,
    t.card,
    t.groups_json,
    t.groups_text,
    t.deleted_at
FROM contact_trash t
LEFT JOIN address_books b ON b.workspace_id = t.workspace_id AND b.id = t.address_book_id;

-- Drop the trigger on contacts that references contact_trash before dropping
-- contact_trash, otherwise SQLite rejects ALTER TABLE ... RENAME TO contact_trash
-- when re-validating existing triggers. Recreated below alongside contact_trash triggers.
DROP TRIGGER IF EXISTS cleanup_mail_vips_on_contact_delete;
DROP TABLE contact_trash;
ALTER TABLE contact_trash_new RENAME TO contact_trash;

CREATE INDEX idx_contact_trash_workspace_deleted
    ON contact_trash (workspace_id, deleted_at DESC, id DESC);
CREATE INDEX idx_contact_trash_deleted
    ON contact_trash (deleted_at);
CREATE INDEX idx_contact_trash_address_book
    ON contact_trash (address_book_id);
CREATE INDEX idx_contact_trash_original_address_book
    ON contact_trash (workspace_id, original_address_book_id);
CREATE INDEX idx_contact_trash_address_book_trash
    ON contact_trash (address_book_trash_id);

-- +goose StatementBegin
CREATE TRIGGER index_contact_trash AFTER INSERT ON contact_trash
BEGIN
    DELETE FROM contact_trash_fts WHERE contact_trash_fts MATCH 'contact_token : cnt' || lower(hex(NEW.id));
    INSERT INTO contact_trash_fts (ws_token, contact_token, contact_id, display_name, aliases, emails, phones, org_title, "groups", categories, notes)
    SELECT 'ws' || lower(hex(NEW.workspace_id)), 'cnt' || lower(hex(NEW.id)), NEW.id,
        fields->>'Name', fields->>'Aliases', fields->>'Emails', fields->>'Phones',
        fields->>'OrgTitle', NEW.groups_text, fields->>'Categories', fields->>'Notes'
    FROM (SELECT outpost_contact_search_fields(NEW.card) AS fields);
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER unindex_contact_trash AFTER DELETE ON contact_trash
BEGIN
    DELETE FROM contact_trash_fts WHERE contact_trash_fts MATCH 'contact_token : cnt' || lower(hex(OLD.id));
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER cleanup_mail_vips_on_contact_delete AFTER DELETE ON contacts
BEGIN
    DELETE FROM mail_vips
    WHERE contact_id = OLD.id
      AND NOT EXISTS (SELECT 1 FROM contact_trash t WHERE t.id = OLD.id);
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER cleanup_mail_vips_on_contact_trash_delete AFTER DELETE ON contact_trash
BEGIN
    DELETE FROM mail_vips
    WHERE contact_id = OLD.id
      AND NOT EXISTS (SELECT 1 FROM contacts c WHERE c.id = OLD.id);
END;
-- +goose StatementEnd

-- +goose Down
-- Forward-only migration: rebuilding contact_trash downward would drop
-- trashed local Address Book bundles and contacts whose original book was deleted.

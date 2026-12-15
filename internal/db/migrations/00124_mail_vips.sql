-- +goose Up
-- Mail-only VIP senders (mvp_...): links either an active Outpost Contact or
-- a normalized lowercase email address (enforced via CHECK XOR + partial unique
-- indexes). Live VIP view resolution joins against active contacts (excluding
-- trashed contacts in contact_trash), while AFTER DELETE triggers preserve
-- mail_vips rows while a Contact sits in Trash (so restoring resumes VIP
-- matching immediately) and cascade-delete them when a Contact is permanently
-- deleted from contacts or contact_trash.

CREATE TABLE mail_vips (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    contact_id TEXT,
    email_address TEXT,
    created_at TEXT NOT NULL,
    CHECK (
        (contact_id IS NOT NULL AND contact_id <> '' AND email_address IS NULL)
        OR (email_address IS NOT NULL AND email_address <> '' AND contact_id IS NULL)
    )
);

CREATE UNIQUE INDEX idx_mail_vips_workspace_contact
    ON mail_vips (workspace_id, contact_id)
    WHERE contact_id IS NOT NULL;

CREATE UNIQUE INDEX idx_mail_vips_workspace_email
    ON mail_vips (workspace_id, email_address)
    WHERE email_address IS NOT NULL;

CREATE INDEX idx_mail_vips_contact
    ON mail_vips (contact_id)
    WHERE contact_id IS NOT NULL;

CREATE INDEX idx_mail_messages_workspace_from_sort
    ON mail_messages (workspace_id, lower(trim(from_address)), sort_at DESC, id DESC)
    WHERE is_draft = 0 AND from_address <> '';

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
DROP TRIGGER IF EXISTS cleanup_mail_vips_on_contact_trash_delete;
DROP TRIGGER IF EXISTS cleanup_mail_vips_on_contact_delete;
DROP INDEX IF EXISTS idx_mail_messages_workspace_from_sort;
DROP INDEX IF EXISTS idx_mail_vips_contact;
DROP INDEX IF EXISTS idx_mail_vips_workspace_email;
DROP INDEX IF EXISTS idx_mail_vips_workspace_contact;
DROP TABLE IF EXISTS mail_vips;

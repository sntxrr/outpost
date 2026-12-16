-- +goose Up
-- Natural image dimensions (adjusted for EXIF orientation) and animation status
-- decoded from image headers when inline images are uploaded or imported from
-- remote IMAP drafts.
ALTER TABLE mail_draft_attachments ADD COLUMN width INTEGER NOT NULL DEFAULT 0 CHECK (width >= 0);
ALTER TABLE mail_draft_attachments ADD COLUMN height INTEGER NOT NULL DEFAULT 0 CHECK (height >= 0);
ALTER TABLE mail_draft_attachments ADD COLUMN animated BOOLEAN NOT NULL DEFAULT FALSE CHECK (animated IN (0, 1));

-- +goose Down
ALTER TABLE mail_draft_attachments DROP COLUMN animated;
ALTER TABLE mail_draft_attachments DROP COLUMN height;
ALTER TABLE mail_draft_attachments DROP COLUMN width;

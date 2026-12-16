-- +goose Up
-- Rule-backed Mail Views: extend mail_rules with show_as_view and optional
-- view_name, plus an AFTER DELETE trigger safety net removing matching
-- mail_view_memberships and mail_view_overrides rows keyed by view_id = OLD.id.

ALTER TABLE mail_rules
    ADD COLUMN show_as_view INTEGER NOT NULL DEFAULT 0 CHECK (show_as_view IN (0, 1));

ALTER TABLE mail_rules
    ADD COLUMN view_name TEXT NOT NULL DEFAULT '';

-- +goose StatementBegin
CREATE TRIGGER trg_mail_rules_delete_view_cleanup
AFTER DELETE ON mail_rules
BEGIN
    DELETE FROM mail_view_memberships
    WHERE workspace_id = OLD.workspace_id
      AND view_id = OLD.id;
    DELETE FROM mail_view_overrides
    WHERE workspace_id = OLD.workspace_id
      AND view_id = OLD.id;
END;
-- +goose StatementEnd

-- +goose Down
DROP TRIGGER IF EXISTS trg_mail_rules_delete_view_cleanup;
ALTER TABLE mail_rules DROP COLUMN view_name;
ALTER TABLE mail_rules DROP COLUMN show_as_view;

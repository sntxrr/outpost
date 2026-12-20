-- +goose Up
-- Composite sort indexes for Workspace-wide unified Contacts listing and
-- A–Z index walks across all Address Books in a Workspace.
CREATE INDEX contacts_workspace_sort_first ON contacts(workspace_id, sort_first, sort_last, id);
CREATE INDEX contacts_workspace_sort_last ON contacts(workspace_id, sort_last, sort_first, id);

-- +goose Down
DROP INDEX contacts_workspace_sort_last;
DROP INDEX contacts_workspace_sort_first;

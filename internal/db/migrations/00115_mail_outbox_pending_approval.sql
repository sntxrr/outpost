-- +goose Up
-- Rebuild mail_outbox to allow status = 'pending_approval' for human-in-the-loop
-- MCP email staging while keeping draft_id NOT NULL ("" for direct MCP sends),
-- adding non-cascading MCP source attribution columns, and preserving every
-- existing column, index, and trigger.
--
-- Using a copy-forward table + DROP + RENAME TO mail_outbox (rather than
-- renaming mail_outbox away first) ensures SQLite never rewrites references to
-- mail_outbox inside triggers on other tables.

CREATE TABLE mail_outbox_new (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    mail_account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    draft_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL DEFAULT '',
    message_id_header TEXT NOT NULL,
    subject TEXT NOT NULL DEFAULT '',
    envelope_from TEXT NOT NULL,
    recipients_json TEXT NOT NULL DEFAULT '[]',
    raw_message BLOB NOT NULL,
    draft_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('pending_approval', 'queued', 'sending', 'sent', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT NOT NULL DEFAULT '',
    deliver_at TEXT NOT NULL,
    smtp_accepted_at TEXT NOT NULL DEFAULT '',
    sent_copy_state TEXT NOT NULL DEFAULT 'pending' CHECK (sent_copy_state IN ('pending', 'appended', 'skipped', 'failed')),
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    remote_draft_account_id TEXT NOT NULL DEFAULT '',
    remote_draft_folder TEXT NOT NULL DEFAULT '',
    remote_draft_uidvalidity INTEGER NOT NULL DEFAULT 0,
    remote_draft_uid INTEGER NOT NULL DEFAULT 0,
    remote_draft_message_id TEXT NOT NULL DEFAULT '',
    remote_draft_pending_message_id TEXT NOT NULL DEFAULT '',
    scheduled BOOLEAN NOT NULL DEFAULT FALSE CHECK (scheduled IN (0, 1)),
    calendar_event_state TEXT NOT NULL DEFAULT 'none' CHECK (calendar_event_state IN ('none', 'pending', 'created', 'skipped')),
    calendar_event_ical TEXT NOT NULL DEFAULT '',
    mcp_source_kind TEXT NOT NULL DEFAULT '' CHECK (mcp_source_kind IN ('', 'connection', 'token')),
    mcp_source_id TEXT NOT NULL DEFAULT '',
    mcp_source_label TEXT NOT NULL DEFAULT '',
    UNIQUE (workspace_id, id)
);

INSERT INTO mail_outbox_new (
    id, workspace_id, mail_account_id, draft_id, idempotency_key,
    message_id_header, subject, envelope_from, recipients_json,
    raw_message, draft_json, status, attempts, last_error,
    deliver_at, smtp_accepted_at, sent_copy_state, version,
    created_at, updated_at,
    remote_draft_account_id, remote_draft_folder, remote_draft_uidvalidity,
    remote_draft_uid, remote_draft_message_id, remote_draft_pending_message_id,
    scheduled, calendar_event_state, calendar_event_ical,
    mcp_source_kind, mcp_source_id, mcp_source_label
)
SELECT
    id, workspace_id, mail_account_id, draft_id, idempotency_key,
    message_id_header, subject, envelope_from, recipients_json,
    raw_message, draft_json, status, attempts, last_error,
    deliver_at, smtp_accepted_at, sent_copy_state, version,
    created_at, updated_at,
    remote_draft_account_id, remote_draft_folder, remote_draft_uidvalidity,
    remote_draft_uid, remote_draft_message_id, remote_draft_pending_message_id,
    scheduled, calendar_event_state, calendar_event_ical,
    '', '', ''
FROM mail_outbox;

DROP TRIGGER IF EXISTS record_mail_correspondents_outbox;
DROP TRIGGER IF EXISTS delete_mail_draft_attachments_with_draft;
DROP TRIGGER IF EXISTS delete_mail_draft_attachments_with_outbox;
DROP TRIGGER IF EXISTS delete_mail_draft_attachments_once_sent;

DROP TABLE mail_outbox;
ALTER TABLE mail_outbox_new RENAME TO mail_outbox;

CREATE UNIQUE INDEX idx_mail_outbox_idempotency
    ON mail_outbox (workspace_id, idempotency_key) WHERE idempotency_key != '';
CREATE INDEX idx_mail_outbox_ws_draft ON mail_outbox (workspace_id, draft_id);
CREATE INDEX idx_mail_outbox_account_status ON mail_outbox (mail_account_id, status);
CREATE INDEX idx_mail_outbox_ws_created ON mail_outbox (workspace_id, created_at);
CREATE INDEX idx_mail_outbox_remote_draft
    ON mail_outbox (workspace_id, remote_draft_account_id)
    WHERE status <> 'sent'
      AND (remote_draft_uid > 0 OR remote_draft_message_id <> '' OR remote_draft_pending_message_id <> '');
CREATE INDEX idx_mail_outbox_ws_scheduled
    ON mail_outbox (workspace_id, deliver_at, id)
    WHERE scheduled = 1 AND status = 'queued';
CREATE INDEX idx_mail_outbox_ws_pending_approval
    ON mail_outbox (workspace_id, created_at, id)
    WHERE status = 'pending_approval';

-- Recreate all four mail_outbox triggers verbatim.

-- +goose StatementBegin
CREATE TRIGGER record_mail_correspondents_outbox AFTER UPDATE OF smtp_accepted_at ON mail_outbox
WHEN old.smtp_accepted_at = '' AND new.smtp_accepted_at <> ''
BEGIN
    INSERT INTO mail_correspondents (mail_account_id, workspace_id, address_key, address, name, last_sent_at)
    SELECT new.mail_account_id, new.workspace_id, lower(r.address), r.address, r.name, new.smtp_accepted_at
    FROM (
        SELECT trim(coalesce(json_extract(value, '$.address'), '')) AS address,
            trim(coalesce(json_extract(value, '$.name'), '')) AS name
        FROM json_each(CASE WHEN json_valid(new.draft_json) THEN new.draft_json ELSE '{}' END, '$.to')
        WHERE type = 'object'
        UNION ALL
        SELECT trim(coalesce(json_extract(value, '$.address'), '')), trim(coalesce(json_extract(value, '$.name'), ''))
        FROM json_each(CASE WHEN json_valid(new.draft_json) THEN new.draft_json ELSE '{}' END, '$.cc')
        WHERE type = 'object'
        UNION ALL
        SELECT trim(coalesce(json_extract(value, '$.address'), '')), trim(coalesce(json_extract(value, '$.name'), ''))
        FROM json_each(CASE WHEN json_valid(new.draft_json) THEN new.draft_json ELSE '{}' END, '$.bcc')
        WHERE type = 'object'
    ) r
    WHERE lower(r.address) LIKE '_%@_%' AND r.address NOT GLOB '*[ <>,;"()]*' AND length(r.address) <= 320
    ON CONFLICT (mail_account_id, address_key) DO UPDATE SET
        address = CASE WHEN excluded.last_sent_at >= max(mail_correspondents.last_sent_at, mail_correspondents.last_received_at)
            THEN excluded.address ELSE mail_correspondents.address END,
        name = CASE WHEN excluded.name <> '' AND (mail_correspondents.name = ''
                OR excluded.last_sent_at >= max(mail_correspondents.last_sent_at, mail_correspondents.last_received_at))
            THEN excluded.name ELSE mail_correspondents.name END,
        last_sent_at = max(mail_correspondents.last_sent_at, excluded.last_sent_at);
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER delete_mail_draft_attachments_with_draft AFTER DELETE ON mail_drafts
WHEN NOT EXISTS (
    SELECT 1 FROM mail_outbox o
    WHERE o.workspace_id = OLD.workspace_id AND o.draft_id = OLD.id
      AND o.status <> 'sent' AND o.smtp_accepted_at = ''
)
BEGIN
    DELETE FROM mail_draft_attachments WHERE workspace_id = OLD.workspace_id AND draft_id = OLD.id;
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER delete_mail_draft_attachments_with_outbox AFTER DELETE ON mail_outbox
WHEN NOT EXISTS (
    SELECT 1 FROM mail_drafts d WHERE d.workspace_id = OLD.workspace_id AND d.id = OLD.draft_id
) AND NOT EXISTS (
    SELECT 1 FROM mail_outbox o
    WHERE o.workspace_id = OLD.workspace_id AND o.draft_id = OLD.draft_id
      AND o.status <> 'sent' AND o.smtp_accepted_at = ''
)
BEGIN
    DELETE FROM mail_draft_attachments WHERE workspace_id = OLD.workspace_id AND draft_id = OLD.draft_id;
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER delete_mail_draft_attachments_once_sent
AFTER UPDATE OF status, smtp_accepted_at ON mail_outbox
WHEN (NEW.status = 'sent' OR NEW.smtp_accepted_at <> '')
AND NOT EXISTS (
    SELECT 1 FROM mail_drafts d WHERE d.workspace_id = NEW.workspace_id AND d.id = NEW.draft_id
) AND NOT EXISTS (
    SELECT 1 FROM mail_outbox o
    WHERE o.workspace_id = NEW.workspace_id AND o.draft_id = NEW.draft_id
      AND o.status <> 'sent' AND o.smtp_accepted_at = ''
)
BEGIN
    DELETE FROM mail_draft_attachments WHERE workspace_id = NEW.workspace_id AND draft_id = NEW.draft_id;
END;
-- +goose StatementEnd

-- +goose Down
CREATE TABLE mail_outbox_old (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    mail_account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    draft_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL DEFAULT '',
    message_id_header TEXT NOT NULL,
    subject TEXT NOT NULL DEFAULT '',
    envelope_from TEXT NOT NULL,
    recipients_json TEXT NOT NULL DEFAULT '[]',
    raw_message BLOB NOT NULL,
    draft_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'sent', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT NOT NULL DEFAULT '',
    deliver_at TEXT NOT NULL,
    smtp_accepted_at TEXT NOT NULL DEFAULT '',
    sent_copy_state TEXT NOT NULL DEFAULT 'pending' CHECK (sent_copy_state IN ('pending', 'appended', 'skipped', 'failed')),
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    remote_draft_account_id TEXT NOT NULL DEFAULT '',
    remote_draft_folder TEXT NOT NULL DEFAULT '',
    remote_draft_uidvalidity INTEGER NOT NULL DEFAULT 0,
    remote_draft_uid INTEGER NOT NULL DEFAULT 0,
    remote_draft_message_id TEXT NOT NULL DEFAULT '',
    remote_draft_pending_message_id TEXT NOT NULL DEFAULT '',
    scheduled BOOLEAN NOT NULL DEFAULT FALSE CHECK (scheduled IN (0, 1)),
    calendar_event_state TEXT NOT NULL DEFAULT 'none' CHECK (calendar_event_state IN ('none', 'pending', 'created', 'skipped')),
    calendar_event_ical TEXT NOT NULL DEFAULT '',
    UNIQUE (workspace_id, id)
);

INSERT INTO mail_outbox_old (
    id, workspace_id, mail_account_id, draft_id, idempotency_key,
    message_id_header, subject, envelope_from, recipients_json,
    raw_message, draft_json, status, attempts, last_error,
    deliver_at, smtp_accepted_at, sent_copy_state, version,
    created_at, updated_at,
    remote_draft_account_id, remote_draft_folder, remote_draft_uidvalidity,
    remote_draft_uid, remote_draft_message_id, remote_draft_pending_message_id,
    scheduled, calendar_event_state, calendar_event_ical
)
SELECT
    id, workspace_id, mail_account_id, draft_id, idempotency_key,
    message_id_header, subject, envelope_from, recipients_json,
    raw_message, draft_json, status, attempts, last_error,
    deliver_at, smtp_accepted_at, sent_copy_state, version,
    created_at, updated_at,
    remote_draft_account_id, remote_draft_folder, remote_draft_uidvalidity,
    remote_draft_uid, remote_draft_message_id, remote_draft_pending_message_id,
    scheduled, calendar_event_state, calendar_event_ical
FROM mail_outbox
WHERE status <> 'pending_approval';

DROP TRIGGER IF EXISTS record_mail_correspondents_outbox;
DROP TRIGGER IF EXISTS delete_mail_draft_attachments_with_draft;
DROP TRIGGER IF EXISTS delete_mail_draft_attachments_with_outbox;
DROP TRIGGER IF EXISTS delete_mail_draft_attachments_once_sent;

DROP TABLE mail_outbox;
ALTER TABLE mail_outbox_old RENAME TO mail_outbox;

CREATE UNIQUE INDEX idx_mail_outbox_idempotency
    ON mail_outbox (workspace_id, idempotency_key) WHERE idempotency_key != '';
CREATE INDEX idx_mail_outbox_ws_draft ON mail_outbox (workspace_id, draft_id);
CREATE INDEX idx_mail_outbox_account_status ON mail_outbox (mail_account_id, status);
CREATE INDEX idx_mail_outbox_ws_created ON mail_outbox (workspace_id, created_at);
CREATE INDEX idx_mail_outbox_remote_draft
    ON mail_outbox (workspace_id, remote_draft_account_id)
    WHERE status <> 'sent'
      AND (remote_draft_uid > 0 OR remote_draft_message_id <> '' OR remote_draft_pending_message_id <> '');
CREATE INDEX idx_mail_outbox_ws_scheduled
    ON mail_outbox (workspace_id, deliver_at, id)
    WHERE scheduled = 1 AND status = 'queued';

-- +goose StatementBegin
CREATE TRIGGER record_mail_correspondents_outbox AFTER UPDATE OF smtp_accepted_at ON mail_outbox
WHEN old.smtp_accepted_at = '' AND new.smtp_accepted_at <> ''
BEGIN
    INSERT INTO mail_correspondents (mail_account_id, workspace_id, address_key, address, name, last_sent_at)
    SELECT new.mail_account_id, new.workspace_id, lower(r.address), r.address, r.name, new.smtp_accepted_at
    FROM (
        SELECT trim(coalesce(json_extract(value, '$.address'), '')) AS address,
            trim(coalesce(json_extract(value, '$.name'), '')) AS name
        FROM json_each(CASE WHEN json_valid(new.draft_json) THEN new.draft_json ELSE '{}' END, '$.to')
        WHERE type = 'object'
        UNION ALL
        SELECT trim(coalesce(json_extract(value, '$.address'), '')), trim(coalesce(json_extract(value, '$.name'), ''))
        FROM json_each(CASE WHEN json_valid(new.draft_json) THEN new.draft_json ELSE '{}' END, '$.cc')
        WHERE type = 'object'
        UNION ALL
        SELECT trim(coalesce(json_extract(value, '$.address'), '')), trim(coalesce(json_extract(value, '$.name'), ''))
        FROM json_each(CASE WHEN json_valid(new.draft_json) THEN new.draft_json ELSE '{}' END, '$.bcc')
        WHERE type = 'object'
    ) r
    WHERE lower(r.address) LIKE '_%@_%' AND r.address NOT GLOB '*[ <>,;"()]*' AND length(r.address) <= 320
    ON CONFLICT (mail_account_id, address_key) DO UPDATE SET
        address = CASE WHEN excluded.last_sent_at >= max(mail_correspondents.last_sent_at, mail_correspondents.last_received_at)
            THEN excluded.address ELSE mail_correspondents.address END,
        name = CASE WHEN excluded.name <> '' AND (mail_correspondents.name = ''
                OR excluded.last_sent_at >= max(mail_correspondents.last_sent_at, mail_correspondents.last_received_at))
            THEN excluded.name ELSE mail_correspondents.name END,
        last_sent_at = max(mail_correspondents.last_sent_at, excluded.last_sent_at);
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER delete_mail_draft_attachments_with_draft AFTER DELETE ON mail_drafts
WHEN NOT EXISTS (
    SELECT 1 FROM mail_outbox o
    WHERE o.workspace_id = OLD.workspace_id AND o.draft_id = OLD.id
      AND o.status <> 'sent' AND o.smtp_accepted_at = ''
)
BEGIN
    DELETE FROM mail_draft_attachments WHERE workspace_id = OLD.workspace_id AND draft_id = OLD.id;
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER delete_mail_draft_attachments_with_outbox AFTER DELETE ON mail_outbox
WHEN NOT EXISTS (
    SELECT 1 FROM mail_drafts d WHERE d.workspace_id = OLD.workspace_id AND d.id = OLD.draft_id
) AND NOT EXISTS (
    SELECT 1 FROM mail_outbox o
    WHERE o.workspace_id = OLD.workspace_id AND o.draft_id = OLD.draft_id
      AND o.status <> 'sent' AND o.smtp_accepted_at = ''
)
BEGIN
    DELETE FROM mail_draft_attachments WHERE workspace_id = OLD.workspace_id AND draft_id = OLD.draft_id;
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER delete_mail_draft_attachments_once_sent
AFTER UPDATE OF status, smtp_accepted_at ON mail_outbox
WHEN (NEW.status = 'sent' OR NEW.smtp_accepted_at <> '')
AND NOT EXISTS (
    SELECT 1 FROM mail_drafts d WHERE d.workspace_id = NEW.workspace_id AND d.id = NEW.draft_id
) AND NOT EXISTS (
    SELECT 1 FROM mail_outbox o
    WHERE o.workspace_id = NEW.workspace_id AND o.draft_id = NEW.draft_id
      AND o.status <> 'sent' AND o.smtp_accepted_at = ''
)
BEGIN
    DELETE FROM mail_draft_attachments WHERE workspace_id = NEW.workspace_id AND draft_id = NEW.draft_id;
END;
-- +goose StatementEnd

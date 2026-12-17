-- +goose Up
-- Hybrid DKIM sender verification & per-Mail Account learned inbound auth
-- filter state. Tracks rolling topmost Authentication-Results observations,
-- deduplicated cryptographic DKIM agreements across distinct signing domains,
-- and the promoted trusted authserv-id (0 or 1 per Mail Account).

CREATE TABLE mail_account_auth_filters (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    mail_account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    trusted_authserv_id TEXT NOT NULL DEFAULT '',
    learned_at TEXT NOT NULL DEFAULT '',
    recent_top_authserv_json TEXT NOT NULL DEFAULT '[]',
    candidate_authserv_id TEXT NOT NULL DEFAULT '',
    agreement_count INTEGER NOT NULL DEFAULT 0 CHECK (agreement_count >= 0),
    agreed_domains_json TEXT NOT NULL DEFAULT '[]',
    seen_messages_json TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, mail_account_id)
);

-- +goose Down
DROP TABLE IF EXISTS mail_account_auth_filters;

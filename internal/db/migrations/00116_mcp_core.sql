-- +goose Up
-- Core MCP schema: per-User opt-in flag, MCP Connections, MCP Access Tokens,
-- and OAuth 2.1 / CIMD / DCR table extensions.

ALTER TABLE users ADD COLUMN mcp_enabled INTEGER NOT NULL DEFAULT 0 CHECK (mcp_enabled IN (0, 1));

-- Extend oauth_clients for multi-URI redirect lists, immutable purpose ('api' vs 'mcp'),
-- and CIMD / DCR registration metadata.
ALTER TABLE oauth_clients ADD COLUMN redirect_uris_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE oauth_clients ADD COLUMN purpose TEXT NOT NULL DEFAULT 'api' CHECK (purpose IN ('api', 'mcp'));
ALTER TABLE oauth_clients ADD COLUMN registration_type TEXT NOT NULL DEFAULT 'builtin' CHECK (registration_type IN ('builtin', 'cimd', 'dcr'));
ALTER TABLE oauth_clients ADD COLUMN client_name TEXT NOT NULL DEFAULT '';
ALTER TABLE oauth_clients ADD COLUMN client_uri TEXT NOT NULL DEFAULT '';
ALTER TABLE oauth_clients ADD COLUMN logo_uri TEXT NOT NULL DEFAULT '';
ALTER TABLE oauth_clients ADD COLUMN metadata_origin TEXT NOT NULL DEFAULT '';
ALTER TABLE oauth_clients ADD COLUMN grant_types_json TEXT NOT NULL DEFAULT '["authorization_code","refresh_token"]';
ALTER TABLE oauth_clients ADD COLUMN created_at TEXT NOT NULL DEFAULT '';
ALTER TABLE oauth_clients ADD COLUMN approved_at TEXT;
ALTER TABLE oauth_clients ADD COLUMN last_used_at TEXT;

UPDATE oauth_clients
SET redirect_uris_json = json_array(redirect_uri)
WHERE redirect_uris_json = '[]' AND redirect_uri <> '';

CREATE INDEX idx_oauth_clients_registration_purpose
    ON oauth_clients(registration_type, purpose);

-- +goose StatementBegin
CREATE TRIGGER enforce_oauth_clients_immutable_purpose
BEFORE UPDATE OF purpose ON oauth_clients
WHEN OLD.purpose <> NEW.purpose
BEGIN
    SELECT RAISE(ABORT, 'oauth_clients.purpose is immutable');
END;
-- +goose StatementEnd

-- Rebuild oauth_approvals to drop the FK to oauth_clients(id) so validated
-- CIMD metadata can be snapshotted onto an expiring approval and persisted to
-- oauth_clients only when the User clicks Allow, and to store selected MCP
-- permissions across Step-up / OIDC round-trips.
CREATE TABLE oauth_approvals_new (
    approval_hash TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    redirect_uri TEXT NOT NULL,
    challenge TEXT NOT NULL,
    scopes TEXT NOT NULL,
    state TEXT NOT NULL,
    purpose TEXT NOT NULL DEFAULT 'api' CHECK (purpose IN ('api', 'mcp')),
    resource TEXT NOT NULL DEFAULT '',
    cimd_metadata_json TEXT NOT NULL DEFAULT '',
    selected_permissions_json TEXT NOT NULL DEFAULT '{}',
    allowed_identity_ids_json TEXT NOT NULL DEFAULT '[]',
    display_name TEXT NOT NULL DEFAULT '',
    expires_at TEXT NOT NULL
);

INSERT INTO oauth_approvals_new (
    approval_hash, client_id, session_id, redirect_uri, challenge, scopes, state,
    purpose, resource, cimd_metadata_json, selected_permissions_json,
    allowed_identity_ids_json, display_name, expires_at
)
SELECT
    approval_hash, client_id, session_id, redirect_uri, challenge, scopes, state,
    'api', '', '', '{}', '[]', '', expires_at
FROM oauth_approvals;

DROP TABLE oauth_approvals;
ALTER TABLE oauth_approvals_new RENAME TO oauth_approvals;

CREATE INDEX idx_oauth_approvals_expiry ON oauth_approvals(expires_at);
CREATE INDEX idx_oauth_approvals_session_purpose ON oauth_approvals(session_id, purpose);

-- Extend oauth_auth_codes to carry MCP purpose, RFC 8707 resource binding, and
-- consent-selected permissions from Allow through token exchange.
ALTER TABLE oauth_auth_codes ADD COLUMN purpose TEXT NOT NULL DEFAULT 'api' CHECK (purpose IN ('api', 'mcp'));
ALTER TABLE oauth_auth_codes ADD COLUMN resource TEXT NOT NULL DEFAULT '';
ALTER TABLE oauth_auth_codes ADD COLUMN permissions_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE oauth_auth_codes ADD COLUMN allowed_identity_ids_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE oauth_auth_codes ADD COLUMN display_name TEXT NOT NULL DEFAULT '';

CREATE INDEX idx_oauth_codes_session_purpose ON oauth_auth_codes(session_id, purpose);

-- Rebuild oauth_families (alongside oauth_tokens to satisfy foreign_keys=ON)
-- to add purpose ('api' / 'mcp'), RFC 8707 resource, and nullable session_id
-- so MCP OAuth families are decoupled from browser sessions.
CREATE TABLE oauth_families_new (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES oauth_clients(id),
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id TEXT,
    purpose TEXT NOT NULL DEFAULT 'api' CHECK (purpose IN ('api', 'mcp')),
    resource TEXT NOT NULL DEFAULT '',
    idle_expires_at TEXT NOT NULL,
    absolute_expires_at TEXT NOT NULL
);

INSERT INTO oauth_families_new (
    id, client_id, user_id, session_id, purpose, resource, idle_expires_at, absolute_expires_at
)
SELECT
    id, client_id, user_id, session_id, 'api', '', idle_expires_at, absolute_expires_at
FROM oauth_families;

CREATE TABLE oauth_tokens_new (
    token_hash TEXT PRIMARY KEY,
    family_id TEXT NOT NULL REFERENCES oauth_families_new(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
    scopes TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    rotated_at TEXT,
    retry_envelope TEXT
);

INSERT INTO oauth_tokens_new (
    token_hash, family_id, kind, scopes, expires_at, rotated_at, retry_envelope
)
SELECT
    token_hash, family_id, kind, scopes, expires_at, rotated_at, retry_envelope
FROM oauth_tokens;

DROP TABLE oauth_tokens;
DROP TABLE oauth_families;
ALTER TABLE oauth_families_new RENAME TO oauth_families;
ALTER TABLE oauth_tokens_new RENAME TO oauth_tokens;

CREATE INDEX idx_oauth_families_user ON oauth_families(user_id);
CREATE INDEX idx_oauth_families_session ON oauth_families(session_id);
CREATE INDEX idx_oauth_families_expiry ON oauth_families(idle_expires_at);
CREATE INDEX idx_oauth_families_user_purpose ON oauth_families(user_id, purpose);
CREATE INDEX idx_oauth_families_client ON oauth_families(client_id);

CREATE INDEX idx_oauth_tokens_family ON oauth_tokens(family_id);
CREATE INDEX idx_oauth_tokens_expiry ON oauth_tokens(kind, expires_at);
CREATE INDEX idx_oauth_tokens_rotation ON oauth_tokens(rotated_at) WHERE retry_envelope IS NOT NULL;

CREATE TABLE mcp_connections (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    oauth_family_id TEXT NOT NULL UNIQUE REFERENCES oauth_families(id) ON DELETE CASCADE,
    client_id TEXT NOT NULL REFERENCES oauth_clients(id),
    display_name TEXT NOT NULL,
    redirect_uri TEXT NOT NULL DEFAULT '',
    permissions_json TEXT NOT NULL DEFAULT '{}',
    allowed_identity_ids_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_used_at TEXT,
    max_expires_at TEXT NOT NULL
);

CREATE INDEX idx_mcp_connections_user ON mcp_connections(user_id, created_at DESC, id DESC);
CREATE INDEX idx_mcp_connections_workspace ON mcp_connections(workspace_id, created_at DESC, id DESC);
CREATE INDEX idx_mcp_connections_client ON mcp_connections(client_id);

CREATE TABLE mcp_access_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    prefix TEXT NOT NULL UNIQUE,
    secret_mac BLOB NOT NULL,
    key_id TEXT NOT NULL,
    label TEXT NOT NULL,
    permissions_json TEXT NOT NULL DEFAULT '{}',
    allowed_identity_ids_json TEXT NOT NULL DEFAULT '[]',
    expires_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_used_at TEXT
);

CREATE INDEX idx_mcp_access_tokens_user ON mcp_access_tokens(user_id, created_at DESC, id DESC);
CREATE INDEX idx_mcp_access_tokens_key_id ON mcp_access_tokens(key_id);
CREATE INDEX idx_mcp_access_tokens_expires_at ON mcp_access_tokens(expires_at) WHERE expires_at IS NOT NULL;

-- +goose Down
DROP TABLE IF EXISTS mcp_access_tokens;
DROP TABLE IF EXISTS mcp_connections;

CREATE TABLE oauth_families_old (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES oauth_clients(id),
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    idle_expires_at TEXT NOT NULL,
    absolute_expires_at TEXT NOT NULL
);

INSERT INTO oauth_families_old (id, client_id, user_id, session_id, idle_expires_at, absolute_expires_at)
SELECT id, client_id, user_id, session_id, idle_expires_at, absolute_expires_at
FROM oauth_families
WHERE purpose = 'api' AND session_id IS NOT NULL;

CREATE TABLE oauth_tokens_old (
    token_hash TEXT PRIMARY KEY,
    family_id TEXT NOT NULL REFERENCES oauth_families_old(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
    scopes TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    rotated_at TEXT,
    retry_envelope TEXT
);

INSERT INTO oauth_tokens_old (token_hash, family_id, kind, scopes, expires_at, rotated_at, retry_envelope)
SELECT t.token_hash, t.family_id, t.kind, t.scopes, t.expires_at, t.rotated_at, t.retry_envelope
FROM oauth_tokens t
JOIN oauth_families_old f ON f.id = t.family_id;

DROP TABLE oauth_tokens;
DROP TABLE oauth_families;
ALTER TABLE oauth_families_old RENAME TO oauth_families;
ALTER TABLE oauth_tokens_old RENAME TO oauth_tokens;

CREATE INDEX idx_oauth_families_user ON oauth_families(user_id);
CREATE INDEX idx_oauth_families_session ON oauth_families(session_id);
CREATE INDEX idx_oauth_families_expiry ON oauth_families(idle_expires_at);
CREATE INDEX idx_oauth_tokens_family ON oauth_tokens(family_id);
CREATE INDEX idx_oauth_tokens_expiry ON oauth_tokens(kind, expires_at);
CREATE INDEX idx_oauth_tokens_rotation ON oauth_tokens(rotated_at) WHERE retry_envelope IS NOT NULL;

DROP INDEX IF EXISTS idx_oauth_codes_session_purpose;
DELETE FROM oauth_auth_codes WHERE purpose <> 'api';
ALTER TABLE oauth_auth_codes DROP COLUMN display_name;
ALTER TABLE oauth_auth_codes DROP COLUMN allowed_identity_ids_json;
ALTER TABLE oauth_auth_codes DROP COLUMN permissions_json;
ALTER TABLE oauth_auth_codes DROP COLUMN resource;
ALTER TABLE oauth_auth_codes DROP COLUMN purpose;

CREATE TABLE oauth_approvals_old (
    approval_hash TEXT PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES oauth_clients(id),
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    redirect_uri TEXT NOT NULL,
    challenge TEXT NOT NULL,
    scopes TEXT NOT NULL,
    state TEXT NOT NULL,
    expires_at TEXT NOT NULL
);

INSERT INTO oauth_approvals_old (approval_hash, client_id, session_id, redirect_uri, challenge, scopes, state, expires_at)
SELECT a.approval_hash, a.client_id, a.session_id, a.redirect_uri, a.challenge, a.scopes, a.state, a.expires_at
FROM oauth_approvals a
JOIN oauth_clients c ON c.id = a.client_id
WHERE a.purpose = 'api';

DROP TABLE oauth_approvals;
ALTER TABLE oauth_approvals_old RENAME TO oauth_approvals;
CREATE INDEX idx_oauth_approvals_expiry ON oauth_approvals(expires_at);

DROP TRIGGER IF EXISTS enforce_oauth_clients_immutable_purpose;
DROP INDEX IF EXISTS idx_oauth_clients_registration_purpose;
DELETE FROM oauth_clients WHERE purpose <> 'api';
ALTER TABLE oauth_clients DROP COLUMN last_used_at;
ALTER TABLE oauth_clients DROP COLUMN approved_at;
ALTER TABLE oauth_clients DROP COLUMN created_at;
ALTER TABLE oauth_clients DROP COLUMN grant_types_json;
ALTER TABLE oauth_clients DROP COLUMN metadata_origin;
ALTER TABLE oauth_clients DROP COLUMN logo_uri;
ALTER TABLE oauth_clients DROP COLUMN client_uri;
ALTER TABLE oauth_clients DROP COLUMN client_name;
ALTER TABLE oauth_clients DROP COLUMN registration_type;
ALTER TABLE oauth_clients DROP COLUMN purpose;
ALTER TABLE oauth_clients DROP COLUMN redirect_uris_json;

ALTER TABLE users DROP COLUMN mcp_enabled;

-- +goose Up
-- Mobile OAuth families: make oauth_families idle_expires_at and absolute_expires_at
-- nullable so outpost-mobile families do not expire, add created_at and device/activity
-- metadata, propagate device metadata through oauth_approvals and oauth_auth_codes,
-- preserve oauth_tokens and mcp_connections across the rebuild, and register the dev
-- redirect URI on outpost-mobile.

UPDATE oauth_clients
SET redirect_uris_json = '["com.tumbleweedlabs.outpost:/oauth/callback","com.tumbleweedlabs.outpost.dev:/oauth/callback"]'
WHERE id = 'outpost-mobile';

ALTER TABLE oauth_approvals ADD COLUMN device_name TEXT NOT NULL DEFAULT '';
ALTER TABLE oauth_approvals ADD COLUMN device_platform TEXT NOT NULL DEFAULT '';
ALTER TABLE oauth_approvals ADD COLUMN app_version TEXT NOT NULL DEFAULT '';

ALTER TABLE oauth_auth_codes ADD COLUMN device_name TEXT NOT NULL DEFAULT '';
ALTER TABLE oauth_auth_codes ADD COLUMN device_platform TEXT NOT NULL DEFAULT '';
ALTER TABLE oauth_auth_codes ADD COLUMN app_version TEXT NOT NULL DEFAULT '';

-- Rebuild oauth_families alongside both child tables (oauth_tokens and
-- mcp_connections) so PRAGMA foreign_keys = ON preserves every existing row,
-- foreign-key constraint (ON DELETE CASCADE), and index.
CREATE TABLE oauth_families_new (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES oauth_clients(id),
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id TEXT,
    purpose TEXT NOT NULL DEFAULT 'api' CHECK (purpose IN ('api', 'mcp')),
    resource TEXT NOT NULL DEFAULT '',
    idle_expires_at TEXT,
    absolute_expires_at TEXT,
    created_at TEXT NOT NULL DEFAULT '',
    device_name TEXT NOT NULL DEFAULT '',
    device_platform TEXT NOT NULL DEFAULT '',
    app_version TEXT NOT NULL DEFAULT '',
    last_seen_at TEXT,
    last_client_ip TEXT NOT NULL DEFAULT ''
);

INSERT INTO oauth_families_new (
    id, client_id, user_id, session_id, purpose, resource,
    idle_expires_at, absolute_expires_at,
    created_at, device_name, device_platform, app_version, last_seen_at, last_client_ip
)
SELECT
    f.id, f.client_id, f.user_id, f.session_id, f.purpose, f.resource,
    f.idle_expires_at, f.absolute_expires_at,
    COALESCE(
        (SELECT c.created_at FROM mcp_connections c WHERE c.oauth_family_id = f.id),
        strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')
    ),
    '', '', '',
    (SELECT c.last_used_at FROM mcp_connections c WHERE c.oauth_family_id = f.id),
    ''
FROM oauth_families f;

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

CREATE TABLE mcp_connections_new (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    oauth_family_id TEXT NOT NULL UNIQUE REFERENCES oauth_families_new(id) ON DELETE CASCADE,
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

INSERT INTO mcp_connections_new (
    id, user_id, workspace_id, oauth_family_id, client_id,
    display_name, redirect_uri, permissions_json, allowed_identity_ids_json,
    created_at, updated_at, last_used_at, max_expires_at
)
SELECT
    id, user_id, workspace_id, oauth_family_id, client_id,
    display_name, redirect_uri, permissions_json, allowed_identity_ids_json,
    created_at, updated_at, last_used_at, max_expires_at
FROM mcp_connections;

DROP TABLE mcp_connections;
DROP TABLE oauth_tokens;
DROP TABLE oauth_families;

ALTER TABLE oauth_families_new RENAME TO oauth_families;
ALTER TABLE oauth_tokens_new RENAME TO oauth_tokens;
ALTER TABLE mcp_connections_new RENAME TO mcp_connections;

CREATE INDEX idx_oauth_families_user ON oauth_families(user_id);
CREATE INDEX idx_oauth_families_session ON oauth_families(session_id);
CREATE INDEX idx_oauth_families_expiry ON oauth_families(idle_expires_at) WHERE idle_expires_at IS NOT NULL;
CREATE INDEX idx_oauth_families_user_purpose ON oauth_families(user_id, purpose);
CREATE INDEX idx_oauth_families_client ON oauth_families(client_id);
CREATE INDEX idx_oauth_families_user_created ON oauth_families(user_id, created_at DESC, id DESC);

CREATE INDEX idx_oauth_tokens_family ON oauth_tokens(family_id);
CREATE INDEX idx_oauth_tokens_expiry ON oauth_tokens(kind, expires_at);
CREATE INDEX idx_oauth_tokens_rotation ON oauth_tokens(rotated_at) WHERE retry_envelope IS NOT NULL;

CREATE INDEX idx_mcp_connections_user ON mcp_connections(user_id, created_at DESC, id DESC);
CREATE INDEX idx_mcp_connections_workspace ON mcp_connections(workspace_id, created_at DESC, id DESC);
CREATE INDEX idx_mcp_connections_client ON mcp_connections(client_id);

-- +goose Down
CREATE TABLE oauth_families_old (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES oauth_clients(id),
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id TEXT,
    purpose TEXT NOT NULL DEFAULT 'api' CHECK (purpose IN ('api', 'mcp')),
    resource TEXT NOT NULL DEFAULT '',
    idle_expires_at TEXT NOT NULL,
    absolute_expires_at TEXT NOT NULL
);

INSERT INTO oauth_families_old (
    id, client_id, user_id, session_id, purpose, resource, idle_expires_at, absolute_expires_at
)
SELECT
    id, client_id, user_id, session_id, purpose, resource, idle_expires_at, absolute_expires_at
FROM oauth_families
WHERE idle_expires_at IS NOT NULL AND absolute_expires_at IS NOT NULL;

CREATE TABLE oauth_tokens_old (
    token_hash TEXT PRIMARY KEY,
    family_id TEXT NOT NULL REFERENCES oauth_families_old(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
    scopes TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    rotated_at TEXT,
    retry_envelope TEXT
);

INSERT INTO oauth_tokens_old (
    token_hash, family_id, kind, scopes, expires_at, rotated_at, retry_envelope
)
SELECT
    t.token_hash, t.family_id, t.kind, t.scopes, t.expires_at, t.rotated_at, t.retry_envelope
FROM oauth_tokens t
JOIN oauth_families_old f ON f.id = t.family_id;

CREATE TABLE mcp_connections_old (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    oauth_family_id TEXT NOT NULL UNIQUE REFERENCES oauth_families_old(id) ON DELETE CASCADE,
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

INSERT INTO mcp_connections_old (
    id, user_id, workspace_id, oauth_family_id, client_id,
    display_name, redirect_uri, permissions_json, allowed_identity_ids_json,
    created_at, updated_at, last_used_at, max_expires_at
)
SELECT
    c.id, c.user_id, c.workspace_id, c.oauth_family_id, c.client_id,
    c.display_name, c.redirect_uri, c.permissions_json, c.allowed_identity_ids_json,
    c.created_at, c.updated_at, c.last_used_at, c.max_expires_at
FROM mcp_connections c
JOIN oauth_families_old f ON f.id = c.oauth_family_id;

DROP TABLE mcp_connections;
DROP TABLE oauth_tokens;
DROP TABLE oauth_families;

ALTER TABLE oauth_families_old RENAME TO oauth_families;
ALTER TABLE oauth_tokens_old RENAME TO oauth_tokens;
ALTER TABLE mcp_connections_old RENAME TO mcp_connections;

CREATE INDEX idx_oauth_families_user ON oauth_families(user_id);
CREATE INDEX idx_oauth_families_session ON oauth_families(session_id);
CREATE INDEX idx_oauth_families_expiry ON oauth_families(idle_expires_at);
CREATE INDEX idx_oauth_families_user_purpose ON oauth_families(user_id, purpose);
CREATE INDEX idx_oauth_families_client ON oauth_families(client_id);

CREATE INDEX idx_oauth_tokens_family ON oauth_tokens(family_id);
CREATE INDEX idx_oauth_tokens_expiry ON oauth_tokens(kind, expires_at);
CREATE INDEX idx_oauth_tokens_rotation ON oauth_tokens(rotated_at) WHERE retry_envelope IS NOT NULL;

CREATE INDEX idx_mcp_connections_user ON mcp_connections(user_id, created_at DESC, id DESC);
CREATE INDEX idx_mcp_connections_workspace ON mcp_connections(workspace_id, created_at DESC, id DESC);
CREATE INDEX idx_mcp_connections_client ON mcp_connections(client_id);

ALTER TABLE oauth_auth_codes DROP COLUMN app_version;
ALTER TABLE oauth_auth_codes DROP COLUMN device_platform;
ALTER TABLE oauth_auth_codes DROP COLUMN device_name;

ALTER TABLE oauth_approvals DROP COLUMN app_version;
ALTER TABLE oauth_approvals DROP COLUMN device_platform;
ALTER TABLE oauth_approvals DROP COLUMN device_name;

UPDATE oauth_clients
SET redirect_uris_json = '["com.tumbleweedlabs.outpost:/oauth/callback"]'
WHERE id = 'outpost-mobile';

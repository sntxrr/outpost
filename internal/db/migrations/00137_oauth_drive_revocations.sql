-- +goose Up
-- 90-day Outpost Drive revocation notices (ADR-0039).
-- Intentionally has zero foreign keys so Admin DeleteAccount and offline
-- break-glass CLI commands never cascade-delete revocation rows.
CREATE TABLE oauth_drive_revocations (
    family_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    token_lookup_hash TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('wipe', 'lock')),
    listed INTEGER NOT NULL DEFAULT 1 CHECK (listed IN (0, 1)),
    device_name TEXT NOT NULL DEFAULT '',
    device_platform TEXT NOT NULL DEFAULT '',
    app_version TEXT NOT NULL DEFAULT '',
    last_seen_at TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE INDEX idx_oauth_drive_revocations_lookup
    ON oauth_drive_revocations(token_lookup_hash);
CREATE INDEX idx_oauth_drive_revocations_user_listed
    ON oauth_drive_revocations(user_id, listed, action, created_at DESC, family_id DESC);
CREATE INDEX idx_oauth_drive_revocations_created
    ON oauth_drive_revocations(created_at);

-- Companion lookup table mapping every revoked refresh token of a Drive family
-- (active and rotated retry-grace tokens) to its oauth_drive_revocations row.
-- Also has zero foreign keys and is pruned alongside oauth_drive_revocations.
CREATE TABLE oauth_drive_revocation_tokens (
    token_lookup_hash TEXT PRIMARY KEY,
    family_id TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX idx_oauth_drive_revocation_tokens_family
    ON oauth_drive_revocation_tokens(family_id);
CREATE INDEX idx_oauth_drive_revocation_tokens_created
    ON oauth_drive_revocation_tokens(created_at);

-- +goose Down
DROP TABLE IF EXISTS oauth_drive_revocation_tokens;
DROP TABLE IF EXISTS oauth_drive_revocations;

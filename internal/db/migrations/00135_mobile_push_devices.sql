-- +goose Up
CREATE TABLE mobile_push_devices (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    oauth_family_id TEXT NOT NULL REFERENCES oauth_families(id) ON DELETE CASCADE,
    platform TEXT NOT NULL CHECK (platform IN ('ios', 'android')),
    app_id TEXT NOT NULL,
    apns_environment TEXT NOT NULL DEFAULT '' CHECK (
        (platform = 'android' AND apns_environment = '') OR
        (platform = 'ios' AND apns_environment IN ('production', 'development'))
    ),
    device_label TEXT NOT NULL,
    token_cipher TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    device_public_key_alg TEXT NOT NULL,
    device_public_key TEXT NOT NULL,
    key_counter INTEGER NOT NULL CHECK (key_counter >= 1),
    registration_state TEXT NOT NULL CHECK (registration_state IN ('pending', 'active', 'needs_reregister')),
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    os_notifications_enabled INTEGER NOT NULL DEFAULT 1 CHECK (os_notifications_enabled IN (0, 1)),
    timezone TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    last_seen_at TEXT,
    last_push_at TEXT,
    last_sweep_push_at TEXT,
    UNIQUE(workspace_id, oauth_family_id)
);

CREATE INDEX idx_mobile_push_devices_workspace
    ON mobile_push_devices(workspace_id, created_at DESC, id DESC);
CREATE INDEX idx_mobile_push_devices_user
    ON mobile_push_devices(user_id);
CREATE INDEX idx_mobile_push_devices_family
    ON mobile_push_devices(oauth_family_id);
CREATE INDEX idx_mobile_push_devices_active
    ON mobile_push_devices(workspace_id, registration_state, enabled, os_notifications_enabled);

CREATE TABLE mobile_push_unregister_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    platform TEXT NOT NULL CHECK (platform IN ('ios', 'android')),
    token_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX idx_mobile_push_unregister_outbox_token
    ON mobile_push_unregister_outbox(platform, token_hash);

-- +goose StatementBegin
CREATE TRIGGER enqueue_mobile_push_unregister_on_delete
AFTER DELETE ON mobile_push_devices
BEGIN
    INSERT INTO mobile_push_unregister_outbox (platform, token_hash, created_at)
    VALUES (OLD.platform, OLD.token_hash, strftime('%Y-%m-%dT%H:%M:%f000Z', 'now'));
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER enqueue_mobile_push_unregister_on_token_change
AFTER UPDATE OF token_hash, platform ON mobile_push_devices
WHEN OLD.token_hash <> NEW.token_hash OR OLD.platform <> NEW.platform
BEGIN
    INSERT INTO mobile_push_unregister_outbox (platform, token_hash, created_at)
    VALUES (OLD.platform, OLD.token_hash, strftime('%Y-%m-%dT%H:%M:%f000Z', 'now'));
END;
-- +goose StatementEnd

-- +goose Down
DROP TRIGGER IF EXISTS enqueue_mobile_push_unregister_on_token_change;
DROP TRIGGER IF EXISTS enqueue_mobile_push_unregister_on_delete;
DROP INDEX IF EXISTS idx_mobile_push_unregister_outbox_token;
DROP TABLE IF EXISTS mobile_push_unregister_outbox;
DROP INDEX IF EXISTS idx_mobile_push_devices_active;
DROP INDEX IF EXISTS idx_mobile_push_devices_family;
DROP INDEX IF EXISTS idx_mobile_push_devices_user;
DROP INDEX IF EXISTS idx_mobile_push_devices_workspace;
DROP TABLE IF EXISTS mobile_push_devices;

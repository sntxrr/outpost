-- +goose Up
-- Seed built-in public PKCE loopback OAuth client for Outpost Drive (ADR-0039).
-- Leaves outpost-desktop untouched for the future full 6-App desktop app.
INSERT OR IGNORE INTO oauth_clients (
    id, redirect_uri, loopback, redirect_uris_json, purpose, registration_type, client_name
) VALUES (
    'outpost-drive',
    'http://127.0.0.1/oauth/callback',
    1,
    '["http://127.0.0.1/oauth/callback","http://[::1]/oauth/callback"]',
    'api',
    'builtin',
    'Outpost Drive'
);

-- +goose Down
DELETE FROM oauth_families WHERE client_id = 'outpost-drive';
DELETE FROM oauth_auth_codes WHERE client_id = 'outpost-drive';
DELETE FROM oauth_approvals WHERE client_id = 'outpost-drive';
DELETE FROM oauth_clients WHERE id = 'outpost-drive';

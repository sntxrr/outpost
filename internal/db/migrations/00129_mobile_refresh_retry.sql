-- +goose Up
-- Mobile refresh retry: bind rotated refresh tokens to a hashed attempt_id and
-- link successor access/refresh tokens back to their parent refresh token hash
-- for atomic first-use invalidation of the 72-hour retry envelope.
ALTER TABLE oauth_tokens ADD COLUMN retry_attempt_id TEXT;
ALTER TABLE oauth_tokens ADD COLUMN parent_refresh_hash TEXT;

-- +goose Down
ALTER TABLE oauth_tokens DROP COLUMN parent_refresh_hash;
ALTER TABLE oauth_tokens DROP COLUMN retry_attempt_id;

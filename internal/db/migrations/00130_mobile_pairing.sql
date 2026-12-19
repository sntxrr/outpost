-- +goose Up
CREATE TABLE mobile_pairing_codes (
    id              TEXT PRIMARY KEY,
    user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    workspace_id    TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    auth_generation INTEGER NOT NULL,
    code_hash       TEXT NOT NULL UNIQUE,
    created_at      TEXT NOT NULL,
    expires_at      TEXT NOT NULL
);

CREATE INDEX idx_mobile_pairing_codes_user ON mobile_pairing_codes(user_id);
CREATE INDEX idx_mobile_pairing_codes_session ON mobile_pairing_codes(session_id);
CREATE INDEX idx_mobile_pairing_codes_expires ON mobile_pairing_codes(expires_at);

-- +goose Down
DROP TABLE IF EXISTS mobile_pairing_codes;

//! Typed error definitions for `outpost-drive-core`.

use std::path::PathBuf;
use thiserror::Error;

/// Convenience result alias for `outpost-drive-core`.
pub type Result<T> = std::result::Result<T, DriveError>;

/// Errors surfaced across Outpost Drive configuration, TLS, keystore, HTTP, and OAuth flows.
#[derive(Debug, Error)]
pub enum DriveError {
    /// Instance URL failed validation or violated HTTPS-only transport policy.
    #[error("invalid Instance URL: {0}")]
    InvalidInstanceUrl(String),

    /// Invalid client configuration or unsupported option.
    #[error("invalid configuration: {0}")]
    InvalidConfig(String),

    /// TLS certificate loading or verifier construction error.
    #[error("TLS configuration error: {0}")]
    TlsConfig(String),

    /// OS keyring is unavailable and `--allow-file-keystore` was not explicitly enabled.
    #[error("OS keyring is unavailable ({detail}); pass --allow-file-keystore with an off-file wrapping key (systemd-creds or passphrase) to use an encrypted file keystore")]
    KeystoreUnavailable { detail: String },

    /// File keystore configuration violated an off-file key or permission invariant.
    #[error("invalid file keystore configuration: {0}")]
    KeystoreInvalidConfig(String),

    /// Keystore I/O or backend operation failed.
    #[error("keystore operation failed: {0}")]
    KeystoreIo(String),

    /// Encrypted file keystore failed authentication or decryption (wrong key/passphrase or tampered file).
    #[error("failed to decrypt file keystore: {0}")]
    KeystoreDecryptionFailed(String),

    /// Server rejected the client with HTTP `426 Upgrade Required` (`app_too_old`).
    /// Callers MUST NOT wipe local credentials, caches, or Pending Changes on this error.
    #[error("Outpost Drive protocol revision is too old (server requires revision >= {min_revision}): {message}")]
    ProtocolTooOld { min_revision: u32, message: String },

    /// OAuth callback returned a mismatched `state` nonce.
    #[error("OAuth callback state mismatch")]
    OAuthStateMismatch,

    /// OAuth callback returned an `iss` parameter that did not match the Instance URL (RFC 9207).
    #[error("OAuth callback issuer mismatch: expected {expected}, got {actual}")]
    OAuthIssuerMismatch { expected: String, actual: String },

    /// User denied the OAuth consent prompt.
    #[error("OAuth authorization was denied by the user")]
    OAuthDenied,

    /// OAuth endpoint or callback returned an error code.
    #[error("OAuth error ({error}): {description}")]
    OAuthError { error: String, description: String },

    /// OAuth token refresh failed with HTTP `400 invalid_grant`, optionally carrying
    /// a server-confirmed Outpost Drive `revocation_action` (`"wipe"` or `"lock"`).
    #[error("OAuth invalid_grant ({description})")]
    OAuthInvalidGrant {
        description: String,
        revocation_action: Option<crate::protocol::RevocationAction>,
    },

    /// `GET /api/v1/sync/changes` returned HTTP `410 Gone` (`sync_cursor_expired`),
    /// indicating the client cursor predates the retained change-log horizon.
    #[error(
        "sync cursor expired (pruned_before_seq={pruned_before_seq}, latest_seq={latest_seq})"
    )]
    SyncCursorExpired {
        pruned_before_seq: i64,
        latest_seq: i64,
    },

    /// Local SQLite database operation failed.
    #[error("storage database error: {0}")]
    StorageDb(String),

    /// Durable SQLite database has a newer forward-only schema version than this
    /// binary supports; refuse to open rather than discarding user data.
    #[error("durable storage schema version {found} is newer than supported version {supported}; please update Outpost Drive")]
    StorageSchemaTooNew { found: u32, supported: u32 },

    /// Server-Sent Events stream decoding or connection failure.
    #[error("SSE stream error: {0}")]
    Sse(String),

    /// Account is locked following a `lock` revocation and must be re-authenticated
    /// by the same User before sync can resume.
    #[error("account is locked pending re-sign-in{}", reason.as_deref().map(|r| format!(" ({r})")).unwrap_or_default())]
    AccountLocked { reason: Option<String> },

    /// Content store has been revoked (locked or wiped) and refuses new offline writes.
    #[error("content store is revoked and no longer accepts writes")]
    ContentStoreRevoked,

    /// Requested Drive item does not exist locally or on the server.
    #[error("Drive item not found: {item_id}")]
    ItemNotFound { item_id: String },

    /// Requested Drive `Share Link` does not exist or is no longer accessible.
    #[error("Share Link not found: {share_id}")]
    ShareLinkNotFound { share_id: String },

    /// Instance Admin has paused `Share Link` creation (`403 sharing_paused`).
    #[error("sharing is currently paused by an Instance Admin: {message}")]
    SharingPaused { message: String },

    /// Conditional `If-Match` / `ETag` check failed (HTTP `412 Precondition Failed`).
    #[error(
        "remote Drive item {item_id} changed during read (412 precondition failed): {message}"
    )]
    PreconditionFailed { item_id: String, message: String },

    /// Drive write mutation hit HTTP `412 Precondition Failed` (`version_conflict`).
    #[error("Drive version conflict: {message}")]
    VersionConflict {
        item_id: Option<String>,
        existing_name: Option<String>,
        current_etag: Option<String>,
        updated_at: Option<String>,
        message: String,
    },

    /// Drive write mutation hit HTTP `409 Conflict` (`already_exists`).
    #[error("Drive name collision: {message}")]
    NameConflict {
        existing_name: Option<String>,
        current_etag: Option<String>,
        updated_at: Option<String>,
        message: String,
    },

    /// `tus` v1.0 `PATCH /api/v1/uploads/{id}` returned `409 upload_offset_mismatch`.
    #[error("tus upload {upload_id} offset mismatch (server offset is {server_offset})")]
    TusOffsetMismatch {
        upload_id: String,
        server_offset: u64,
    },

    /// S3 Workspace already has an active storage mutation job (`409 storage_job_conflict`).
    #[error("Drive storage job is currently active: {message}")]
    StorageBusy { message: String },

    /// Asynchronous S3 Drive job ended in `failed` or `cancelled`.
    #[error("Drive job {job_id} ended with status {status}{}", last_error.as_deref().map(|e| format!(": {e}")).unwrap_or_default())]
    DriveJobFailed {
        job_id: String,
        status: String,
        last_error: Option<String>,
    },

    /// Referenced durable conflict record does not exist.
    #[error("Drive conflict not found: {conflict_id}")]
    ConflictNotFound { conflict_id: String },

    /// HTTP `416 Range Not Satisfiable` during a block Range download.
    #[error("requested byte range is not satisfiable for Drive item {item_id}")]
    RangeNotSatisfiable {
        item_id: String,
        total_size: Option<u64>,
    },

    /// Requested file range is not available locally while offline.
    #[error("Drive item {item_id} is not available locally while offline")]
    OfflineContentUnavailable { item_id: String },

    /// Per-item or per-folder `Free Up Space` refused because unsent `Pending Changes`
    /// or unresolved conflicts exist on the item or its subtree.
    #[error("cannot free up space for {item_id}: {pending_changes} unsent Pending Changes and {conflicts} unresolved conflicts exist")]
    FreeUpSpaceBlocked {
        item_id: String,
        pending_changes: usize,
        conflicts: usize,
    },

    /// Loopback callback listener failed or timed out waiting for browser redirect.
    #[error("OAuth callback failed: {0}")]
    OAuthCallback(String),

    /// Underlying HTTP transport error (including TLS handshake failures).
    #[error("HTTP request failed: {0}")]
    HttpTransport(#[from] reqwest::Error),

    /// Server returned a non-success HTTP status other than `426 app_too_old`.
    #[error("HTTP {status} ({code}): {message}")]
    ApiError {
        status: u16,
        code: String,
        message: String,
    },

    /// Failed to decode a JSON response from the server.
    #[error("invalid server response: {0}")]
    InvalidResponse(String),

    /// Local filesystem I/O error.
    #[error("I/O error at {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
}

impl DriveError {
    /// Returns `true` when this error is a compatibility refusal (`426 app_too_old`)
    /// that must preserve all local credentials, caches, and unsent `Pending Changes`.
    pub fn is_protocol_too_old(&self) -> bool {
        matches!(self, Self::ProtocolTooOld { .. })
    }
}

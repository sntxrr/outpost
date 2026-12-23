//! Typed errors for `outpost-drive-ipc`.

use std::path::PathBuf;

use thiserror::Error;

/// Result alias for `outpost-drive-ipc`.
pub type Result<T> = std::result::Result<T, IpcError>;

/// Errors produced by IPC socket setup, NDJSON framing, server dispatch, or clients.
#[derive(Debug, Error)]
pub enum IpcError {
    #[error("IPC runtime directory cannot be resolved: {0}")]
    RuntimeDirUnavailable(String),

    #[error("insecure permissions or ownership on {path}: {reason}")]
    InsecurePath { path: PathBuf, reason: String },

    #[error("IPC socket {path} is already served by another running daemon")]
    SocketInUse { path: PathBuf },

    #[error("IPC frame exceeded maximum size ({max_bytes} bytes)")]
    FrameTooLarge { max_bytes: usize },

    #[error("invalid IPC request: {0}")]
    InvalidRequest(String),

    #[error("unsupported IPC protocol version {found} (supported: {supported})")]
    UnsupportedVersion { found: u32, supported: u32 },

    #[error("IPC remote error ({code}): {message}")]
    Remote { code: String, message: String },

    #[error("IPC connection closed unexpectedly")]
    Disconnected,

    #[error("IPC operation timed out")]
    Timeout,

    #[error("IPC I/O error at {path:?}: {source}")]
    Io {
        path: Option<PathBuf>,
        #[source]
        source: std::io::Error,
    },

    #[error("IPC JSON serialization error: {0}")]
    Json(#[from] serde_json::Error),
}

impl IpcError {
    /// Returns a stable machine-readable error code for wire responses.
    pub fn wire_code(&self) -> &str {
        match self {
            Self::RuntimeDirUnavailable(_) => "runtime_dir_unavailable",
            Self::InsecurePath { .. } => "insecure_path",
            Self::SocketInUse { .. } => "socket_in_use",
            Self::FrameTooLarge { .. } => "frame_too_large",
            Self::InvalidRequest(_) => "invalid_request",
            Self::UnsupportedVersion { .. } => "unsupported_version",
            Self::Remote { code, .. } => code.as_str(),
            Self::Disconnected => "disconnected",
            Self::Timeout => "timeout",
            Self::Io { .. } => "io_error",
            Self::Json(_) => "invalid_json",
        }
    }

    /// Returns the human-readable error message for wire responses (avoiding
    /// double-wrapping when returning a structured `Remote` error from a handler).
    pub fn wire_message(&self) -> String {
        match self {
            Self::Remote { message, .. } => message.clone(),
            other => other.to_string(),
        }
    }
}

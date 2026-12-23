//! Typed errors for the Outpost Drive Offline Manager Tauri backend.

use std::path::PathBuf;

use thiserror::Error;

/// Convenience result alias for Offline Manager operations.
pub type Result<T> = std::result::Result<T, UiError>;

/// Errors surfaced to the Offline Manager UI or startup lifecycle.
#[derive(Debug, Error)]
pub enum UiError {
    #[error("Outpost Drive daemon is unreachable at {socket_path}: {message}")]
    DaemonUnreachable {
        socket_path: PathBuf,
        message: String,
    },

    #[error("daemon IPC error: {0}")]
    Ipc(#[from] outpost_drive_ipc::IpcError),

    #[error("invalid path: {0}")]
    InvalidPath(String),

    #[error("invalid configuration: {0}")]
    InvalidConfig(String),

    #[error("conflict not found: {0}")]
    ConflictNotFound(String),

    #[error("command failed: {0}")]
    CommandFailed(String),

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

impl UiError {
    /// Converts into a user-safe message string suitable for Tauri command rejections.
    pub fn into_command_error(self) -> String {
        self.to_string()
    }
}

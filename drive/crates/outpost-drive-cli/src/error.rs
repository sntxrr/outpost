//! Errors for `outpost-drive-cli` and the Outpost Drive daemon.

use std::path::PathBuf;

use thiserror::Error;

/// Result alias for `outpost-drive-cli`.
pub type Result<T> = std::result::Result<T, CliError>;

/// Structured CLI and daemon runtime errors.
#[derive(Debug, Error)]
pub enum CliError {
    #[error("another outpost-drive daemon instance is already running (lock held at {path})")]
    AlreadyRunning { path: PathBuf },

    #[error("configuration error: {0}")]
    Config(String),

    #[error("daemon is not running or unreachable at {socket_path}: {message}")]
    DaemonUnreachable {
        socket_path: PathBuf,
        message: String,
    },

    #[error("Offline Manager UI could not be launched: {0}")]
    UiLaunchFailed(String),

    #[error("I/O error at {path:?}: {source}")]
    Io {
        path: Option<PathBuf>,
        #[source]
        source: std::io::Error,
    },

    #[error(transparent)]
    Core(#[from] outpost_drive_core::DriveError),

    #[error(transparent)]
    Fuse(#[from] outpost_drive_fuse::FuseError),

    #[error(transparent)]
    Ipc(#[from] outpost_drive_ipc::IpcError),

    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
}

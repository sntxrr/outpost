//! Typed error definitions for `outpost-drive-fuse`.

use std::path::PathBuf;
use thiserror::Error;

/// Convenience result alias for `outpost-drive-fuse`.
pub type Result<T> = std::result::Result<T, FuseError>;

/// Errors returned by FUSE mount lifecycle, stale-mount recovery, and sleep hooks.
#[derive(Debug, Error)]
pub enum FuseError {
    /// Underlying core storage, sync, content, or offline-write error.
    #[error(transparent)]
    Core(#[from] outpost_drive_core::DriveError),

    /// Mountpoint is already occupied by an active, healthy FUSE mount.
    #[error("mountpoint {path} already has an active mount")]
    AlreadyMounted { path: PathBuf },

    /// Failed to unmount or clean up a stale FUSE mountpoint.
    #[error("failed to clean up stale mount at {path}: {detail}")]
    StaleCleanupFailed { path: PathBuf, detail: String },

    /// FUSE mount or session startup failed.
    #[error("failed to mount Outpost Drive at {path}: {source}")]
    MountFailed {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },

    /// Timed out waiting for the mountpoint to appear in `/proc/self/mountinfo`.
    #[error("timed out waiting for FUSE mount at {path} to become ready")]
    MountReadyTimeout { path: PathBuf },

    /// Local filesystem I/O error.
    #[error("I/O error at {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },

    /// Invalid or unsupported thumbnail image payload.
    #[error("invalid thumbnail image: {detail}")]
    InvalidThumbnail { detail: String },

    /// Invalid configuration or path.
    #[error("invalid configuration: {detail}")]
    InvalidConfig { detail: String },

    /// Operation is only supported on Linux.
    #[error("FUSE3 mount is only supported on Linux")]
    UnsupportedPlatform,
}

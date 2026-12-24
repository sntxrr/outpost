//! Errors and predictable exit codes for `outpost-drive-cli` and the Outpost Drive daemon.

use std::path::PathBuf;
use std::process::ExitCode;

use outpost_drive_core::DriveError;
use outpost_drive_ipc::IpcError;
use thiserror::Error;

/// Result alias for `outpost-drive-cli`.
pub type Result<T> = std::result::Result<T, CliError>;

/// Predictable CLI exit codes (Ticket #1296 / ADR-0039).
pub mod exit_codes {
    pub const SUCCESS: u8 = 0;
    pub const GENERAL_ERROR: u8 = 1;
    pub const INVALID_USAGE: u8 = 2;
    pub const DAEMON_UNREACHABLE: u8 = 3;
    pub const BLOCKED_BY_GUARD: u8 = 4;
    pub const AUTH_REQUIRED: u8 = 5;
    pub const NOT_FOUND: u8 = 6;
    pub const PROTOCOL_INCOMPATIBLE: u8 = 7;
}

/// Structured CLI and daemon runtime errors.
#[derive(Debug, Error)]
pub enum CliError {
    #[error("another outpost-drive daemon instance is already running (lock held at {path})")]
    AlreadyRunning { path: PathBuf },

    #[error("configuration error: {0}")]
    Config(String),

    #[error("invalid argument: {0}")]
    InvalidArgument(String),

    #[error("daemon is not running or unreachable at {socket_path}: {message}")]
    DaemonUnreachable {
        socket_path: PathBuf,
        message: String,
    },

    #[error("{0}")]
    BlockedByGuard(String),

    #[error("{0}")]
    NotSignedIn(String),

    #[error("{0}")]
    NotFound(String),

    #[error("{0}")]
    ProtocolIncompatible(String),

    #[error("Offline Manager UI could not be launched: {0}")]
    UiLaunchFailed(String),

    #[error("I/O error at {path:?}: {source}")]
    Io {
        path: Option<PathBuf>,
        #[source]
        source: std::io::Error,
    },

    #[error(transparent)]
    Core(#[from] DriveError),

    #[error(transparent)]
    Fuse(#[from] outpost_drive_fuse::FuseError),

    #[error(transparent)]
    Ipc(#[from] IpcError),

    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
}

impl CliError {
    /// Returns the stable machine-readable error code for JSON error output.
    pub fn code(&self) -> &str {
        match self {
            Self::AlreadyRunning { .. } => "already_running",
            Self::Config(_) => "config_error",
            Self::InvalidArgument(_) => "invalid_argument",
            Self::DaemonUnreachable { .. } => "daemon_unreachable",
            Self::BlockedByGuard(_) => "blocked_by_guard",
            Self::NotSignedIn(_) => "not_signed_in",
            Self::NotFound(_) => "not_found",
            Self::ProtocolIncompatible(_) => "protocol_incompatible",
            Self::UiLaunchFailed(_) => "ui_launch_failed",
            Self::Io { .. } => "io_error",
            Self::Core(err) => match err {
                DriveError::ProtocolTooOld { .. } => "protocol_too_old",
                DriveError::FreeUpSpaceBlocked { .. } => "blocked_by_pending_changes",
                DriveError::ItemNotFound { .. }
                | DriveError::ConflictNotFound { .. }
                | DriveError::ShareLinkNotFound { .. } => "not_found",
                DriveError::AccountLocked { .. } => "account_locked",
                DriveError::KeystoreUnavailable { .. }
                | DriveError::KeystoreInvalidConfig(_)
                | DriveError::KeystoreDecryptionFailed(_) => "keystore_error",
                DriveError::InvalidInstanceUrl(_) | DriveError::InvalidConfig(_) => {
                    "invalid_argument"
                }
                _ => "core_error",
            },
            Self::Fuse(_) => "fuse_error",
            Self::Ipc(IpcError::Remote { code, .. }) => code.as_str(),
            Self::Ipc(_) => "ipc_error",
            Self::Json(_) => "json_error",
        }
    }

    /// Maps this error to a predictable process exit code.
    pub fn exit_code_u8(&self) -> u8 {
        match self {
            Self::InvalidArgument(_) => exit_codes::INVALID_USAGE,
            Self::DaemonUnreachable { .. } => exit_codes::DAEMON_UNREACHABLE,
            Self::BlockedByGuard(_) => exit_codes::BLOCKED_BY_GUARD,
            Self::NotSignedIn(_) => exit_codes::AUTH_REQUIRED,
            Self::NotFound(_) => exit_codes::NOT_FOUND,
            Self::ProtocolIncompatible(_) => exit_codes::PROTOCOL_INCOMPATIBLE,
            Self::Core(err) => match err {
                DriveError::InvalidInstanceUrl(_) | DriveError::InvalidConfig(_) => {
                    exit_codes::INVALID_USAGE
                }
                DriveError::FreeUpSpaceBlocked { .. } => exit_codes::BLOCKED_BY_GUARD,
                DriveError::AccountLocked { .. }
                | DriveError::OAuthDenied
                | DriveError::OAuthError { .. }
                | DriveError::OAuthInvalidGrant { .. } => exit_codes::AUTH_REQUIRED,
                DriveError::ItemNotFound { .. }
                | DriveError::ConflictNotFound { .. }
                | DriveError::ShareLinkNotFound { .. } => exit_codes::NOT_FOUND,
                DriveError::ProtocolTooOld { .. } => exit_codes::PROTOCOL_INCOMPATIBLE,
                _ => exit_codes::GENERAL_ERROR,
            },
            Self::Ipc(IpcError::Remote { code, .. }) => match code.as_str() {
                "invalid_request" | "invalid_argument" => exit_codes::INVALID_USAGE,
                "blocked_by_pending_changes" | "unsaved_changes" => exit_codes::BLOCKED_BY_GUARD,
                "not_signed_in" | "account_locked" | "auth_required" => exit_codes::AUTH_REQUIRED,
                "not_found" => exit_codes::NOT_FOUND,
                "protocol_too_old" | "protocol_incompatible" => exit_codes::PROTOCOL_INCOMPATIBLE,
                _ => exit_codes::GENERAL_ERROR,
            },
            Self::Config(_)
            | Self::AlreadyRunning { .. }
            | Self::UiLaunchFailed(_)
            | Self::Io { .. }
            | Self::Fuse(_)
            | Self::Ipc(_)
            | Self::Json(_) => exit_codes::GENERAL_ERROR,
        }
    }

    /// Converts to [`ExitCode`].
    pub fn exit_code(&self) -> ExitCode {
        ExitCode::from(self.exit_code_u8())
    }
}

//! Shared Outpost Drive core library (ADR-0039).
//!
//! Provides configuration and URL transport policy (`config`), OS-root + custom
//! PEM CA TLS verification (`tls`), protocol compatibility evaluation (`protocol`),
//! credential storage (`keystore`), backup-excluded two-tier SQLite storage (`storage`),
//! decoupled `ContentStore` / `OsSyncAdapter` seams (`adapter`), the protocol-aware
//! Drive HTTP client (`http`), Server-Sent Events streaming (`sse`), OAuth 2.0 PKCE
//! loopback authentication (`auth`), recursive/delta/SSE tree sync (`sync`), and
//! signed lock-vs-wipe revocation handling (`revocation`).

pub mod adapter;
pub mod auth;
pub mod config;
pub mod content;
pub mod error;
pub mod http;
pub mod ignore;
pub mod keystore;
pub mod offline;
pub mod protocol;
pub mod revocation;
pub mod shares;
pub mod sse;
pub mod storage;
pub mod sync;
pub mod tls;
pub mod updates;

pub use error::{DriveError, Result};
pub use protocol::{
    ProtocolCompatibility, RevocationAction, CODE_SYNC_CURSOR_EXPIRED, DEFAULT_DRIVE_SCOPES,
    DRIVE_PROTOCOL_REVISION, HEADER_DRIVE_PROTOCOL, HEADER_LATEST_SEQ, OAUTH_CLIENT_ID,
    PARAM_DRIVE_PROTOCOL,
};
pub use revocation::{reconcile_accounts_on_sign_in, SignInReconciliation};
pub use shares::{
    CreateShareLinkRequest, ListShareLinksOptions, ShareLink, ShareLinkLifecycle, ShareLinkStatus,
    ShareLinksClient, ShareLinksPage, UpdateShareLinkRequest,
};
pub use updates::{
    CompatibilityState, CompatibilityStatus, DriveVersion, FileUpdateStateStore,
    InMemoryUpdateStateStore, MissingCapabilityNotice, NoticeSeverity, SystemUpdateClock,
    UpdateAndCompatibilityStatus, UpdateCheckContext, UpdateCheckGate, UpdateCheckState,
    UpdateChecker, UpdateCheckerConfig, UpdateClock, UpdateStateStore, UpdateStatus,
    UpdateStatusKind,
};

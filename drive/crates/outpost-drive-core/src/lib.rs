//! Shared Outpost Drive core library (ADR-0039).
//!
//! Provides configuration and URL transport policy (`config`), OS-root + custom
//! PEM CA TLS verification (`tls`), protocol compatibility evaluation (`protocol`),
//! credential storage (`keystore`), the protocol-aware Drive HTTP client (`http`),
//! and OAuth 2.0 PKCE loopback authentication (`auth`).

pub mod adapter;
pub mod auth;
pub mod config;
pub mod error;
pub mod http;
pub mod keystore;
pub mod protocol;
pub mod revocation;
pub mod sse;
pub mod storage;
pub mod sync;
pub mod tls;

pub use error::{DriveError, Result};
pub use protocol::{
    ProtocolCompatibility, RevocationAction, CODE_SYNC_CURSOR_EXPIRED, DEFAULT_DRIVE_SCOPES,
    DRIVE_PROTOCOL_REVISION, HEADER_DRIVE_PROTOCOL, HEADER_LATEST_SEQ, OAUTH_CLIENT_ID,
    PARAM_DRIVE_PROTOCOL,
};

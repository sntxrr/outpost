//! Outpost Drive client-server protocol constants and compatibility policy (ADR-0039).

use serde::{Deserialize, Serialize};

/// First-party public PKCE OAuth client identifier for Outpost Drive.
pub const OAUTH_CLIENT_ID: &str = "outpost-drive";

/// Current integer Outpost Drive protocol revision implemented by this client.
pub const DRIVE_PROTOCOL_REVISION: u32 = 1;

/// HTTP header sent on every Outpost Drive API and OAuth token request.
pub const HEADER_DRIVE_PROTOCOL: &str = "X-Outpost-Drive-Protocol";

/// Query/form parameter sent on `/api/v1/oauth/authorize` and `/api/v1/oauth/token`.
pub const PARAM_DRIVE_PROTOCOL: &str = "drive_protocol_revision";

/// Default least-privilege OAuth scopes requested by Outpost Drive.
pub const DEFAULT_DRIVE_SCOPES: &str = "drive:read drive:write offline_access";

/// Error code returned by Outpost on HTTP 426 Upgrade Required.
pub const CODE_APP_TOO_OLD: &str = "app_too_old";

/// Error code returned by `GET /api/v1/sync/changes` on HTTP 410 Gone when the
/// client's sync cursor predates the retained change-log horizon.
pub const CODE_SYNC_CURSOR_EXPIRED: &str = "sync_cursor_expired";

/// HTTP response header carrying the latest `workspace_changes` sequence number
/// visible in a Drive listing snapshot or SSE registration.
pub const HEADER_LATEST_SEQ: &str = "X-Outpost-Latest-Seq";

/// Client-side revocation disposition confirmed by `POST /api/v1/oauth/token`
/// (`revocation_action` on `400 invalid_grant`, ADR-0039).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RevocationAction {
    /// Terminal remote wipe: drop credentials, disposable cache, and durable tier completely.
    Wipe,
    /// Lock drive: drop credentials, disposable cache, and synced `Available Offline` bytes
    /// while preserving `Available Offline` marks, `Pending Changes`, and unresolved conflicts.
    Lock,
}

impl RevocationAction {
    /// Parses a wire `revocation_action` string (`"wipe"` or `"lock"`).
    /// Unknown or absent values return `None` so callers fail safe to `Lock`.
    pub fn parse_wire(raw: &str) -> Option<Self> {
        match raw.trim() {
            "wipe" => Some(Self::Wipe),
            "lock" => Some(Self::Lock),
            _ => None,
        }
    }

    /// Returns the wire representation (`"wipe"` or `"lock"`).
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Wipe => "wipe",
            Self::Lock => "lock",
        }
    }
}

/// Result of comparing this client's `drive_protocol_revision` against an Instance's
/// advertised `min_drive_protocol_revision` and `warn_drive_protocol_revision`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ProtocolCompatibility {
    /// Client revision is current or within the supported non-warning window.
    Compatible,
    /// Client revision is still accepted, but below `warn_drive_protocol_revision`.
    /// Show a non-destructive "update soon" notice without wiping local data.
    UpdateRecommended {
        client_revision: u32,
        warn_revision: u32,
        server_revision: u32,
    },
    /// Client revision is below `min_drive_protocol_revision`.
    /// Pause sync and prompt the user to update Outpost Drive without wiping local data.
    TooOld {
        client_revision: u32,
        min_revision: u32,
        server_revision: u32,
    },
    /// Instance is too old and does not advertise Outpost Drive protocol support (`drive_oauth`).
    ServerTooOld,
}

impl ProtocolCompatibility {
    /// Evaluates compatibility between `client_revision` and the Instance's
    /// advertised Drive protocol policy from `GET /api/v1/meta`.
    pub fn evaluate(
        client_revision: u32,
        min_revision: u32,
        warn_revision: u32,
        server_revision: u32,
    ) -> Self {
        if server_revision == 0 || min_revision == 0 {
            Self::ServerTooOld
        } else if client_revision < min_revision {
            Self::TooOld {
                client_revision,
                min_revision,
                server_revision,
            }
        } else if client_revision < warn_revision {
            Self::UpdateRecommended {
                client_revision,
                warn_revision,
                server_revision,
            }
        } else {
            Self::Compatible
        }
    }

    /// Returns `true` if the client should display a non-destructive update warning.
    pub fn should_warn(&self) -> bool {
        matches!(self, Self::UpdateRecommended { .. })
    }

    /// Returns `true` if the server requires a newer Outpost Drive client.
    pub fn is_too_old(&self) -> bool {
        matches!(self, Self::TooOld { .. })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evaluate_protocol_compatibility_matrix() {
        assert_eq!(
            ProtocolCompatibility::evaluate(2, 1, 2, 3),
            ProtocolCompatibility::Compatible
        );
        assert_eq!(
            ProtocolCompatibility::evaluate(3, 1, 2, 3),
            ProtocolCompatibility::Compatible
        );

        let warn = ProtocolCompatibility::evaluate(1, 1, 2, 3);
        assert!(warn.should_warn());
        assert!(!warn.is_too_old());
        assert_eq!(
            warn,
            ProtocolCompatibility::UpdateRecommended {
                client_revision: 1,
                warn_revision: 2,
                server_revision: 3,
            }
        );

        let old = ProtocolCompatibility::evaluate(1, 2, 3, 4);
        assert!(old.is_too_old());
        assert!(!old.should_warn());
        assert_eq!(
            old,
            ProtocolCompatibility::TooOld {
                client_revision: 1,
                min_revision: 2,
                server_revision: 4,
            }
        );
    }
}

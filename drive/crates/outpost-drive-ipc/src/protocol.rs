//! Versioned NDJSON wire protocol types for Outpost Drive IPC (Ticket #1295 / ADR-0039).
//!
//! Every message on the `0600` Unix-domain socket is a single UTF-8 JSON object
//! terminated by `\n` (NDJSON), bounded to [`MAX_FRAME_BYTES`].

use outpost_drive_core::protocol::RevocationAction;
use outpost_drive_core::shares::ShareLink;
use outpost_drive_core::updates::UpdateAndCompatibilityStatus;
use serde::{Deserialize, Serialize};

/// Current NDJSON IPC wire protocol version.
pub const IPC_PROTOCOL_VERSION: u32 = 1;

/// Maximum single NDJSON frame size (1 MiB) to guard against unbounded line DoS.
pub const MAX_FRAME_BYTES: usize = 1024 * 1024;

/// Maximum paths accepted in a single `get_status_batch`, `get_actions`, or `perform_action` request.
pub const MAX_BATCH_PATHS: usize = 2048;

/// Maximum roots accepted in a single `register_roots` call.
pub const MAX_REGISTERED_ROOTS: usize = 256;

/// Default plugin liveness lease TTL in seconds when omitted by the client.
pub const DEFAULT_PLUGIN_LEASE_TTL_SECS: u64 = 60;

/// Minimum allowed plugin liveness lease TTL in seconds.
pub const MIN_PLUGIN_LEASE_TTL_SECS: u64 = 5;

/// Maximum allowed plugin liveness lease TTL in seconds.
pub const MAX_PLUGIN_LEASE_TTL_SECS: u64 = 300;

fn default_protocol_version() -> u32 {
    IPC_PROTOCOL_VERSION
}

/// Outpost Drive Offline Manager UI tab target (`open-ui --tab <tab>`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UiTab {
    #[default]
    Status,
    Offline,
    Conflicts,
    Shares,
}

impl UiTab {
    /// Canonical lowercase wire/CLI identifier.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Status => "status",
            Self::Offline => "offline",
            Self::Conflicts => "conflicts",
            Self::Shares => "shares",
        }
    }
}

/// Configured tray display policy (`tray.mode` / `OUTPOST_DRIVE_TRAY`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TrayModeName {
    #[default]
    Auto,
    Always,
    Never,
}

impl TrayModeName {
    /// Canonical string identifier.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Always => "always",
            Self::Never => "never",
        }
    }
}

/// Live snapshot of the daemon's tray suppression calculation (`tray_mode.rs`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrayModeSnapshot {
    pub configured_mode: TrayModeName,
    /// `true` when the daemon should show the generic `ksni` SNI system tray icon.
    pub effective_show_generic_tray: bool,
    /// `true` when Omarchy (`com.tumbleweedlabs.outpost-drive`) is currently active.
    pub omarchy_active: bool,
    /// `true` when `omarchy-shell` is detected as live.
    pub omarchy_shell_alive: bool,
    /// Whether `omarchy-shell listPlugins` reported our plugin enabled (`None` if unavailable).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub omarchy_list_plugins_enabled: Option<bool>,
    /// Whether `~/.config/omarchy/shell.json` explicitly enabled/disabled our plugin.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub omarchy_shell_json_enabled: Option<bool>,
    /// Active IPC plugin IDs currently holding non-expired liveness leases.
    #[serde(default)]
    pub leased_plugins: Vec<String>,
}

impl Default for TrayModeSnapshot {
    fn default() -> Self {
        Self {
            configured_mode: TrayModeName::Auto,
            effective_show_generic_tray: true,
            omarchy_active: false,
            omarchy_shell_alive: false,
            omarchy_list_plugins_enabled: None,
            omarchy_shell_json_enabled: None,
            leased_plugins: Vec::new(),
        }
    }
}

/// Canonical per-path sync state consumed by Folio, Dolphin, Nautilus/Nemo/Caja,
/// Omarchy, Tauri, and CLI (ADR-0039).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PathSyncState {
    OnlineOnly,
    Downloading,
    Uploading,
    PendingChanges,
    AvailableOffline,
    Cached,
    Conflict,
    Error,
    Ignored,
    OutsideMount,
}

impl PathSyncState {
    /// Canonical Outpost user-facing vocabulary label (ADR-0039).
    pub fn display_label(self) -> &'static str {
        match self {
            Self::OnlineOnly => "Online only",
            Self::Downloading => "Syncing",
            Self::Uploading => "Syncing",
            Self::PendingChanges => "Pending Changes",
            Self::AvailableOffline => "Available Offline",
            Self::Cached => "Auto-cached",
            Self::Conflict => "Sync Conflict",
            Self::Error => "Sync Error",
            Self::Ignored => "Ignored",
            Self::OutsideMount => "Not in Outpost Drive",
        }
    }

    /// Canonical hicolor emblem icon name (circle family, Ticket #1298 / ADR-0039).
    /// `Cached`, `Ignored`, and `OutsideMount` intentionally carry no badge (`None`).
    pub fn emblem_name(self) -> Option<&'static str> {
        match self {
            Self::OnlineOnly => Some("emblem-outpost-online-only"),
            Self::Downloading => Some("emblem-outpost-downloading"),
            Self::Uploading | Self::PendingChanges => Some("emblem-outpost-uploading"),
            Self::AvailableOffline => Some("emblem-outpost-available-offline"),
            Self::Conflict | Self::Error => Some("emblem-outpost-conflict"),
            Self::Cached | Self::Ignored | Self::OutsideMount => None,
        }
    }
}

/// One path's status entry returned by `get_status_batch`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PathStatusEntry {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rel_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    pub sync_state: PathSyncState,
    pub display_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub emblem: Option<String>,
    pub available_offline: bool,
    pub has_pending_changes: bool,
    pub has_conflict: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modified_at: Option<String>,
}

/// Canonical context-menu action identifiers shared across file managers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContextActionId {
    MakeAvailableOffline,
    FreeUpSpace,
    CopyShareLink,
    ResolveConflicts,
    SyncNow,
}

/// State-aware context-menu action returned by `get_actions`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContextAction {
    pub id: ContextActionId,
    pub label: String,
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Canonical conflict `kind` emitted in IPC JSON when an offline Trash or replacement
/// operation is held because it would revoke one or more active `Share Link`s.
pub const CONFLICT_KIND_TRASH_IMPACT_HOLD: &str = "trash_impact_hold";

/// Conflict resolution strategy choice over IPC.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConflictResolutionChoice {
    KeepMine,
    KeepServer,
    KeepBoth,
    #[serde(rename = "confirm_trash_revoke_shares")]
    ConfirmTrashRevokeShares,
    #[serde(rename = "cancel_trash_keep_file")]
    CancelTrashKeepFile,
}

impl ConflictResolutionChoice {
    /// Returns `true` for strategies that resolve a `trash_impact_hold` conflict.
    pub fn is_trash_impact_strategy(self) -> bool {
        matches!(
            self,
            Self::ConfirmTrashRevokeShares | Self::CancelTrashKeepFile
        )
    }

    /// Canonical snake_case wire name matching serde encoding.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::KeepMine => "keep_mine",
            Self::KeepServer => "keep_server",
            Self::KeepBoth => "keep_both",
            Self::ConfirmTrashRevokeShares => "confirm_trash_revoke_shares",
            Self::CancelTrashKeepFile => "cancel_trash_keep_file",
        }
    }
}

/// Summary of a durable first-class conflict returned by `list_conflicts`.
///
/// Serializes an explicit `"kind"` field (`"trash_impact_hold"` vs content/name conflict kinds)
/// alongside `"reason"` while keeping all struct fields backwards-compatible.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ConflictSummary {
    pub id: String,
    pub item_id: String,
    pub local_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_copy_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_abs_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_copy_abs_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_copy_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_modified_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_modified_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_write_etag: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_content_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_device_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_change_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_share_count: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub affected_item_count: Option<u64>,
    pub reason: String,
    pub created_at: i64,
}

impl ConflictSummary {
    /// Returns `true` when this conflict is a Share-Link Trash-impact hold requiring
    /// `confirm_trash_revoke_shares` or `cancel_trash_keep_file`.
    pub fn is_trash_impact_hold(&self) -> bool {
        self.reason == "trash_share_link_impact" || self.reason == CONFLICT_KIND_TRASH_IMPACT_HOLD
    }

    /// Canonical conflict `kind` serialized over IPC so clients can reliably distinguish
    /// `"trash_impact_hold"` from content/name conflicts.
    pub fn kind(&self) -> &'static str {
        if self.is_trash_impact_hold() {
            CONFLICT_KIND_TRASH_IMPACT_HOLD
        } else if self.reason == "version_conflict" {
            "version_conflict"
        } else if self.reason == "edit_vs_remote_delete" {
            "edit_vs_remote_delete"
        } else if self.reason == "name_collision" {
            "name_collision"
        } else {
            "conflict"
        }
    }
}

impl Serialize for ConflictSummary {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        #[derive(Serialize)]
        struct ConflictSummaryWire<'a> {
            id: &'a str,
            item_id: &'a str,
            kind: &'static str,
            local_path: &'a str,
            #[serde(skip_serializing_if = "Option::is_none")]
            server_copy_path: Option<&'a str>,
            #[serde(skip_serializing_if = "Option::is_none")]
            local_abs_path: Option<&'a str>,
            #[serde(skip_serializing_if = "Option::is_none")]
            server_copy_abs_path: Option<&'a str>,
            #[serde(skip_serializing_if = "Option::is_none")]
            local_copy_path: Option<&'a str>,
            #[serde(skip_serializing_if = "Option::is_none")]
            local_modified_at: Option<&'a str>,
            #[serde(skip_serializing_if = "Option::is_none")]
            server_modified_at: Option<&'a str>,
            #[serde(skip_serializing_if = "Option::is_none")]
            server_write_etag: Option<&'a str>,
            #[serde(skip_serializing_if = "Option::is_none")]
            server_content_sha256: Option<&'a str>,
            #[serde(skip_serializing_if = "Option::is_none")]
            local_sha256: Option<&'a str>,
            #[serde(skip_serializing_if = "Option::is_none")]
            server_device_name: Option<&'a str>,
            #[serde(skip_serializing_if = "Option::is_none")]
            server_source: Option<&'a str>,
            #[serde(skip_serializing_if = "Option::is_none")]
            pending_change_id: Option<&'a str>,
            #[serde(skip_serializing_if = "Option::is_none")]
            active_share_count: Option<u64>,
            #[serde(skip_serializing_if = "Option::is_none")]
            affected_item_count: Option<u64>,
            reason: &'a str,
            created_at: i64,
        }

        let wire = ConflictSummaryWire {
            id: &self.id,
            item_id: &self.item_id,
            kind: self.kind(),
            local_path: &self.local_path,
            server_copy_path: self.server_copy_path.as_deref(),
            local_abs_path: self.local_abs_path.as_deref(),
            server_copy_abs_path: self.server_copy_abs_path.as_deref(),
            local_copy_path: self.local_copy_path.as_deref(),
            local_modified_at: self.local_modified_at.as_deref(),
            server_modified_at: self.server_modified_at.as_deref(),
            server_write_etag: self.server_write_etag.as_deref(),
            server_content_sha256: self.server_content_sha256.as_deref(),
            local_sha256: self.local_sha256.as_deref(),
            server_device_name: self.server_device_name.as_deref(),
            server_source: self.server_source.as_deref(),
            pending_change_id: self.pending_change_id.as_deref(),
            active_share_count: self.active_share_count,
            affected_item_count: self.affected_item_count,
            reason: &self.reason,
            created_at: self.created_at,
        };
        wire.serialize(serializer)
    }
}

/// Overall daemon account status block inside [`DaemonStatus`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountStatusSummary {
    pub signed_in: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    pub locked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lock_reason: Option<String>,
}

/// Overall sync engine summary inside [`DaemonStatus`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncStatusSummary {
    /// `"idle" | "syncing" | "paused" | "offline" | "locked" | "signed_out" | "error"`
    pub state: String,
    pub online: bool,
    pub paused: bool,
    pub cursor_seq: i64,
    pub pending_changes_count: usize,
    pub active_transfers: usize,
    pub conflicts_count: usize,
    /// Monotonic token incremented whenever Drive item statuses or conflicts change
    /// (consumed by Folio's `poll` `"state"` invalidation token).
    pub state_token: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

/// Overall daemon status returned by `get_status`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DaemonStatus {
    pub daemon_pid: u32,
    pub version: String,
    pub mountpoint: String,
    pub mounted: bool,
    pub account: AccountStatusSummary,
    pub sync: SyncStatusSummary,
    pub tray_mode: TrayModeSnapshot,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache: Option<CacheStatusResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updates: Option<UpdateAndCompatibilityStatus>,
}

/// Parameters for `get_status_batch`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StatusBatchParams {
    pub paths: Vec<String>,
}

/// Result of `get_status_batch`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StatusBatchResult {
    pub mountpoint: String,
    pub state_token: u64,
    pub items: Vec<PathStatusEntry>,
}

/// Parameters for `get_actions`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActionsParams {
    pub paths: Vec<String>,
}

/// Result of `get_actions`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActionsResult {
    pub actions: Vec<ContextAction>,
}

/// Parameters for `register_roots`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RegisterRootsParams {
    pub client_id: String,
    pub roots: Vec<String>,
}

/// Result of `register_roots`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RegisterRootsResult {
    pub client_id: String,
    pub registered: Vec<String>,
    pub mountpoint: String,
}

/// Parameters for `perform_action`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PerformActionParams {
    pub action: ContextActionId,
    pub paths: Vec<String>,
}

/// Result of `perform_action`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PerformActionResult {
    pub action: ContextActionId,
    pub affected: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub share_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// Parameters for `open_ui`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenUiParams {
    #[serde(default)]
    pub tab: UiTab,
}

/// Which surface handled an `open_ui` request.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OpenUiTarget {
    /// Focused an active Omarchy bar panel plugin (`com.tumbleweedlabs.outpost-drive`).
    OmarchyPanel,
    /// Focused an already-running Offline Manager UI window instance.
    ExistingOfflineManager,
    /// No UI instance is currently active; caller should spawn the single Offline Manager window.
    SpawnNeeded,
}

/// Result of `open_ui`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenUiResult {
    pub handled_by: OpenUiTarget,
    pub tab: UiTab,
    pub omarchy_active: bool,
    #[serde(default)]
    pub omarchy_leased: bool,
}

/// Parameters for `lease_plugin`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LeasePluginParams {
    pub plugin_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl_secs: Option<u64>,
    #[serde(default)]
    pub release: bool,
}

/// Result of `lease_plugin`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LeasePluginResult {
    pub plugin_id: String,
    pub active: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at_unix: Option<i64>,
    pub tray_mode: TrayModeSnapshot,
}

/// Categories of push events a client can subscribe to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IpcEventKind {
    StatusChanged,
    ItemStatusChanged,
    ConflictsChanged,
    TrayModeChanged,
    Revocation,
    UpdateChanged,
    OpenUiRequested,
    ResyncRequired,
}

impl IpcEventKind {
    /// All standard subscribable event kinds.
    pub fn all() -> Vec<Self> {
        vec![
            Self::StatusChanged,
            Self::ItemStatusChanged,
            Self::ConflictsChanged,
            Self::TrayModeChanged,
            Self::Revocation,
            Self::UpdateChanged,
            Self::OpenUiRequested,
            Self::ResyncRequired,
        ]
    }

    /// Canonical snake_case event kind identifier matching serde wire encoding.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::StatusChanged => "status_changed",
            Self::ItemStatusChanged => "item_status_changed",
            Self::ConflictsChanged => "conflicts_changed",
            Self::TrayModeChanged => "tray_mode_changed",
            Self::Revocation => "revocation",
            Self::UpdateChanged => "update_changed",
            Self::OpenUiRequested => "open_ui_requested",
            Self::ResyncRequired => "resync_required",
        }
    }
}

/// Parameters for `subscribe`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubscribeParams {
    /// Optional event filter; when omitted or empty, subscribes to all event kinds.
    #[serde(default)]
    pub events: Vec<IpcEventKind>,
    /// Optional initial root paths to watch on this subscription.
    #[serde(default)]
    pub roots: Vec<String>,
}

/// Result of `subscribe`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubscribeResult {
    pub subscribed: Vec<IpcEventKind>,
    pub current_seq: u64,
}

/// Result of `list_conflicts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListConflictsResult {
    pub conflicts: Vec<ConflictSummary>,
}

/// Parameters for `resolve_conflict`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResolveConflictParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conflict_id: Option<String>,
    #[serde(default)]
    pub all: bool,
    pub resolution: ConflictResolutionChoice,
}

/// Result of `resolve_conflict`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResolveConflictResult {
    pub resolved_count: usize,
    #[serde(default)]
    pub failed: Vec<String>,
}

/// Parameters for `list_shares`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListSharesParams {
    /// `"current"` (default) or `"archived"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lifecycle: Option<String>,
}

/// Result of `list_shares`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListSharesResult {
    pub shares: Vec<ShareLink>,
}

/// Parameters for `create_share`.
///
/// Custom `Debug` implementation redacts `password` so secrets never leak in logs.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateShareParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
}

impl std::fmt::Debug for CreateShareParams {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CreateShareParams")
            .field("path", &self.path)
            .field("item_id", &self.item_id)
            .field("label", &self.label)
            .field("expires_at", &self.expires_at)
            .field("password", &self.password.as_ref().map(|_| "[REDACTED]"))
            .finish()
    }
}

/// Result of `create_share`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateShareResult {
    pub share: ShareLink,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub copyable_url: Option<String>,
}

/// Parameters for `revoke_share`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RevokeShareParams {
    pub share_id: String,
}

/// Result of `revoke_share`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RevokeShareResult {
    pub share_id: String,
    pub revoked: bool,
}

/// Sub-action for `sync_control`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum SyncControlCommand {
    Pause,
    Resume,
    SyncNow {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        path: Option<String>,
    },
}

/// Parameters for `sync_control`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncControlParams {
    #[serde(flatten)]
    pub command: SyncControlCommand,
}

/// Result of `sync_control`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncControlResult {
    pub paused: bool,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub downloaded_count: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub already_fresh_count: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes_downloaded: Option<u64>,
}

/// Configured auto-cache capacity policy over IPC.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum CacheCapSpec {
    Percent { percent: u8 },
    FixedBytes { bytes: u64 },
}

/// Parameters for `set_cache_limit`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetCacheLimitParams {
    pub cap: CacheCapSpec,
}

/// Result of `cache_status` and `set_cache_limit`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CacheStatusResult {
    pub auto_cache_bytes: u64,
    pub available_offline_bytes: u64,
    pub effective_cap_bytes: u64,
    pub raw_cap_bytes: u64,
    pub filesystem_free_bytes: u64,
    pub auto_cache_paused: bool,
    pub offline_items_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub configured_cap: Option<CacheCapSpec>,
}

/// One `Available Offline` item returned by `list_offline` or `set_available_offline`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OfflineItemEntry {
    pub item_id: String,
    pub path: String,
    pub rel_path: String,
    pub kind: String,
    pub recursive: bool,
    pub sync_state: PathSyncState,
    pub display_label: String,
    pub size_bytes: u64,
    pub marked_at: i64,
}

/// Result of `list_offline`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListOfflineResult {
    pub mountpoint: String,
    pub items: Vec<OfflineItemEntry>,
}

/// Parameters for `set_available_offline`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetAvailableOfflineParams {
    pub paths: Vec<String>,
}

/// Result of `set_available_offline`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetAvailableOfflineResult {
    pub items: Vec<OfflineItemEntry>,
}

/// Parameters for `logout`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LogoutParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub export_unsaved_dir: Option<String>,
    #[serde(default)]
    pub discard: bool,
}

/// Result of `logout`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LogoutResult {
    pub signed_out: bool,
    pub unmounted: bool,
    pub token_revoked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exported_dir: Option<String>,
    pub exported_files: usize,
    pub discarded_pending_changes: usize,
    pub discarded_conflicts: usize,
}

/// Parameters for `free_up_space`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FreeUpSpaceParams {
    /// When `None`, clears disposable auto-cache only (preserving `Available Offline`).
    /// When `Some`, unmarks `Available Offline` (if set) and evicts cached bytes for that path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

/// Result of `free_up_space`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FreeUpSpaceResult {
    pub freed_bytes: u64,
    pub unmarked_offline: usize,
    pub evicted_blocks: usize,
}

/// Sub-action for `mount_control`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MountControlCommand {
    Mount,
    Unmount,
    Status,
}

/// Parameters for `mount_control`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MountControlParams {
    pub command: MountControlCommand,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mountpoint: Option<String>,
}

/// Result of `mount_control`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MountControlResult {
    pub mountpoint: String,
    pub mounted: bool,
}

/// Typed IPC method payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "method", content = "params", rename_all = "snake_case")]
pub enum IpcRequest {
    GetStatus,
    GetStatusBatch(StatusBatchParams),
    GetActions(ActionsParams),
    RegisterRoots(RegisterRootsParams),
    PerformAction(PerformActionParams),
    OpenUi(OpenUiParams),
    LeasePlugin(LeasePluginParams),
    Subscribe(SubscribeParams),
    ListConflicts,
    ResolveConflict(ResolveConflictParams),
    ListShares(ListSharesParams),
    CreateShare(CreateShareParams),
    RevokeShare(RevokeShareParams),
    SyncControl(SyncControlParams),
    CacheStatus,
    SetCacheLimit(SetCacheLimitParams),
    ListOffline,
    SetAvailableOffline(SetAvailableOfflineParams),
    FreeUpSpace(FreeUpSpaceParams),
    MountControl(MountControlParams),
    Logout(LogoutParams),
    ReloadAccount,
}

/// Top-level NDJSON request envelope sent from client to daemon.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RequestEnvelope {
    #[serde(default = "default_protocol_version")]
    pub v: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(flatten)]
    pub request: IpcRequest,
}

impl RequestEnvelope {
    /// Builds a v1 request envelope with an optional correlation ID.
    pub fn new(id: Option<String>, request: IpcRequest) -> Self {
        Self {
            v: IPC_PROTOCOL_VERSION,
            id,
            request,
        }
    }
}

/// Structured wire error payload inside [`ResponseEnvelope`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IpcErrorBody {
    pub code: String,
    pub message: String,
}

/// Top-level NDJSON response envelope sent from daemon to client.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResponseEnvelope {
    pub v: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<IpcErrorBody>,
}

impl ResponseEnvelope {
    /// Creates a success response envelope.
    pub fn ok<T: Serialize>(id: Option<String>, result: &T) -> serde_json::Result<Self> {
        Ok(Self {
            v: IPC_PROTOCOL_VERSION,
            id,
            ok: true,
            result: Some(serde_json::to_value(result)?),
            error: None,
        })
    }

    /// Creates an error response envelope.
    pub fn err(id: Option<String>, code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            v: IPC_PROTOCOL_VERSION,
            id,
            ok: false,
            result: None,
            error: Some(IpcErrorBody {
                code: code.into(),
                message: message.into(),
            }),
        }
    }
}

/// Typed push event emitted by the daemon to subscribed connections.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "event", content = "data", rename_all = "snake_case")]
pub enum IpcEvent {
    StatusChanged {
        state: String,
        mounted: bool,
        state_token: u64,
        pending_changes_count: usize,
        conflicts_count: usize,
    },
    ItemStatusChanged {
        state_token: u64,
        paths: Vec<String>,
    },
    ConflictsChanged {
        conflicts_count: usize,
        state_token: u64,
    },
    TrayModeChanged {
        tray_mode: TrayModeSnapshot,
    },
    Revocation {
        action: RevocationAction,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        unmounted: bool,
    },
    UpdateChanged {
        status: Box<UpdateAndCompatibilityStatus>,
    },
    OpenUiRequested {
        tab: UiTab,
        target: OpenUiTarget,
    },
    ResyncRequired {
        skipped: u64,
    },
}

impl IpcEvent {
    /// Returns the matching [`IpcEventKind`] category for subscription filtering.
    pub fn kind(&self) -> IpcEventKind {
        match self {
            Self::StatusChanged { .. } => IpcEventKind::StatusChanged,
            Self::ItemStatusChanged { .. } => IpcEventKind::ItemStatusChanged,
            Self::ConflictsChanged { .. } => IpcEventKind::ConflictsChanged,
            Self::TrayModeChanged { .. } => IpcEventKind::TrayModeChanged,
            Self::Revocation { .. } => IpcEventKind::Revocation,
            Self::UpdateChanged { .. } => IpcEventKind::UpdateChanged,
            Self::OpenUiRequested { .. } => IpcEventKind::OpenUiRequested,
            Self::ResyncRequired { .. } => IpcEventKind::ResyncRequired,
        }
    }
}

/// Top-level NDJSON push event envelope sent asynchronously to subscribed clients.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PushEventEnvelope {
    pub v: u32,
    pub seq: u64,
    #[serde(flatten)]
    pub event: IpcEvent,
}

impl PushEventEnvelope {
    /// Wraps an [`IpcEvent`] with protocol version and monotonic sequence number.
    pub fn new(seq: u64, event: IpcEvent) -> Self {
        Self {
            v: IPC_PROTOCOL_VERSION,
            seq,
            event,
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn request_and_response_envelopes_roundtrip_as_single_line_ndjson() {
        let req = RequestEnvelope::new(
            Some("req-42".to_string()),
            IpcRequest::GetStatusBatch(StatusBatchParams {
                paths: vec!["/home/alice/Outpost Drive/Notes/a.md".to_string()],
            }),
        );
        let line = serde_json::to_string(&req).unwrap();
        assert!(!line.contains('\n'));
        assert!(line.contains("\"method\":\"get_status_batch\""));

        let decoded: RequestEnvelope = serde_json::from_str(&line).unwrap();
        assert_eq!(decoded, req);

        let resp = ResponseEnvelope::ok(
            Some("req-42".to_string()),
            &StatusBatchResult {
                mountpoint: "/home/alice/Outpost Drive".to_string(),
                state_token: 7,
                items: vec![PathStatusEntry {
                    path: "/home/alice/Outpost Drive/Notes/a.md".to_string(),
                    rel_path: Some("Notes/a.md".to_string()),
                    item_id: Some("drv_1".to_string()),
                    kind: Some("file".to_string()),
                    sync_state: PathSyncState::AvailableOffline,
                    display_label: PathSyncState::AvailableOffline.display_label().to_string(),
                    emblem: PathSyncState::AvailableOffline
                        .emblem_name()
                        .map(str::to_string),
                    available_offline: true,
                    has_pending_changes: false,
                    has_conflict: false,
                    size_bytes: Some(128),
                    modified_at: None,
                }],
            },
        )
        .unwrap();
        let resp_line = serde_json::to_string(&resp).unwrap();
        assert!(!resp_line.contains('\n'));
        let decoded_resp: ResponseEnvelope = serde_json::from_str(&resp_line).unwrap();
        assert!(decoded_resp.ok);
        assert_eq!(decoded_resp.id.as_deref(), Some("req-42"));
    }

    #[test]
    fn path_sync_state_uses_canonical_outpost_vocabulary() {
        assert_eq!(
            PathSyncState::AvailableOffline.display_label(),
            "Available Offline"
        );
        assert_eq!(
            PathSyncState::PendingChanges.display_label(),
            "Pending Changes"
        );
        assert_eq!(PathSyncState::OnlineOnly.display_label(), "Online only");
        assert_eq!(PathSyncState::Cached.display_label(), "Auto-cached");
        assert_eq!(PathSyncState::Cached.emblem_name(), None);
        assert_eq!(
            PathSyncState::Conflict.emblem_name(),
            Some("emblem-outpost-conflict")
        );
    }

    #[test]
    fn push_event_envelope_roundtrips_revocation_and_tray_mode() {
        let env = PushEventEnvelope::new(
            12,
            IpcEvent::Revocation {
                action: RevocationAction::Wipe,
                reason: Some("device_revoked".to_string()),
                unmounted: true,
            },
        );
        let json = serde_json::to_string(&env).unwrap();
        assert!(json.contains("\"event\":\"revocation\""));
        let decoded: PushEventEnvelope = serde_json::from_str(&json).unwrap();
        assert_eq!(decoded, env);
    }

    #[test]
    fn cli_verb_requests_roundtrip_and_preserve_remote_error_codes() {
        for req in [
            IpcRequest::ListOffline,
            IpcRequest::SetAvailableOffline(SetAvailableOfflineParams {
                paths: vec!["Notes/a.md".to_string()],
            }),
            IpcRequest::SetCacheLimit(SetCacheLimitParams {
                cap: CacheCapSpec::Percent { percent: 15 },
            }),
            IpcRequest::SetCacheLimit(SetCacheLimitParams {
                cap: CacheCapSpec::FixedBytes {
                    bytes: 512 * 1024 * 1024,
                },
            }),
            IpcRequest::Logout(LogoutParams {
                export_unsaved_dir: Some("/tmp/backup".to_string()),
                discard: false,
            }),
        ] {
            let env = RequestEnvelope::new(Some("req-cli".to_string()), req);
            let encoded = serde_json::to_string(&env).unwrap();
            assert!(!encoded.contains('\n'));
            let decoded: RequestEnvelope = serde_json::from_str(&encoded).unwrap();
            assert_eq!(decoded, env);
        }

        let err = crate::IpcError::Remote {
            code: "unsaved_changes".to_string(),
            message: "pending edits exist".to_string(),
        };
        assert_eq!(err.wire_code(), "unsaved_changes");
        assert_eq!(err.wire_message(), "pending edits exist");
    }

    #[test]
    fn trash_impact_conflict_strategies_and_kind_serialize_cleanly() {
        let confirm = RequestEnvelope::new(
            Some("req-trash-1".to_string()),
            IpcRequest::ResolveConflict(ResolveConflictParams {
                conflict_id: Some("cnf_trash_1".to_string()),
                all: false,
                resolution: ConflictResolutionChoice::ConfirmTrashRevokeShares,
            }),
        );
        let confirm_json = serde_json::to_string(&confirm).unwrap();
        assert!(confirm_json.contains("\"resolution\":\"confirm_trash_revoke_shares\""));
        assert_eq!(
            serde_json::from_str::<RequestEnvelope>(&confirm_json).unwrap(),
            confirm
        );

        let cancel = RequestEnvelope::new(
            Some("req-trash-2".to_string()),
            IpcRequest::ResolveConflict(ResolveConflictParams {
                conflict_id: Some("cnf_trash_1".to_string()),
                all: false,
                resolution: ConflictResolutionChoice::CancelTrashKeepFile,
            }),
        );
        let cancel_json = serde_json::to_string(&cancel).unwrap();
        assert!(cancel_json.contains("\"resolution\":\"cancel_trash_keep_file\""));
        assert_eq!(
            serde_json::from_str::<RequestEnvelope>(&cancel_json).unwrap(),
            cancel
        );

        let hold = ConflictSummary {
            id: "cnf_hold".to_string(),
            item_id: "itm_1".to_string(),
            local_path: "Shared/report.pdf".to_string(),
            server_copy_path: None,
            local_abs_path: None,
            server_copy_abs_path: None,
            local_copy_path: None,
            local_modified_at: None,
            server_modified_at: None,
            server_write_etag: None,
            server_content_sha256: None,
            local_sha256: None,
            server_device_name: None,
            server_source: None,
            pending_change_id: Some("pch_1".to_string()),
            active_share_count: Some(2),
            affected_item_count: Some(1),
            reason: "trash_share_link_impact".to_string(),
            created_at: 1_767_225_600,
        };
        assert!(hold.is_trash_impact_hold());
        assert_eq!(hold.kind(), CONFLICT_KIND_TRASH_IMPACT_HOLD);
        let hold_val = serde_json::to_value(&hold).unwrap();
        assert_eq!(hold_val["kind"], "trash_impact_hold");
        assert_eq!(hold_val["reason"], "trash_share_link_impact");
        let roundtrip: ConflictSummary = serde_json::from_value(hold_val).unwrap();
        assert_eq!(roundtrip, hold);

        let version_conflict = ConflictSummary {
            reason: "version_conflict".to_string(),
            ..hold
        };
        assert!(!version_conflict.is_trash_impact_hold());
        assert_eq!(version_conflict.kind(), "version_conflict");
        let ver_val = serde_json::to_value(&version_conflict).unwrap();
        assert_eq!(ver_val["kind"], "version_conflict");
    }
}

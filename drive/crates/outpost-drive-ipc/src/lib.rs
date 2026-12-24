//! Versioned NDJSON Unix-domain socket IPC protocol, async server, and
//! async/sync clients for Outpost Drive (Ticket #1295 / ADR-0039).
//!
//! Consumed by the Outpost Drive CLI, Folio plugin, Omarchy `omarchy-shell`
//! plugin, Tauri v2 Offline Manager UI, Nautilus/Nemo/Caja extension, and
//! Dolphin Qt6/KF6 plugins through one stable, non-blocking contract.

pub mod client;
pub mod error;
pub mod lease;
pub mod protocol;
#[cfg(unix)]
pub mod server;
pub mod socket;

pub use client::{AsyncIpcClient, EventSubscription, SyncIpcClient, DEFAULT_IPC_REQUEST_TIMEOUT};
pub use error::{IpcError, Result};
pub use lease::{LeaseClock, PluginLeaseEntry, PluginLeaseRegistry, SystemLeaseClock};
pub use protocol::{
    ActionsParams, ActionsResult, CacheCapSpec, CacheStatusResult, ConflictResolutionChoice,
    ConflictSummary, ContextAction, ContextActionId, CreateShareParams, CreateShareResult,
    DaemonStatus, FreeUpSpaceParams, FreeUpSpaceResult, IpcErrorBody, IpcEvent, IpcEventKind,
    IpcRequest, LeasePluginParams, LeasePluginResult, ListConflictsResult, ListOfflineResult,
    ListSharesParams, ListSharesResult, LogoutParams, LogoutResult, MountControlCommand,
    MountControlParams, MountControlResult, OfflineItemEntry, OpenUiParams, OpenUiResult,
    OpenUiTarget, PathStatusEntry, PathSyncState, PerformActionParams, PerformActionResult,
    PushEventEnvelope, RegisterRootsParams, RegisterRootsResult, RequestEnvelope,
    ResolveConflictParams, ResolveConflictResult, ResponseEnvelope, RevokeShareParams,
    RevokeShareResult, SetAvailableOfflineParams, SetAvailableOfflineResult, SetCacheLimitParams,
    StatusBatchParams, StatusBatchResult, SubscribeParams, SubscribeResult, SyncControlCommand,
    SyncControlParams, SyncControlResult, TrayModeName, TrayModeSnapshot, UiTab,
    CONFLICT_KIND_TRASH_IMPACT_HOLD, IPC_PROTOCOL_VERSION, MAX_BATCH_PATHS, MAX_FRAME_BYTES,
};
#[cfg(unix)]
pub use server::{
    IpcEventPublisher, IpcHandler, IpcServer, IpcServerConfig, IpcServerHandle, RequestContext,
};
pub use socket::{
    default_runtime_dir, default_socket_path, ensure_private_runtime_dir, prepare_socket_path,
};

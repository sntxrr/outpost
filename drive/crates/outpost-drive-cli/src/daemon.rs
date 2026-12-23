//! Outpost Drive daemon host: single-instance `flock`, Linux FUSE3 mount,
//! background `SyncEngine` + `OfflineWriteEngine` + `RevocationCoordinator`,
//! `0600` NDJSON IPC server, live Omarchy `tray_mode` watcher, optional session
//! D-Bus name `com.tumbleweedlabs.OutpostDrive`, post-mount `sd_notify(READY=1)`,
//! and clean `SIGTERM`/`SIGINT` unmount + shutdown (Ticket #1295 / ADR-0039).

use std::collections::BTreeMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use outpost_drive_core::adapter::{
    ContentStore, LocalContentStore, OsSyncAdapter, TreeChangeBatch,
};
use outpost_drive_core::auth::refresh_and_persist;
use outpost_drive_core::config::{AccountKey, DeviceMetadata, DriveClientConfig, InstanceUrl};
use outpost_drive_core::content::{CacheConfig, ContentCache, ItemHydrationState};
use outpost_drive_core::http::DriveHttpClient;
use outpost_drive_core::ignore::is_ignored_path;
use outpost_drive_core::keystore::{
    open_keystore, passphrase_secret, CredentialStore, FileKeySource, KeystorePolicy,
};
use outpost_drive_core::offline::{ConflictResolution, OfflineWriteEngine, ReplayConfig};
use outpost_drive_core::protocol::RevocationAction;
use outpost_drive_core::revocation::{RevocationCoordinator, RevocationOutcome};
use outpost_drive_core::shares::{CreateShareLinkRequest, ShareLinkLifecycle, ShareLinksClient};
use outpost_drive_core::storage::{AccountStorage, ConflictRecord, StorageRoots};
use outpost_drive_core::sync::{SseEventOutcome, SyncConfig, SyncEngine};
use outpost_drive_core::DriveError;
#[cfg(target_os = "linux")]
use outpost_drive_fuse::{
    mount_drive, FuseFsOptions, FuseMountConfig, FuseMountHandle, FuseOsSyncAdapter, OutpostFuseFs,
    SleepGuard, StaticAccessProvider,
};
use outpost_drive_ipc::{
    ActionsResult, CacheStatusResult, ConflictResolutionChoice, ConflictSummary, ContextAction,
    ContextActionId, CreateShareResult, DaemonStatus, FreeUpSpaceResult, IpcError, IpcEvent,
    IpcHandler, IpcRequest, IpcServer, IpcServerConfig, IpcServerHandle, LeasePluginResult,
    ListConflictsResult, ListSharesResult, MountControlCommand, MountControlResult, OpenUiResult,
    OpenUiTarget, PathStatusEntry, PathSyncState, PerformActionResult, PluginLeaseRegistry,
    RegisterRootsResult, RequestContext, ResolveConflictResult, RevokeShareResult,
    StatusBatchResult, SyncControlCommand, SyncControlResult, TrayModeName, UiTab,
};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::config::{DriveAppConfig, DEFAULT_KEYSTORE_FILENAME, DEFAULT_SYSTEMD_CREDENTIAL_NAME};
use crate::dbus::{try_register_session_dbus, DbusDaemonBridge, DBUS_WELL_KNOWN_NAME};
use crate::error::{CliError, Result};
use crate::lock::{InstanceLock, DAEMON_LOCK_FILENAME};
use crate::open_ui::OFFLINE_MANAGER_UI_PLUGIN_ID;
use crate::sd_notify;
use crate::tray_mode::{
    resolve_configured_tray_mode, CommandOmarchyProbe, OmarchyProbe, TrayModeController,
    DEFAULT_OMARCHY_SHELL_BIN, ENV_TRAY_MODE,
};

const INITIAL_BACKOFF: Duration = Duration::from_secs(2);
const MAX_BACKOFF: Duration = Duration::from_secs(60);

/// Runtime startup options for `outpost-drive daemon`.
#[derive(Debug, Clone)]
pub struct DaemonOptions {
    pub config_path: PathBuf,
    pub socket_path: PathBuf,
    pub mountpoint: Option<PathBuf>,
    pub server_url: Option<String>,
    pub user_id: Option<String>,
    pub ca_cert_path: Option<PathBuf>,
    pub allow_file_keystore: bool,
    pub keystore_path: Option<PathBuf>,
    pub systemd_credential_name: Option<String>,
    pub passphrase_env: Option<String>,
    pub enable_dbus: bool,
    pub dbus_name: String,
    pub tray_mode_override: Option<TrayModeName>,
    pub omarchy_shell_json_path: Option<PathBuf>,
    pub omarchy_shell_bin: PathBuf,
    pub listen_prepare_for_sleep: bool,
}

impl DaemonOptions {
    /// Constructs default daemon options from resolved config and socket paths.
    pub fn new(config_path: PathBuf, socket_path: PathBuf) -> Self {
        Self {
            config_path,
            socket_path,
            mountpoint: None,
            server_url: None,
            user_id: None,
            ca_cert_path: None,
            allow_file_keystore: false,
            keystore_path: None,
            systemd_credential_name: None,
            passphrase_env: None,
            enable_dbus: true,
            dbus_name: DBUS_WELL_KNOWN_NAME.to_string(),
            tray_mode_override: None,
            omarchy_shell_json_path: crate::config::default_omarchy_shell_json_path(),
            omarchy_shell_bin: PathBuf::from(DEFAULT_OMARCHY_SHELL_BIN),
            listen_prepare_for_sleep: true,
        }
    }
}

struct ActiveAccountRuntime {
    account_key: AccountKey,
    client: DriveHttpClient,
    keystore: Arc<Box<dyn CredentialStore>>,
    storage: Arc<AccountStorage>,
    content_store: Arc<dyn ContentStore>,
    content_cache: Arc<ContentCache>,
    offline_engine: Arc<OfflineWriteEngine>,
    shares_client: ShareLinksClient,
    #[cfg(target_os = "linux")]
    access_provider: Arc<StaticAccessProvider>,
}

struct DaemonSyncCounters {
    state: String,
    online: bool,
    paused: bool,
    active_transfers: usize,
    last_error: Option<String>,
    locked: bool,
    lock_reason: Option<String>,
    signed_in: bool,
    instance_url: Option<String>,
    user_id: Option<String>,
}

impl Default for DaemonSyncCounters {
    fn default() -> Self {
        Self {
            state: "signed_out".to_string(),
            online: false,
            paused: false,
            active_transfers: 0,
            last_error: None,
            locked: false,
            lock_reason: None,
            signed_in: false,
            instance_url: None,
            user_id: None,
        }
    }
}

struct DaemonState {
    mountpoint: PathBuf,
    listen_prepare_for_sleep: bool,
    mounted: AtomicBool,
    state_token: AtomicU64,
    counters: RwLock<DaemonSyncCounters>,
    account: RwLock<Option<Arc<ActiveAccountRuntime>>>,
    #[cfg(target_os = "linux")]
    mount_handle: Mutex<Option<FuseMountHandle>>,
    #[cfg(target_os = "linux")]
    fuse_adapter: Mutex<Option<Arc<FuseOsSyncAdapter>>>,
    leases: PluginLeaseRegistry,
    tray_mode: Arc<TrayModeController>,
    registered_roots: Mutex<BTreeMap<u64, (String, Vec<String>)>>,
    ipc_handle: RwLock<Option<Arc<IpcEventPublisher>>>,
    sync_wake: Arc<Notify>,
}

/// Thin wrapper allowing `DaemonState` to publish push events without owning
/// the `IpcServerHandle` lifecycle.
struct IpcEventPublisher {
    publish_fn: Box<dyn Fn(IpcEvent) -> u64 + Send + Sync>,
}

impl IpcEventPublisher {
    fn publish(&self, event: IpcEvent) -> u64 {
        (self.publish_fn)(event)
    }
}

impl DaemonState {
    fn bump_state_token(&self) -> u64 {
        self.state_token.fetch_add(1, Ordering::SeqCst) + 1
    }

    fn publish_event(&self, event: IpcEvent) {
        if let Ok(guard) = self.ipc_handle.read() {
            if let Some(ref pub_ref) = *guard {
                pub_ref.publish(event);
            }
        }
    }

    fn publish_status_changed(&self) {
        let state_token = self.state_token.load(Ordering::SeqCst);
        let mounted = self.mounted.load(Ordering::SeqCst);
        let state = self
            .counters
            .read()
            .map(|c| c.state.clone())
            .unwrap_or_else(|_| "error".to_string());
        let (pending_changes_count, conflicts_count) = self.storage_counts();
        self.publish_event(IpcEvent::StatusChanged {
            state,
            mounted,
            state_token,
            pending_changes_count,
            conflicts_count,
        });
    }

    fn storage_counts(&self) -> (usize, usize) {
        let acct = self.account.read().ok().and_then(|g| g.clone());
        let Some(acct) = acct else {
            return (0, 0);
        };
        let pending = acct
            .storage
            .list_pending_changes()
            .map(|v| v.len())
            .unwrap_or(0);
        let conflicts = acct.storage.list_conflicts().map(|v| v.len()).unwrap_or(0);
        (pending, conflicts)
    }

    #[cfg(target_os = "linux")]
    fn trigger_immediate_fuse_unmount(&self) {
        if let Ok(guard) = self.fuse_adapter.lock() {
            if let Some(ref adapter) = *guard {
                let _ = adapter.on_revocation_started(None);
            }
        }
        self.mounted.store(false, Ordering::SeqCst);
    }

    #[cfg(target_os = "linux")]
    fn finalize_unmount_blocking(&self) {
        self.trigger_immediate_fuse_unmount();
        if let Ok(mut adapter_guard) = self.fuse_adapter.lock() {
            *adapter_guard = None;
        }
        let handle = self.mount_handle.lock().ok().and_then(|mut g| g.take());
        if let Some(h) = handle {
            let _ = h.unmount();
        }
        self.mounted.store(false, Ordering::SeqCst);
    }

    #[cfg(target_os = "linux")]
    fn mount_account_blocking(
        &self,
        acct: &Arc<ActiveAccountRuntime>,
        runtime_handle: tokio::runtime::Handle,
    ) -> Result<()> {
        if self.mounted.load(Ordering::SeqCst) {
            return Ok(());
        }
        let sleep_guard = Arc::new(SleepGuard::new());
        let access_dyn: Arc<dyn outpost_drive_fuse::AccessProvider> = acct.access_provider.clone();
        let fs = OutpostFuseFs::new(
            Arc::clone(&acct.storage),
            Arc::clone(&acct.content_cache),
            Arc::clone(&acct.offline_engine),
            access_dyn,
            sleep_guard,
            FuseFsOptions::default(),
        )
        .map_err(|source| CliError::Io {
            path: Some(self.mountpoint.clone()),
            source,
        })?;

        let mut mount_cfg = FuseMountConfig::new(&self.mountpoint);
        mount_cfg.listen_prepare_for_sleep = self.listen_prepare_for_sleep;

        let handle = mount_drive(fs, &mount_cfg, runtime_handle)?;
        let adapter = handle.os_sync_adapter(Arc::clone(&acct.storage));

        if let Ok(mut g) = self.fuse_adapter.lock() {
            *g = Some(adapter);
        }
        if let Ok(mut g) = self.mount_handle.lock() {
            *g = Some(handle);
        }
        self.mounted.store(true, Ordering::SeqCst);
        Ok(())
    }

    fn build_daemon_status(&self) -> DaemonStatus {
        let acct_opt = self.account.read().ok().and_then(|g| g.clone());
        let counters = self
            .counters
            .read()
            .map(|c| {
                (
                    c.state.clone(),
                    c.online,
                    c.paused,
                    c.active_transfers,
                    c.last_error.clone(),
                    c.locked,
                    c.lock_reason.clone(),
                    c.signed_in,
                    c.instance_url.clone(),
                    c.user_id.clone(),
                )
            })
            .unwrap_or_else(|_| {
                (
                    "error".to_string(),
                    false,
                    false,
                    0,
                    Some("internal lock error".to_string()),
                    false,
                    None,
                    false,
                    None,
                    None,
                )
            });

        let (cursor_seq, pending_changes_count, conflicts_count, cache_summary) =
            if let Some(ref acct) = acct_opt {
                let cursor_seq = acct.storage.sync_state().map(|s| s.cursor_seq).unwrap_or(0);
                let pending = acct
                    .storage
                    .list_pending_changes()
                    .map(|v| v.len())
                    .unwrap_or(0);
                let conflicts = acct.storage.list_conflicts().map(|v| v.len()).unwrap_or(0);
                let cache = compute_cache_status(acct).ok();
                (cursor_seq, pending, conflicts, cache)
            } else {
                (0, 0, 0, None)
            };

        DaemonStatus {
            daemon_pid: std::process::id(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            mountpoint: self.mountpoint.display().to_string(),
            mounted: self.mounted.load(Ordering::SeqCst),
            account: outpost_drive_ipc::protocol::AccountStatusSummary {
                signed_in: counters.7,
                instance_url: counters.8,
                user_id: counters.9,
                locked: counters.5,
                lock_reason: counters.6,
            },
            sync: outpost_drive_ipc::protocol::SyncStatusSummary {
                state: counters.0,
                online: counters.1,
                paused: counters.2,
                cursor_seq,
                pending_changes_count,
                active_transfers: counters.3,
                conflicts_count,
                state_token: self.state_token.load(Ordering::SeqCst),
                last_error: counters.4,
            },
            tray_mode: self.tray_mode.snapshot(),
            cache: cache_summary,
            updates: None,
        }
    }

    fn resolve_rel_path(&self, raw_path: &str) -> Option<String> {
        let p = Path::new(raw_path);
        let rel = if p.is_absolute() {
            p.strip_prefix(&self.mountpoint).ok()?
        } else {
            p
        };
        let mut parts = Vec::new();
        for comp in rel.components() {
            match comp {
                std::path::Component::Normal(s) => parts.push(s.to_string_lossy().into_owned()),
                std::path::Component::CurDir => {}
                _ => return None,
            }
        }
        Some(parts.join("/"))
    }

    fn evaluate_path_status(&self, raw_path: &str) -> PathStatusEntry {
        let Some(rel_path) = self.resolve_rel_path(raw_path) else {
            return PathStatusEntry {
                path: raw_path.to_string(),
                rel_path: None,
                item_id: None,
                kind: None,
                sync_state: PathSyncState::OutsideMount,
                display_label: PathSyncState::OutsideMount.display_label().to_string(),
                emblem: None,
                available_offline: false,
                has_pending_changes: false,
                has_conflict: false,
                size_bytes: None,
                modified_at: None,
            };
        };

        if !rel_path.is_empty() && is_ignored_path(&rel_path) {
            return PathStatusEntry {
                path: raw_path.to_string(),
                rel_path: Some(rel_path),
                item_id: None,
                kind: None,
                sync_state: PathSyncState::Ignored,
                display_label: PathSyncState::Ignored.display_label().to_string(),
                emblem: None,
                available_offline: false,
                has_pending_changes: false,
                has_conflict: false,
                size_bytes: None,
                modified_at: None,
            };
        }

        let acct_opt = self.account.read().ok().and_then(|g| g.clone());
        let Some(acct) = acct_opt else {
            return PathStatusEntry {
                path: raw_path.to_string(),
                rel_path: Some(rel_path),
                item_id: None,
                kind: None,
                sync_state: PathSyncState::OnlineOnly,
                display_label: PathSyncState::OnlineOnly.display_label().to_string(),
                emblem: PathSyncState::OnlineOnly.emblem_name().map(str::to_string),
                available_offline: false,
                has_pending_changes: false,
                has_conflict: false,
                size_bytes: None,
                modified_at: None,
            };
        };

        let pending = acct.storage.list_pending_changes().unwrap_or_default();
        let conflicts = acct.storage.list_conflicts().unwrap_or_default();

        // Mount root summary: reflects global conflicts / pending state.
        if rel_path.is_empty() {
            let has_conflict = !conflicts.is_empty();
            let has_pending = !pending.is_empty();
            let sync_state = if has_conflict {
                PathSyncState::Conflict
            } else if has_pending {
                PathSyncState::PendingChanges
            } else {
                PathSyncState::Cached
            };
            return PathStatusEntry {
                path: raw_path.to_string(),
                rel_path: Some(String::new()),
                item_id: None,
                kind: Some("folder".to_string()),
                sync_state,
                display_label: sync_state.display_label().to_string(),
                emblem: sync_state.emblem_name().map(str::to_string),
                available_offline: false,
                has_pending_changes: has_pending,
                has_conflict,
                size_bytes: None,
                modified_at: None,
            };
        }

        let remote_item = acct
            .storage
            .get_remote_item_by_path(&rel_path)
            .ok()
            .flatten();

        let item_id = remote_item.as_ref().map(|i| i.id.clone());
        let has_conflict = conflicts.iter().any(|c| {
            c.local_path == rel_path || item_id.as_deref().is_some_and(|id| c.item_id == id)
        });
        let has_pending = pending.iter().any(|p| {
            p.local_path.as_deref() == Some(rel_path.as_str())
                || item_id
                    .as_deref()
                    .is_some_and(|id| p.item_id.as_deref() == Some(id))
        });

        let (available_offline, hydration) = if let Some(ref id) = item_id {
            let avail = acct
                .content_cache
                .is_effectively_available_offline(id)
                .unwrap_or(false);
            let hyd = acct
                .content_cache
                .item_state(id)
                .unwrap_or(ItemHydrationState::OnlineOnly);
            (avail, hyd)
        } else {
            (false, ItemHydrationState::OnlineOnly)
        };

        let sync_state = if has_conflict {
            PathSyncState::Conflict
        } else if has_pending {
            PathSyncState::PendingChanges
        } else {
            match hydration {
                ItemHydrationState::AvailableOffline => PathSyncState::AvailableOffline,
                ItemHydrationState::AvailableOfflinePending => PathSyncState::Downloading,
                ItemHydrationState::Cached => PathSyncState::Cached,
                ItemHydrationState::OnlineOnly => PathSyncState::OnlineOnly,
            }
        };

        PathStatusEntry {
            path: raw_path.to_string(),
            rel_path: Some(rel_path),
            item_id,
            kind: remote_item.as_ref().map(|i| i.kind.clone()),
            sync_state,
            display_label: sync_state.display_label().to_string(),
            emblem: sync_state.emblem_name().map(str::to_string),
            available_offline,
            has_pending_changes: has_pending,
            has_conflict,
            size_bytes: remote_item.as_ref().map(|i| i.size_bytes.max(0) as u64),
            modified_at: remote_item.and_then(|i| i.modified_at),
        }
    }

    fn dispatch_open_ui(&self, tab: UiTab) -> OpenUiResult {
        let tray = self.tray_mode.snapshot();
        let target = if self.leases.is_active(OFFLINE_MANAGER_UI_PLUGIN_ID) {
            OpenUiTarget::ExistingOfflineManager
        } else if tray.omarchy_active {
            OpenUiTarget::OmarchyPanel
        } else {
            OpenUiTarget::SpawnNeeded
        };

        if target != OpenUiTarget::SpawnNeeded {
            self.publish_event(IpcEvent::OpenUiRequested { tab, target });
        }

        OpenUiResult {
            handled_by: target,
            tab,
            omarchy_active: tray.omarchy_active,
        }
    }
}

struct DaemonOsSyncAdapter {
    daemon: Arc<DaemonState>,
}

impl OsSyncAdapter for DaemonOsSyncAdapter {
    fn on_tree_reconciled(&self, batch: &TreeChangeBatch) -> outpost_drive_core::Result<()> {
        #[cfg(target_os = "linux")]
        if let Ok(guard) = self.daemon.fuse_adapter.lock() {
            if let Some(ref adapter) = *guard {
                let _ = adapter.on_tree_reconciled(batch);
            }
        }
        let token = self.daemon.bump_state_token();
        let paths: Vec<String> = batch
            .upserted
            .iter()
            .take(128)
            .map(|i| self.daemon.mountpoint.join(&i.path).display().to_string())
            .collect();
        self.daemon.publish_event(IpcEvent::ItemStatusChanged {
            state_token: token,
            paths,
        });
        self.daemon.publish_status_changed();
        Ok(())
    }

    fn on_revocation_started(&self, _reason: Option<&str>) -> outpost_drive_core::Result<()> {
        #[cfg(target_os = "linux")]
        self.daemon.trigger_immediate_fuse_unmount();
        Ok(())
    }

    fn on_account_locked(&self, reason: Option<&str>) -> outpost_drive_core::Result<()> {
        #[cfg(target_os = "linux")]
        self.daemon.trigger_immediate_fuse_unmount();
        if let Ok(mut c) = self.daemon.counters.write() {
            c.state = "locked".to_string();
            c.online = false;
            c.locked = true;
            c.lock_reason = reason.map(str::to_string);
            c.signed_in = false;
        }
        self.daemon.bump_state_token();
        Ok(())
    }

    fn on_account_wiped(&self, reason: Option<&str>) -> outpost_drive_core::Result<()> {
        #[cfg(target_os = "linux")]
        self.daemon.trigger_immediate_fuse_unmount();
        if let Ok(mut c) = self.daemon.counters.write() {
            c.state = "signed_out".to_string();
            c.online = false;
            c.locked = false;
            c.lock_reason = reason.map(str::to_string);
            c.signed_in = false;
        }
        self.daemon.bump_state_token();
        Ok(())
    }

    fn on_protocol_too_old(&self, min_revision: u32) -> outpost_drive_core::Result<()> {
        if let Ok(mut c) = self.daemon.counters.write() {
            c.last_error = Some(format!(
                "Outpost Drive is too old for this Instance (requires protocol revision >= {min_revision})"
            ));
        }
        self.daemon.publish_status_changed();
        Ok(())
    }
}

struct DaemonDbusBridge {
    daemon: Arc<DaemonState>,
}

impl DbusDaemonBridge for DaemonDbusBridge {
    fn open_ui(&self, tab: UiTab) -> OpenUiTarget {
        self.daemon.dispatch_open_ui(tab).handled_by
    }

    fn status_json(&self) -> String {
        serde_json::to_string(&self.daemon.build_daemon_status())
            .unwrap_or_else(|_| "{}".to_string())
    }
}

struct DaemonIpcHandler {
    daemon: Arc<DaemonState>,
    runtime_handle: tokio::runtime::Handle,
}

impl IpcHandler for DaemonIpcHandler {
    fn handle_request<'a>(
        &'a self,
        ctx: RequestContext,
        request: IpcRequest,
    ) -> Pin<Box<dyn Future<Output = std::result::Result<serde_json::Value, IpcError>> + Send + 'a>>
    {
        Box::pin(async move {
            match request {
                IpcRequest::GetStatus => {
                    Ok(serde_json::to_value(self.daemon.build_daemon_status())?)
                }
                IpcRequest::GetStatusBatch(params) => {
                    let items: Vec<PathStatusEntry> = params
                        .paths
                        .iter()
                        .map(|p| self.daemon.evaluate_path_status(p))
                        .collect();
                    Ok(serde_json::to_value(StatusBatchResult {
                        mountpoint: self.daemon.mountpoint.display().to_string(),
                        state_token: self.daemon.state_token.load(Ordering::SeqCst),
                        items,
                    })?)
                }
                IpcRequest::GetActions(params) => {
                    let statuses: Vec<PathStatusEntry> = params
                        .paths
                        .iter()
                        .map(|p| self.daemon.evaluate_path_status(p))
                        .collect();
                    let actions = build_context_actions(&statuses);
                    Ok(serde_json::to_value(ActionsResult { actions })?)
                }
                IpcRequest::RegisterRoots(params) => {
                    if let Ok(mut map) = self.daemon.registered_roots.lock() {
                        map.insert(
                            ctx.conn_id,
                            (params.client_id.clone(), params.roots.clone()),
                        );
                    }
                    Ok(serde_json::to_value(RegisterRootsResult {
                        client_id: params.client_id,
                        registered: params.roots,
                        mountpoint: self.daemon.mountpoint.display().to_string(),
                    })?)
                }
                IpcRequest::PerformAction(params) => {
                    let res = self
                        .handle_perform_action(params.action, &params.paths)
                        .await?;
                    Ok(serde_json::to_value(res)?)
                }
                IpcRequest::OpenUi(params) => {
                    let res = self.daemon.dispatch_open_ui(params.tab);
                    Ok(serde_json::to_value(res)?)
                }
                IpcRequest::LeasePlugin(params) => {
                    let (active, expires_at_unix, lease_changed) = if params.release {
                        let changed = self.daemon.leases.release(&params.plugin_id, ctx.conn_id);
                        (false, None, changed)
                    } else {
                        let (exp, changed) = self.daemon.leases.acquire(
                            &params.plugin_id,
                            params.kind,
                            ctx.conn_id,
                            params.ttl_secs,
                        );
                        (true, Some(exp), changed)
                    };
                    let (tray_mode, tray_changed) = self.daemon.tray_mode.refresh_now();
                    if tray_changed {
                        self.daemon.publish_event(IpcEvent::TrayModeChanged {
                            tray_mode: tray_mode.clone(),
                        });
                    }
                    if lease_changed {
                        self.daemon.tray_mode.notify_change();
                    }
                    Ok(serde_json::to_value(LeasePluginResult {
                        plugin_id: params.plugin_id,
                        active,
                        expires_at_unix,
                        tray_mode,
                    })?)
                }
                IpcRequest::ListConflicts => {
                    let acct = self.require_account()?;
                    let conflicts = acct
                        .storage
                        .list_conflicts()
                        .map_err(|e| IpcError::InvalidRequest(e.to_string()))?
                        .into_iter()
                        .map(conflict_to_summary)
                        .collect();
                    Ok(serde_json::to_value(ListConflictsResult { conflicts })?)
                }
                IpcRequest::ResolveConflict(params) => {
                    let acct = self.require_account()?;
                    let access_token = self.current_access_token(&acct)?;
                    let strategy = match params.resolution {
                        ConflictResolutionChoice::KeepMine => ConflictResolution::KeepMine,
                        ConflictResolutionChoice::KeepServer => ConflictResolution::KeepServer,
                        ConflictResolutionChoice::KeepBoth => ConflictResolution::KeepBoth,
                    };
                    let (resolved_count, failed) = if params.all {
                        let conflict_ids: Vec<String> = acct
                            .storage
                            .list_conflicts()
                            .map_err(|e| IpcError::InvalidRequest(e.to_string()))?
                            .into_iter()
                            .map(|c| c.id)
                            .collect();
                        let report = acct
                            .offline_engine
                            .resolve_conflicts_bulk(&access_token, &conflict_ids, strategy)
                            .await
                            .map_err(|e| IpcError::InvalidRequest(e.to_string()))?;
                        (
                            report.resolved.len(),
                            report
                                .failed
                                .into_iter()
                                .map(|(id, msg)| format!("{id}: {msg}"))
                                .collect(),
                        )
                    } else {
                        let id = params.conflict_id.ok_or_else(|| {
                            IpcError::InvalidRequest(
                                "resolve_conflict requires conflict_id or all=true".to_string(),
                            )
                        })?;
                        acct.offline_engine
                            .resolve_conflict(&access_token, &id, strategy)
                            .await
                            .map_err(|e| IpcError::InvalidRequest(e.to_string()))?;
                        (1, Vec::new())
                    };
                    let token = self.daemon.bump_state_token();
                    let (_, conflicts_count) = self.daemon.storage_counts();
                    self.daemon.publish_event(IpcEvent::ConflictsChanged {
                        conflicts_count,
                        state_token: token,
                    });
                    self.daemon.publish_status_changed();
                    Ok(serde_json::to_value(ResolveConflictResult {
                        resolved_count,
                        failed,
                    })?)
                }
                IpcRequest::ListShares(params) => {
                    let acct = self.require_account()?;
                    let access_token = self.current_access_token(&acct)?;
                    let shares = match params.lifecycle.as_deref() {
                        Some("archived") => {
                            acct.shares_client
                                .list_share_links_page(
                                    &access_token,
                                    &outpost_drive_core::ListShareLinksOptions {
                                        lifecycle: Some(ShareLinkLifecycle::Archived),
                                        ..Default::default()
                                    },
                                )
                                .await
                                .map_err(|e| IpcError::InvalidRequest(e.to_string()))?
                                .items
                        }
                        _ => acct
                            .shares_client
                            .list_current_share_links(&access_token, None)
                            .await
                            .map_err(|e| IpcError::InvalidRequest(e.to_string()))?,
                    };
                    Ok(serde_json::to_value(ListSharesResult { shares })?)
                }
                IpcRequest::CreateShare(params) => {
                    let acct = self.require_account()?;
                    let access_token = self.current_access_token(&acct)?;
                    let item_id = if let Some(id) = params.item_id {
                        id
                    } else if let Some(path) = params.path {
                        let rel = self.daemon.resolve_rel_path(&path).ok_or_else(|| {
                            IpcError::InvalidRequest(
                                "path is outside Outpost Drive mount".to_string(),
                            )
                        })?;
                        acct.storage
                            .get_remote_item_by_path(&rel)
                            .map_err(|e| IpcError::InvalidRequest(e.to_string()))?
                            .ok_or_else(|| {
                                IpcError::InvalidRequest(format!("Drive item not found: {rel}"))
                            })?
                            .id
                    } else {
                        return Err(IpcError::InvalidRequest(
                            "create_share requires path or item_id".to_string(),
                        ));
                    };
                    let mut req = CreateShareLinkRequest::new(item_id);
                    if let Some(label) = params.label {
                        req = req.with_label(label);
                    }
                    if let Some(exp) = params.expires_at {
                        req = req.with_expires_at(exp);
                    }
                    if let Some(pw) = params.password {
                        req = req.with_password(pw);
                    }
                    let share = acct
                        .shares_client
                        .create_share_link(&access_token, &req)
                        .await
                        .map_err(|e| IpcError::InvalidRequest(e.to_string()))?;
                    let copyable_url = acct.shares_client.copyable_url_for(&share);
                    Ok(serde_json::to_value(CreateShareResult {
                        share,
                        copyable_url,
                    })?)
                }
                IpcRequest::RevokeShare(params) => {
                    let acct = self.require_account()?;
                    let access_token = self.current_access_token(&acct)?;
                    acct.shares_client
                        .revoke_share_link(&access_token, &params.share_id)
                        .await
                        .map_err(|e| IpcError::InvalidRequest(e.to_string()))?;
                    Ok(serde_json::to_value(RevokeShareResult {
                        share_id: params.share_id,
                        revoked: true,
                    })?)
                }
                IpcRequest::SyncControl(params) => {
                    let res = match params.command {
                        SyncControlCommand::Pause => {
                            if let Ok(mut c) = self.daemon.counters.write() {
                                c.paused = true;
                                c.state = "paused".to_string();
                            }
                            self.daemon.publish_status_changed();
                            SyncControlResult {
                                paused: true,
                                message: "Sync paused".to_string(),
                            }
                        }
                        SyncControlCommand::Resume => {
                            if let Ok(mut c) = self.daemon.counters.write() {
                                c.paused = false;
                                c.state = "syncing".to_string();
                            }
                            self.daemon.sync_wake.notify_one();
                            self.daemon.publish_status_changed();
                            SyncControlResult {
                                paused: false,
                                message: "Sync resumed".to_string(),
                            }
                        }
                        SyncControlCommand::SyncNow { path } => {
                            if let (Some(raw_path), Ok(acct)) = (path, self.require_account()) {
                                if let Some(rel) = self.daemon.resolve_rel_path(&raw_path) {
                                    if let Ok(token) = self.current_access_token(&acct) {
                                        let _ = acct
                                            .content_cache
                                            .sync_now(&token, Some(rel.as_str()))
                                            .await;
                                    }
                                }
                            }
                            self.daemon.sync_wake.notify_one();
                            let paused = self
                                .daemon
                                .counters
                                .read()
                                .map(|c| c.paused)
                                .unwrap_or(false);
                            SyncControlResult {
                                paused,
                                message: "Sync triggered".to_string(),
                            }
                        }
                    };
                    Ok(serde_json::to_value(res)?)
                }
                IpcRequest::CacheStatus => {
                    let acct = self.require_account()?;
                    let status = compute_cache_status(&acct)
                        .map_err(|e| IpcError::InvalidRequest(e.to_string()))?;
                    Ok(serde_json::to_value(status)?)
                }
                IpcRequest::FreeUpSpace(params) => {
                    let acct = self.require_account()?;
                    let report = if let Some(raw_path) = params.path {
                        let rel = self.daemon.resolve_rel_path(&raw_path).ok_or_else(|| {
                            IpcError::InvalidRequest(
                                "path is outside Outpost Drive mount".to_string(),
                            )
                        })?;
                        acct.content_cache
                            .free_up_space_path(&rel)
                            .map_err(|e| IpcError::InvalidRequest(e.to_string()))?
                    } else {
                        acct.content_cache
                            .free_up_space_global()
                            .map_err(|e| IpcError::InvalidRequest(e.to_string()))?
                    };
                    self.daemon.bump_state_token();
                    self.daemon.publish_status_changed();
                    Ok(serde_json::to_value(FreeUpSpaceResult {
                        freed_bytes: report
                            .freed_auto_cache_bytes
                            .saturating_add(report.freed_offline_bytes),
                        unmarked_offline: report.unmarked_items,
                        evicted_blocks: 0,
                    })?)
                }
                IpcRequest::MountControl(params) => {
                    match params.command {
                        MountControlCommand::Status => {}
                        MountControlCommand::Unmount => {
                            #[cfg(target_os = "linux")]
                            {
                                let daemon = Arc::clone(&self.daemon);
                                let _ = tokio::task::spawn_blocking(move || {
                                    daemon.finalize_unmount_blocking();
                                })
                                .await;
                            }
                            self.daemon.publish_status_changed();
                        }
                        MountControlCommand::Mount => {
                            #[cfg(target_os = "linux")]
                            {
                                let acct = self.require_account()?;
                                let daemon = Arc::clone(&self.daemon);
                                let rt = self.runtime_handle.clone();
                                tokio::task::spawn_blocking(move || {
                                    daemon.mount_account_blocking(&acct, rt)
                                })
                                .await
                                .map_err(|e| IpcError::InvalidRequest(e.to_string()))?
                                .map_err(|e| IpcError::InvalidRequest(e.to_string()))?;
                            }
                            self.daemon.publish_status_changed();
                        }
                    }
                    Ok(serde_json::to_value(MountControlResult {
                        mountpoint: self.daemon.mountpoint.display().to_string(),
                        mounted: self.daemon.mounted.load(Ordering::SeqCst),
                    })?)
                }
                IpcRequest::Subscribe(_) => Err(IpcError::InvalidRequest(
                    "subscribe is handled by the IPC server".to_string(),
                )),
            }
        })
    }

    fn on_client_subscribed(&self, ctx: RequestContext, roots: &[String]) {
        if !roots.is_empty() {
            if let Ok(mut map) = self.daemon.registered_roots.lock() {
                map.insert(
                    ctx.conn_id,
                    (format!("sub-{}", ctx.conn_id), roots.to_vec()),
                );
            }
        }
    }

    fn on_client_disconnected(&self, conn_id: u64) {
        if let Ok(mut map) = self.daemon.registered_roots.lock() {
            map.remove(&conn_id);
        }
        let lease_changed = self.daemon.leases.release_connection(conn_id);
        if lease_changed {
            let (tray_mode, tray_changed) = self.daemon.tray_mode.refresh_now();
            if tray_changed {
                self.daemon
                    .publish_event(IpcEvent::TrayModeChanged { tray_mode });
            }
            self.daemon.tray_mode.notify_change();
        }
    }
}

impl DaemonIpcHandler {
    fn require_account(&self) -> std::result::Result<Arc<ActiveAccountRuntime>, IpcError> {
        self.daemon
            .account
            .read()
            .ok()
            .and_then(|g| g.clone())
            .ok_or_else(|| {
                IpcError::InvalidRequest("not signed in to an Outpost Instance".to_string())
            })
    }

    fn current_access_token(
        &self,
        acct: &ActiveAccountRuntime,
    ) -> std::result::Result<String, IpcError> {
        acct.keystore
            .load(&acct.account_key)
            .map_err(|e| IpcError::InvalidRequest(e.to_string()))?
            .map(|c| c.access_token.expose_secret().to_string())
            .ok_or_else(|| IpcError::InvalidRequest("no stored credentials".to_string()))
    }

    async fn handle_perform_action(
        &self,
        action: ContextActionId,
        paths: &[String],
    ) -> std::result::Result<PerformActionResult, IpcError> {
        match action {
            ContextActionId::ResolveConflicts => {
                self.daemon.dispatch_open_ui(UiTab::Conflicts);
                Ok(PerformActionResult {
                    action,
                    affected: paths.len(),
                    share_url: None,
                    message: Some("Opened conflicts view".to_string()),
                })
            }
            ContextActionId::MakeAvailableOffline => {
                let acct = self.require_account()?;
                let mut affected = 0usize;
                for raw in paths {
                    if let Some(rel) = self.daemon.resolve_rel_path(raw) {
                        if !rel.is_empty()
                            && acct
                                .content_cache
                                .mark_available_offline_by_path(&rel)
                                .is_ok()
                        {
                            affected += 1;
                        }
                    }
                }
                self.daemon.bump_state_token();
                self.daemon.sync_wake.notify_one();
                self.daemon.publish_status_changed();
                Ok(PerformActionResult {
                    action,
                    affected,
                    share_url: None,
                    message: None,
                })
            }
            ContextActionId::FreeUpSpace => {
                let acct = self.require_account()?;
                let mut affected = 0usize;
                for raw in paths {
                    if let Some(rel) = self.daemon.resolve_rel_path(raw) {
                        if !rel.is_empty() && acct.content_cache.free_up_space_path(&rel).is_ok() {
                            affected += 1;
                        }
                    }
                }
                self.daemon.bump_state_token();
                self.daemon.publish_status_changed();
                Ok(PerformActionResult {
                    action,
                    affected,
                    share_url: None,
                    message: None,
                })
            }
            ContextActionId::CopyShareLink => {
                let acct = self.require_account()?;
                let access_token = self.current_access_token(&acct)?;
                let first = paths.first().ok_or_else(|| {
                    IpcError::InvalidRequest("copy_share_link requires one path".to_string())
                })?;
                let rel = self.daemon.resolve_rel_path(first).ok_or_else(|| {
                    IpcError::InvalidRequest("path is outside Outpost Drive mount".to_string())
                })?;
                let item = acct
                    .storage
                    .get_remote_item_by_path(&rel)
                    .map_err(|e| IpcError::InvalidRequest(e.to_string()))?
                    .ok_or_else(|| {
                        IpcError::InvalidRequest(format!("Drive item not found: {rel}"))
                    })?;
                let share = acct
                    .shares_client
                    .create_share_link(&access_token, &CreateShareLinkRequest::new(item.id))
                    .await
                    .map_err(|e| IpcError::InvalidRequest(e.to_string()))?;
                let share_url = acct.shares_client.copyable_url_for(&share);
                Ok(PerformActionResult {
                    action,
                    affected: 1,
                    share_url,
                    message: None,
                })
            }
            ContextActionId::SyncNow => {
                self.daemon.sync_wake.notify_one();
                Ok(PerformActionResult {
                    action,
                    affected: paths.len(),
                    share_url: None,
                    message: Some("Sync triggered".to_string()),
                })
            }
        }
    }
}

fn build_context_actions(statuses: &[PathStatusEntry]) -> Vec<ContextAction> {
    let in_mount: Vec<&PathStatusEntry> = statuses
        .iter()
        .filter(|s| {
            !matches!(
                s.sync_state,
                PathSyncState::OutsideMount | PathSyncState::Ignored
            )
        })
        .collect();

    if in_mount.is_empty() {
        return Vec::new();
    }

    let mut actions = Vec::new();
    let any_not_offline = in_mount.iter().any(|s| !s.available_offline);
    if any_not_offline {
        actions.push(ContextAction {
            id: ContextActionId::MakeAvailableOffline,
            label: "Make Available Offline".to_string(),
            enabled: true,
            reason: None,
        });
    }

    let any_evictable = in_mount
        .iter()
        .any(|s| s.available_offline || matches!(s.sync_state, PathSyncState::Cached));
    if any_evictable {
        let blocked_by_pending = in_mount.iter().all(|s| s.has_pending_changes);
        actions.push(ContextAction {
            id: ContextActionId::FreeUpSpace,
            label: "Free Up Space".to_string(),
            enabled: !blocked_by_pending,
            reason: blocked_by_pending
                .then(|| "Wait for Pending Changes to finish syncing first".to_string()),
        });
    }

    if in_mount.len() == 1 && in_mount[0].item_id.is_some() {
        actions.push(ContextAction {
            id: ContextActionId::CopyShareLink,
            label: "Copy Share Link".to_string(),
            enabled: true,
            reason: None,
        });
    }

    if in_mount.iter().any(|s| s.has_conflict) {
        actions.push(ContextAction {
            id: ContextActionId::ResolveConflicts,
            label: "Resolve conflicts".to_string(),
            enabled: true,
            reason: None,
        });
    }

    actions
}

fn compute_cache_status(
    acct: &ActiveAccountRuntime,
) -> outpost_drive_core::Result<CacheStatusResult> {
    let snap = acct.content_cache.cap_snapshot()?;
    let offline_files = acct.storage.list_offline_files()?;
    let available_offline_bytes: u64 = offline_files
        .iter()
        .fold(0u64, |acc, f| acc.saturating_add(f.size_bytes));
    let offline_items_count = acct.storage.list_available_offline_marks()?.len();
    Ok(CacheStatusResult {
        auto_cache_bytes: snap.current_auto_cache_bytes,
        available_offline_bytes,
        effective_cap_bytes: snap.effective_cap_bytes,
        raw_cap_bytes: snap.raw_cap_bytes,
        filesystem_free_bytes: snap.filesystem_free_bytes,
        auto_cache_paused: snap.auto_cache_paused,
        offline_items_count,
    })
}

fn conflict_to_summary(c: ConflictRecord) -> ConflictSummary {
    ConflictSummary {
        id: c.id,
        item_id: c.item_id,
        local_path: c.local_path,
        server_copy_path: c.server_copy_path,
        local_modified_at: c.local_modified_at.map(|v| v.to_string()),
        server_modified_at: c.server_modified_at.map(|v| v.to_string()),
        server_device_name: c.server_device_name,
        server_source: c.server_source,
        reason: c.reason,
        created_at: c.created_at,
    }
}

/// Runs the Outpost Drive daemon until `SIGTERM` / `SIGINT` or cancellation.
pub async fn run_daemon(opts: DaemonOptions) -> Result<()> {
    // 1. Single-instance lock in the private runtime directory.
    let lock_path = opts
        .socket_path
        .parent()
        .map(|p| p.join(DAEMON_LOCK_FILENAME))
        .unwrap_or_else(|| PathBuf::from(DAEMON_LOCK_FILENAME));
    let _instance_lock = InstanceLock::acquire(&lock_path)?;

    // 2. Load config & merge CLI overrides.
    let mut cfg = DriveAppConfig::load_or_default(&opts.config_path)?;
    if let Some(ref mp) = opts.mountpoint {
        cfg.mountpoint = Some(mp.clone());
    }
    if let Some(ref url) = opts.server_url {
        cfg.instance_url = Some(url.clone());
    }
    if let Some(ref uid) = opts.user_id {
        cfg.user_id = Some(uid.clone());
    }
    if let Some(ref ca) = opts.ca_cert_path {
        cfg.ca_cert_path = Some(ca.clone());
    }
    if opts.allow_file_keystore {
        cfg.allow_file_keystore = true;
    }
    if let Some(ref kp) = opts.keystore_path {
        cfg.keystore_path = Some(kp.clone());
    }
    if let Some(ref cred) = opts.systemd_credential_name {
        cfg.systemd_credential_name = Some(cred.clone());
    }

    let mountpoint = cfg.resolved_mountpoint()?;
    let storage_roots = StorageRoots::from_xdg_env()?;

    let env_tray = std::env::var(ENV_TRAY_MODE).ok();
    let configured_tray_mode =
        resolve_configured_tray_mode(opts.tray_mode_override, env_tray.as_deref(), cfg.tray.mode);

    let leases = PluginLeaseRegistry::default();
    let probe: Arc<dyn OmarchyProbe> = Arc::new(CommandOmarchyProbe::new(&opts.omarchy_shell_bin));
    let tray_mode = TrayModeController::new(
        configured_tray_mode,
        opts.omarchy_shell_json_path.clone(),
        probe,
        leases.clone(),
    );

    let daemon = Arc::new(DaemonState {
        mountpoint: mountpoint.clone(),
        listen_prepare_for_sleep: opts.listen_prepare_for_sleep,
        mounted: AtomicBool::new(false),
        state_token: AtomicU64::new(1),
        counters: RwLock::new(DaemonSyncCounters::default()),
        account: RwLock::new(None),
        #[cfg(target_os = "linux")]
        mount_handle: Mutex::new(None),
        #[cfg(target_os = "linux")]
        fuse_adapter: Mutex::new(None),
        leases,
        tray_mode: Arc::clone(&tray_mode),
        registered_roots: Mutex::new(BTreeMap::new()),
        ipc_handle: RwLock::new(None),
        sync_wake: Arc::new(Notify::new()),
    });

    // 3. Resolve account & keystore, resume any interrupted revocation, and mount FUSE3
    //    strictly BEFORE sending sd_notify("READY=1").
    let maybe_account_key = resolve_active_account_key(&cfg, &storage_roots)?;
    let mut active_runtime: Option<Arc<ActiveAccountRuntime>> = None;

    if let Some(account_key) = maybe_account_key {
        let keystore = Arc::new(open_configured_keystore(
            &cfg,
            &storage_roots,
            opts.passphrase_env.as_deref(),
        )?);
        let storage = Arc::new(AccountStorage::open(&storage_roots, &account_key)?);

        let mut client_cfg = DriveClientConfig::new(account_key.instance_url.clone()).with_device(
            DeviceMetadata::current(
                DeviceMetadata::default_device_name(),
                env!("CARGO_PKG_VERSION"),
            ),
        );
        if let Some(ref ca) = cfg.ca_cert_path {
            client_cfg = client_cfg.with_ca_cert(ca);
        }
        let client = DriveHttpClient::new(client_cfg)?;
        let local_content = LocalContentStore::new(storage.paths().clone());
        let content_store: Arc<dyn ContentStore> = Arc::new(local_content);
        let os_adapter: Arc<dyn OsSyncAdapter> = Arc::new(DaemonOsSyncAdapter {
            daemon: Arc::clone(&daemon),
        });

        // Finish any interrupted wipe/lock BEFORE mounting.
        let coord = RevocationCoordinator::new(
            &client,
            keystore.as_ref().as_ref(),
            &account_key,
            &storage,
            &content_store,
            &os_adapter,
        );
        if coord.resume_pending_revocation()?.is_some() {
            // Revocation resumed and completed; remain unmounted.
        } else if storage.lock_status()?.locked {
            if let Ok(mut c) = daemon.counters.write() {
                let lock = storage.lock_status()?;
                c.state = "locked".to_string();
                c.locked = true;
                c.lock_reason = lock.reason;
                c.signed_in = false;
                c.instance_url = Some(account_key.instance_url.to_string());
                c.user_id = Some(account_key.user_id.clone());
            }
        } else if let Some(creds) = keystore.load(&account_key)? {
            let content_cache = Arc::new(ContentCache::new(
                client.clone(),
                Arc::clone(&storage),
                CacheConfig::default(),
            )?);
            let offline_engine = Arc::new(OfflineWriteEngine::new(
                client.clone(),
                Arc::clone(&storage),
                Arc::clone(&content_store),
                ReplayConfig::default(),
            ));
            let shares_client = ShareLinksClient::new(client.clone());

            #[cfg(target_os = "linux")]
            let access_provider = Arc::new(StaticAccessProvider::online(
                creds.access_token.expose_secret().to_string(),
            ));
            #[cfg(not(target_os = "linux"))]
            let _ = &creds;

            let runtime = Arc::new(ActiveAccountRuntime {
                account_key: account_key.clone(),
                client,
                keystore,
                storage,
                content_store,
                content_cache,
                offline_engine,
                shares_client,
                #[cfg(target_os = "linux")]
                access_provider,
            });

            if let Ok(mut guard) = daemon.account.write() {
                *guard = Some(Arc::clone(&runtime));
            }
            if let Ok(mut c) = daemon.counters.write() {
                c.state = "idle".to_string();
                c.signed_in = true;
                c.locked = false;
                c.instance_url = Some(account_key.instance_url.to_string());
                c.user_id = Some(account_key.user_id.clone());
            }

            // Offline-first FUSE3 mount MUST succeed BEFORE binding readiness & sd_notify(READY=1).
            #[cfg(target_os = "linux")]
            {
                let daemon_for_mount = Arc::clone(&daemon);
                let runtime_for_mount = Arc::clone(&runtime);
                let handle = tokio::runtime::Handle::current();
                tokio::task::spawn_blocking(move || {
                    daemon_for_mount.mount_account_blocking(&runtime_for_mount, handle)
                })
                .await
                .map_err(|e| CliError::Config(format!("mount task panicked: {e}")))??;
            }

            active_runtime = Some(runtime);
        }
    }

    // 4. Bind the 0600 NDJSON Unix-domain socket IPC server.
    let handler = Arc::new(DaemonIpcHandler {
        daemon: Arc::clone(&daemon),
        runtime_handle: tokio::runtime::Handle::current(),
    });
    let ipc_server: IpcServerHandle =
        IpcServer::start(&opts.socket_path, handler, IpcServerConfig::default())?;

    // Wire event publishing without transferring ownership of IpcServerHandle.
    let ipc_handle = Arc::new(tokio::sync::Mutex::new(Some(ipc_server)));
    {
        let ipc_for_pub = Arc::clone(&ipc_handle);
        let publisher = Arc::new(IpcEventPublisher {
            publish_fn: Box::new(move |event| {
                if let Ok(guard) = ipc_for_pub.try_lock() {
                    if let Some(ref srv) = *guard {
                        return srv.publish_event(event);
                    }
                }
                0
            }),
        });
        if let Ok(mut g) = daemon.ipc_handle.write() {
            *g = Some(publisher);
        }
    }

    // 5. Start live tray_mode watcher (inotify on shell.json + lease deadlines).
    let shutdown = CancellationToken::new();
    let tray_daemon = Arc::clone(&daemon);
    let tray_watcher = tray_mode.spawn_watcher(
        shutdown.clone(),
        Arc::new(move |snap| {
            tray_daemon.publish_event(IpcEvent::TrayModeChanged { tray_mode: snap });
        }),
    );

    // 6. Optional session D-Bus well-known name (never fatal when bus is absent).
    let _dbus_handle = if opts.enable_dbus {
        let bridge = Arc::new(DaemonDbusBridge {
            daemon: Arc::clone(&daemon),
        });
        match try_register_session_dbus(&opts.dbus_name, bridge).await {
            Ok(handle) => handle,
            Err(err) => {
                eprintln!("outpost-drive: session D-Bus registration skipped: {err}");
                None
            }
        }
    } else {
        None
    };

    // 7. Notify systemd READY=1 strictly AFTER mount succeeded and IPC is listening.
    let _ = sd_notify::notify_ready();

    // 8. Spawn background offline-first sync + SSE + replay supervisor loop.
    let sync_task = active_runtime.map(|acct| {
        let sync_daemon = Arc::clone(&daemon);
        let sync_shutdown = shutdown.clone();
        tokio::spawn(async move {
            run_sync_supervisor(sync_daemon, acct, sync_shutdown).await;
        })
    });

    // 9. Wait for SIGTERM / SIGINT for clean unmount and teardown.
    wait_for_shutdown_signal().await;

    let _ = sd_notify::notify_stopping();
    shutdown.cancel();

    if let Some(task) = sync_task {
        let _ = task.await;
    }
    let _ = tray_watcher.await;

    if let Ok(mut g) = daemon.ipc_handle.write() {
        *g = None;
    }
    let srv_to_close = ipc_handle.lock().await.take();
    if let Some(srv) = srv_to_close {
        srv.shutdown().await;
    }

    #[cfg(target_os = "linux")]
    {
        let daemon_for_unmount = Arc::clone(&daemon);
        let _ = tokio::task::spawn_blocking(move || {
            daemon_for_unmount.finalize_unmount_blocking();
        })
        .await;
    }

    Ok(())
}

async fn run_sync_supervisor(
    daemon: Arc<DaemonState>,
    acct: Arc<ActiveAccountRuntime>,
    shutdown: CancellationToken,
) {
    let os_adapter: Arc<dyn OsSyncAdapter> = Arc::new(DaemonOsSyncAdapter {
        daemon: Arc::clone(&daemon),
    });
    let sync_engine = SyncEngine::with_config(
        acct.client.clone(),
        Arc::clone(&acct.storage),
        Arc::clone(&acct.content_store),
        Arc::clone(&os_adapter),
        SyncConfig::default(),
    );

    let mut backoff = INITIAL_BACKOFF;

    loop {
        if shutdown.is_cancelled() {
            break;
        }

        let is_paused = daemon.counters.read().map(|c| c.paused).unwrap_or(false);
        if is_paused {
            tokio::select! {
                _ = shutdown.cancelled() => break,
                _ = daemon.sync_wake.notified() => continue,
            }
        }

        let Some(creds) = acct.keystore.load(&acct.account_key).ok().flatten() else {
            break;
        };
        let mut access_token = creds.access_token.expose_secret().to_string();

        #[cfg(target_os = "linux")]
        acct.access_provider.set_online(&access_token);

        if let Ok(mut c) = daemon.counters.write() {
            c.state = "syncing".to_string();
            c.last_error = None;
        }
        daemon.publish_status_changed();

        // Catch up delta/snapshot & open live SSE stream.
        let sse_result = sync_engine.sync_and_open_sse(&access_token).await;
        let mut sse_stream = match sse_result {
            Ok((_step, stream)) => {
                backoff = INITIAL_BACKOFF;
                if let Ok(mut c) = daemon.counters.write() {
                    c.online = true;
                    c.state = "idle".to_string();
                    c.last_error = None;
                }
                daemon.publish_status_changed();
                // Replay any queued offline writes cleanly on reconnect.
                let _ = acct.offline_engine.replay_all(&access_token).await;
                stream
            }
            Err(DriveError::ApiError { status: 401, .. }) => {
                match refresh_and_persist(
                    &acct.client,
                    acct.keystore.as_ref().as_ref(),
                    &acct.account_key,
                )
                .await
                {
                    Ok(rotated) => {
                        access_token = rotated.access_token.expose_secret().to_string();
                        #[cfg(target_os = "linux")]
                        acct.access_provider.set_online(&access_token);
                        continue;
                    }
                    Err(DriveError::OAuthInvalidGrant {
                        revocation_action, ..
                    }) => {
                        execute_confirmed_refresh_revocation(
                            &daemon,
                            &acct,
                            &os_adapter,
                            revocation_action,
                            Some("invalid_grant"),
                        )
                        .await;
                        break;
                    }
                    Err(err) => {
                        mark_offline_backoff(&daemon, &acct, &err.to_string());
                        if !sleep_or_wake(&shutdown, &daemon.sync_wake, backoff).await {
                            break;
                        }
                        backoff = (backoff * 2).min(MAX_BACKOFF);
                        continue;
                    }
                }
            }
            Err(DriveError::OAuthInvalidGrant {
                revocation_action, ..
            }) => {
                execute_confirmed_refresh_revocation(
                    &daemon,
                    &acct,
                    &os_adapter,
                    revocation_action,
                    Some("invalid_grant"),
                )
                .await;
                break;
            }
            Err(err) => {
                mark_offline_backoff(&daemon, &acct, &err.to_string());
                if !sleep_or_wake(&shutdown, &daemon.sync_wake, backoff).await {
                    break;
                }
                backoff = (backoff * 2).min(MAX_BACKOFF);
                continue;
            }
        };

        // Stream SSE events until disconnect, revocation, or shutdown.
        loop {
            let next_ev = tokio::select! {
                _ = shutdown.cancelled() => return,
                _ = daemon.sync_wake.notified() => {
                    let paused = daemon.counters.read().map(|c| c.paused).unwrap_or(false);
                    if !paused {
                        let _ = acct.offline_engine.replay_all(&access_token).await;
                    }
                    continue;
                }
                ev = sse_stream.next_event() => ev,
            };

            match next_ev {
                Ok(Some(event)) => match sync_engine.apply_sse_event(&access_token, event).await {
                    Ok(SseEventOutcome::AuthRevoked { reason }) => {
                        let coord = RevocationCoordinator::new(
                            &acct.client,
                            acct.keystore.as_ref().as_ref(),
                            &acct.account_key,
                            &acct.storage,
                            &acct.content_store,
                            &os_adapter,
                        );
                        match coord.handle_sse_auth_revoked(&reason).await {
                            Ok(RevocationOutcome::Executed {
                                decision,
                                trigger_reason,
                            }) => {
                                finish_revocation_teardown(
                                    &daemon,
                                    &acct,
                                    decision.action,
                                    trigger_reason,
                                )
                                .await;
                                return;
                            }
                            Ok(RevocationOutcome::TokenStillValid(rotated)) => {
                                access_token = rotated.access_token.expose_secret().to_string();
                                #[cfg(target_os = "linux")]
                                acct.access_provider.set_online(&access_token);
                                break;
                            }
                            Err(_) => {
                                // Keep mount unmounted while verifying on retry.
                                break;
                            }
                        }
                    }
                    Ok(SseEventOutcome::AuthExpired { .. }) => {
                        match refresh_and_persist(
                            &acct.client,
                            acct.keystore.as_ref().as_ref(),
                            &acct.account_key,
                        )
                        .await
                        {
                            Ok(rotated) => {
                                access_token = rotated.access_token.expose_secret().to_string();
                                #[cfg(target_os = "linux")]
                                acct.access_provider.set_online(&access_token);
                                break;
                            }
                            Err(DriveError::OAuthInvalidGrant {
                                revocation_action, ..
                            }) => {
                                execute_confirmed_refresh_revocation(
                                    &daemon,
                                    &acct,
                                    &os_adapter,
                                    revocation_action,
                                    Some("auth_expired"),
                                )
                                .await;
                                return;
                            }
                            Err(_) => break,
                        }
                    }
                    Ok(_) => {}
                    Err(_) => break,
                },
                Ok(None) | Err(_) => {
                    // SSE stream closed; reconnect with backoff.
                    break;
                }
            }
        }

        if !sleep_or_wake(&shutdown, &daemon.sync_wake, backoff).await {
            break;
        }
        backoff = (backoff * 2).min(MAX_BACKOFF);
    }
}

async fn execute_confirmed_refresh_revocation(
    daemon: &Arc<DaemonState>,
    acct: &Arc<ActiveAccountRuntime>,
    os_adapter: &Arc<dyn OsSyncAdapter>,
    revocation_action: Option<RevocationAction>,
    reason: Option<&str>,
) {
    let coord = RevocationCoordinator::new(
        &acct.client,
        acct.keystore.as_ref().as_ref(),
        &acct.account_key,
        &acct.storage,
        &acct.content_store,
        os_adapter,
    );
    if let Ok(RevocationOutcome::Executed {
        decision,
        trigger_reason,
    }) = coord.handle_refresh_invalid_grant(revocation_action, reason)
    {
        finish_revocation_teardown(daemon, acct, decision.action, trigger_reason).await;
    }
}

async fn finish_revocation_teardown(
    daemon: &Arc<DaemonState>,
    acct: &Arc<ActiveAccountRuntime>,
    action: RevocationAction,
    reason: Option<String>,
) {
    #[cfg(target_os = "linux")]
    {
        acct.access_provider.set_offline();
        let daemon_for_unmount = Arc::clone(daemon);
        let _ = tokio::task::spawn_blocking(move || {
            daemon_for_unmount.finalize_unmount_blocking();
        })
        .await;
    }
    #[cfg(not(target_os = "linux"))]
    let _ = acct;

    if let Ok(mut guard) = daemon.account.write() {
        *guard = None;
    }
    daemon.publish_event(IpcEvent::Revocation {
        action,
        reason,
        unmounted: !daemon.mounted.load(Ordering::SeqCst),
    });
    daemon.publish_status_changed();
}

fn mark_offline_backoff(daemon: &DaemonState, acct: &ActiveAccountRuntime, err_msg: &str) {
    #[cfg(target_os = "linux")]
    acct.access_provider.set_offline();
    #[cfg(not(target_os = "linux"))]
    let _ = acct;

    if let Ok(mut c) = daemon.counters.write() {
        c.online = false;
        if !c.paused {
            c.state = "offline".to_string();
        }
        c.last_error = Some(err_msg.to_string());
    }
    daemon.publish_status_changed();
}

async fn sleep_or_wake(shutdown: &CancellationToken, wake: &Notify, delay: Duration) -> bool {
    tokio::select! {
        _ = shutdown.cancelled() => false,
        _ = wake.notified() => true,
        _ = tokio::time::sleep(delay) => true,
    }
}

fn resolve_active_account_key(
    cfg: &DriveAppConfig,
    roots: &StorageRoots,
) -> Result<Option<AccountKey>> {
    if let Some(key) = cfg.account_key()? {
        return Ok(Some(key));
    }
    let stored = roots.list_stored_accounts()?;
    Ok(stored.into_iter().next().map(|a| a.account_key))
}

fn open_configured_keystore(
    cfg: &DriveAppConfig,
    roots: &StorageRoots,
    passphrase_env: Option<&str>,
) -> Result<Box<dyn CredentialStore>> {
    if !cfg.allow_file_keystore {
        return Ok(open_keystore(KeystorePolicy::OsKeyringOnly)?);
    }

    let keystore_path = cfg
        .keystore_path
        .clone()
        .unwrap_or_else(|| roots.data_root.join(DEFAULT_KEYSTORE_FILENAME));

    let key_source = if let Some(var_name) = passphrase_env {
        let raw = std::env::var(var_name).map_err(|_| {
            CliError::Config(format!(
                "--passphrase-env {var_name} is not set in environment"
            ))
        })?;
        FileKeySource::Passphrase(passphrase_secret(raw))
    } else {
        let cred_name = cfg
            .systemd_credential_name
            .clone()
            .unwrap_or_else(|| DEFAULT_SYSTEMD_CREDENTIAL_NAME.to_string());
        FileKeySource::systemd_credential(cred_name)
    };

    Ok(open_keystore(KeystorePolicy::AllowFileKeystore {
        path: keystore_path,
        key_source,
    })?)
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let sigterm = signal(SignalKind::terminate());
        let sigint = signal(SignalKind::interrupt());
        match (sigterm, sigint) {
            (Ok(mut term), Ok(mut int)) => {
                tokio::select! {
                    _ = term.recv() => {}
                    _ = int.recv() => {}
                }
            }
            (Ok(mut term), Err(_)) => {
                let _ = term.recv().await;
            }
            (Err(_), Ok(mut int)) => {
                let _ = int.recv().await;
            }
            (Err(_), Err(_)) => {
                let _ = tokio::signal::ctrl_c().await;
            }
        }
    }

    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

/// Validates an Instance URL override (exposed for tests and CLI validation).
pub fn parse_instance_url_override(raw: &str) -> Result<InstanceUrl> {
    Ok(InstanceUrl::parse(raw)?)
}

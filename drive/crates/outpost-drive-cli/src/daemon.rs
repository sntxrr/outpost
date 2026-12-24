//! Outpost Drive daemon host: single-instance `flock`, Linux FUSE3 mount,
//! background `SyncEngine` + `OfflineWriteEngine` + `RevocationCoordinator`,
//! `0600` NDJSON IPC server, live Omarchy `tray_mode` watcher, optional session
//! D-Bus name `com.tumbleweedlabs.OutpostDrive`, post-mount `sd_notify(READY=1)`,
//! and bounded clean `SIGTERM`/`SIGINT` unmount + shutdown (Ticket #1295 / ADR-0039).

use std::collections::{BTreeMap, HashMap, HashSet};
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
use outpost_drive_core::config::{
    AccountKey, DeviceMetadata, DriveClientConfig, InstanceUrl, UpdatesConfig,
};
use outpost_drive_core::content::{
    compute_cache_cap, AutoCacheCap, CacheConfig, ContentCache, FilesystemStats,
    ItemHydrationState, OsFilesystemStats, FREE_DISK_FLOOR_BYTES,
};
use outpost_drive_core::http::DriveHttpClient;
use outpost_drive_core::ignore::is_ignored_path;
use outpost_drive_core::keystore::{
    open_keystore, passphrase_secret, CredentialStore, FileKeySource, KeystorePolicy,
};
use outpost_drive_core::offline::{
    is_local_temp_id, ConflictResolution, ConflictResolutionOutcome, OfflineWriteEngine,
    ReplayConfig, ReplayStepOutcome, TrashImpactResolution,
    CONFLICT_REASON_TRASH_SHARE_LINK_IMPACT, STATE_CONFLICT, STATE_FAILED, STATE_IN_PROGRESS,
    STATE_WAITING_JOB,
};
use outpost_drive_core::protocol::{RevocationAction, DRIVE_PROTOCOL_REVISION};
use outpost_drive_core::revocation::{
    RevocationCoordinator, RevocationOutcome, RevocationVerification,
};
use outpost_drive_core::shares::{CreateShareLinkRequest, ShareLinkLifecycle, ShareLinksClient};
use outpost_drive_core::storage::{AccountStorage, ConflictRecord, RemoteDriveItem, StorageRoots};
use outpost_drive_core::sync::{SseEventOutcome, SyncConfig, SyncEngine};
use outpost_drive_core::updates::{
    CompatibilityStatus, FileUpdateStateStore, SystemUpdateClock, UpdateAndCompatibilityStatus,
    UpdateCheckContext, UpdateChecker, UpdateCheckerConfig, UpdateStatus, UpdateStatusKind,
};
use outpost_drive_core::DriveError;
#[cfg(target_os = "linux")]
use outpost_drive_fuse::{
    ensure_baloo_excluded, find_mountinfo_entry, mount_drive, read_proc_mountinfo, FuseFsOptions,
    FuseMountConfig, FuseMountHandle, FuseOsSyncAdapter, HttpThumbnailFetcher, OutpostFuseFs,
    ProcfsCmdlineReader, SleepGuard, StaticAccessProvider, ThumbnailGuardConfig,
    ThumbnailReadGuard, TokioGuardClock, TrackerIgnoreVirtualEntryProvider,
};
use outpost_drive_ipc::{
    ActionsResult, CacheStatusResult, ConflictResolutionChoice, ConflictSummary, ContextAction,
    ContextActionId, CreateShareResult, DaemonStatus, FreeUpSpaceResult, IpcError, IpcEvent,
    IpcEventPublisher, IpcHandler, IpcRequest, IpcServer, IpcServerConfig, IpcServerHandle,
    LeasePluginResult, ListConflictsResult, ListOfflineResult, ListSharesResult, LogoutResult,
    MountControlCommand, MountControlResult, OfflineItemEntry, OpenUiResult, OpenUiTarget,
    PathStatusEntry, PathSyncState, PerformActionResult, PluginLeaseRegistry, RegisterRootsResult,
    RequestContext, ResolveConflictResult, RevokeShareResult, SetAvailableOfflineResult,
    StatusBatchResult, SyncControlCommand, SyncControlResult, TrayModeName, UiTab,
};
use outpost_drive_tray::{
    spawn_tray_host, FolderOpener, TrayCommand, TrayHostConfig, TraySnapshot, XdgFolderOpener,
};
use tokio::sync::{watch, Notify};
use tokio_util::sync::CancellationToken;

use crate::config::{
    auto_cache_cap_to_ipc, ipc_cap_to_auto_cache, DriveAppConfig, DEFAULT_KEYSTORE_FILENAME,
    DEFAULT_SYSTEMD_CREDENTIAL_NAME,
};
use crate::dbus::{try_register_session_dbus, DbusDaemonBridge, DBUS_WELL_KNOWN_NAME};
use crate::error::{CliError, Result};
use crate::lock::{InstanceLock, DAEMON_LOCK_FILENAME};
use crate::logout::{
    count_unsaved_work, export_unsaved_copies, git_folder_fingerprints, revoke_and_wipe_account,
    validate_export_dir, wipe_account_dirs_and_config,
};
use crate::open_ui::{run_open_ui, OpenUiOptions, OFFLINE_MANAGER_UI_PLUGIN_ID};
use crate::sd_notify;
use crate::tray_mode::{
    resolve_configured_tray_mode, CommandOmarchyProbe, OmarchyProbe, TrayModeController,
    DEFAULT_OMARCHY_SHELL_BIN, ENV_TRAY_MODE, OMARCHY_PLUGIN_ID,
};

const INITIAL_BACKOFF: Duration = Duration::from_secs(2);
const MAX_BACKOFF: Duration = Duration::from_secs(60);
const UNMOUNT_JOIN_TIMEOUT: Duration = Duration::from_secs(4);
const SHUTDOWN_TASK_JOIN_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_ITEM_EVENT_PATHS: usize = 128;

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
    storage_roots: StorageRoots,
    content_store: Arc<dyn ContentStore>,
    /// Single shared `ContentCache` owned jointly by FUSE, `ThumbnailReadGuard`, and
    /// sync tasks (never replaced mid-mount so `.tmp` files and locks stay unified).
    content_cache: Arc<ContentCache>,
    configured_cap: RwLock<AutoCacheCap>,
    offline_engine: Arc<OfflineWriteEngine>,
    shares_client: ShareLinksClient,
    updates_config: UpdatesConfig,
    ca_cert_path: Option<PathBuf>,
    logout_cancel: CancellationToken,
    /// Serializes `replay_all` / `sync_now` / `reconcile_available_offline` passes so
    /// manual `sync now` and background replay can never upload the same op twice.
    sync_op_lock: Arc<tokio::sync::Mutex<()>>,
    #[cfg(target_os = "linux")]
    access_provider: Arc<StaticAccessProvider>,
}

impl ActiveAccountRuntime {
    fn content_cache(&self) -> Arc<ContentCache> {
        Arc::clone(&self.content_cache)
    }

    fn configured_cap(&self) -> AutoCacheCap {
        *self
            .configured_cap
            .read()
            .unwrap_or_else(|p| p.into_inner())
    }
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
    updates: Option<UpdateAndCompatibilityStatus>,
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
            updates: None,
        }
    }
}

/// Synchronized mount & revocation lifecycle guard ensuring:
/// - Mount, unmount, and revocation transitions are strictly serialized.
/// - Once `mount_denied` is set (revocation started, pending revocation, unverified
///   revocation, or locked account), no concurrent IPC `mount` can race past it.
/// - If `mount_denied` flips while a mount is in flight, the mount is torn down
///   immediately without ever being exposed.
#[derive(Default)]
struct MountLifecycle {
    mount_denied: bool,
    verifying_revocation: bool,
    #[cfg(target_os = "linux")]
    handle: Option<FuseMountHandle>,
    #[cfg(target_os = "linux")]
    adapter: Option<Arc<FuseOsSyncAdapter>>,
}

struct DaemonState {
    config_path: PathBuf,
    storage_roots: StorageRoots,
    passphrase_env: Option<String>,
    shutdown: CancellationToken,
    sync_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
    mountpoint: PathBuf,
    socket_path: PathBuf,
    omarchy_shell_bin: PathBuf,
    listen_prepare_for_sleep: bool,
    mounted: AtomicBool,
    state_token: AtomicU64,
    counters: RwLock<DaemonSyncCounters>,
    account: RwLock<Option<Arc<ActiveAccountRuntime>>>,
    mount_lifecycle: Mutex<MountLifecycle>,
    leases: PluginLeaseRegistry,
    tray_mode: Arc<TrayModeController>,
    registered_roots: Mutex<BTreeMap<u64, (String, Vec<String>)>>,
    /// Latest requested UI tab stored when `open-ui` fires while UI is starting up,
    /// delivered immediately once the Offline Manager registers its IPC lease.
    pending_open_ui_tab: Mutex<Option<UiTab>>,
    publisher: RwLock<Option<IpcEventPublisher>>,
    tray_snapshot_lock: Mutex<()>,
    tray_state_tx: watch::Sender<TraySnapshot>,
    sync_wake: Arc<Notify>,
    delta_pull_requested: AtomicBool,
}

/// Preloaded O(1) lookup context created ONCE per `get_status_batch` / `get_actions`
/// request on a blocking worker thread (never querying SQLite per path on Tokio workers).
///
/// Mirrors `outpost-drive-fuse/src/status.rs` ancestor rollup so Dolphin, Nautilus,
/// Folio, and Strata agree on `Conflict` > `Error` > `Uploading` > `PendingChanges` >
/// `AvailableOffline` across files and parent folders.
struct BatchLookupContext {
    conflict_paths: HashSet<String>,
    conflict_item_ids: HashSet<String>,
    error_paths: HashSet<String>,
    error_item_ids: HashSet<String>,
    uploading_paths: HashSet<String>,
    uploading_item_ids: HashSet<String>,
    pending_paths: HashSet<String>,
    pending_item_ids: HashSet<String>,
    has_any_conflict: bool,
    has_any_error: bool,
    has_any_uploading: bool,
    has_any_pending: bool,
}

fn resolve_temp_id_chain(storage: &AccountStorage, raw_id: &str) -> String {
    let mut current = raw_id.to_string();
    let mut hops = 0usize;
    while is_local_temp_id(&current) && hops < 16 {
        match storage.resolve_temp_id(&current) {
            Ok(Some(mapped)) if mapped != current => {
                current = mapped;
                hops += 1;
            }
            _ => break,
        }
    }
    current
}

fn insert_path_and_ancestors(raw_path: &str, out: &mut HashSet<String>) {
    let trimmed = raw_path.trim_matches('/');
    if trimmed.is_empty() {
        return;
    }
    let mut cur = trimmed;
    loop {
        out.insert(cur.to_string());
        match cur.rsplit_once('/') {
            Some((parent, _)) if !parent.is_empty() => cur = parent,
            _ => break,
        }
    }
}

fn insert_item_and_ancestors(
    item_id: &str,
    remote_by_id: &HashMap<String, RemoteDriveItem>,
    out_ids: &mut HashSet<String>,
    out_paths: &mut HashSet<String>,
) {
    let mut cur = item_id;
    let mut visited = 0usize;
    while !cur.is_empty() && visited < 128 {
        if !out_ids.insert(cur.to_string()) {
            break;
        }
        visited += 1;
        let Some(node) = remote_by_id.get(cur) else {
            break;
        };
        insert_path_and_ancestors(&node.path, out_paths);
        cur = node.parent_id.as_str();
    }
}

impl BatchLookupContext {
    fn load(acct: &ActiveAccountRuntime) -> Self {
        Self::load_from_storage(&acct.storage)
    }

    fn load_from_storage(storage: &AccountStorage) -> Self {
        let pending = storage.list_pending_changes().unwrap_or_default();
        let conflicts = storage.list_conflicts().unwrap_or_default();
        let remote_items = storage.list_remote_items().unwrap_or_default();
        let remote_by_id: HashMap<String, RemoteDriveItem> = remote_items
            .into_iter()
            .map(|item| (item.id.clone(), item))
            .collect();

        let mut conflict_paths = HashSet::with_capacity(conflicts.len());
        let mut conflict_item_ids = HashSet::with_capacity(conflicts.len());
        for c in &conflicts {
            let resolved_id = resolve_temp_id_chain(storage, &c.item_id);
            insert_item_and_ancestors(
                &resolved_id,
                &remote_by_id,
                &mut conflict_item_ids,
                &mut conflict_paths,
            );
            if resolved_id != c.item_id {
                insert_item_and_ancestors(
                    &c.item_id,
                    &remote_by_id,
                    &mut conflict_item_ids,
                    &mut conflict_paths,
                );
            }
            insert_path_and_ancestors(&c.local_path, &mut conflict_paths);
        }

        let mut error_paths = HashSet::new();
        let mut error_item_ids = HashSet::new();
        let mut uploading_paths = HashSet::new();
        let mut uploading_item_ids = HashSet::new();
        let mut pending_paths = HashSet::new();
        let mut pending_item_ids = HashSet::new();
        let mut has_any_error = false;
        let mut has_any_uploading = false;
        let mut has_any_pending = false;

        for p in &pending {
            if p.state == STATE_CONFLICT {
                continue;
            }
            let (target_ids, target_paths) = if p.state == STATE_FAILED {
                has_any_error = true;
                (&mut error_item_ids, &mut error_paths)
            } else if matches!(p.state.as_str(), STATE_IN_PROGRESS | STATE_WAITING_JOB) {
                has_any_uploading = true;
                (&mut uploading_item_ids, &mut uploading_paths)
            } else {
                has_any_pending = true;
                (&mut pending_item_ids, &mut pending_paths)
            };

            if let Some(ref raw_id) = p.item_id {
                let resolved_id = resolve_temp_id_chain(storage, raw_id);
                insert_item_and_ancestors(&resolved_id, &remote_by_id, target_ids, target_paths);
                if resolved_id != *raw_id {
                    insert_item_and_ancestors(raw_id, &remote_by_id, target_ids, target_paths);
                }
            }
            if let Some(ref lp) = p.local_path {
                insert_path_and_ancestors(lp, target_paths);
            }
        }

        Self {
            has_any_conflict: !conflicts.is_empty(),
            has_any_error,
            has_any_uploading,
            has_any_pending,
            conflict_paths,
            conflict_item_ids,
            error_paths,
            error_item_ids,
            uploading_paths,
            uploading_item_ids,
            pending_paths,
            pending_item_ids,
        }
    }
}

impl DaemonState {
    fn bump_state_token(&self) -> u64 {
        self.state_token.fetch_add(1, Ordering::SeqCst) + 1
    }

    fn publish_event(&self, event: IpcEvent) {
        if let Ok(guard) = self.publisher.read() {
            if let Some(ref pub_ref) = *guard {
                pub_ref.publish(event);
            }
        }
    }

    fn publish_status_changed(&self) {
        let state_token = self.state_token.load(Ordering::SeqCst);
        let mounted = self.mounted.load(Ordering::SeqCst);
        let (pending_changes_count, conflicts_count, failed_pending_error) = self.storage_summary();
        let state = self
            .counters
            .read()
            .map(|c| {
                effective_sync_state(
                    &c.state,
                    c.online,
                    c.paused,
                    c.locked,
                    c.signed_in,
                    c.last_error.clone(),
                    failed_pending_error.clone(),
                )
                .0
            })
            .unwrap_or_else(|_| "error".to_string());
        self.publish_event(IpcEvent::StatusChanged {
            state,
            mounted,
            state_token,
            pending_changes_count,
            conflicts_count,
        });
        self.sync_tray_snapshot();
    }

    fn sync_tray_snapshot(&self) {
        // Serialize reading state/counts and publishing to the watch channel so
        // concurrent publishers can never overwrite a newer snapshot with an older one.
        let _guard = self
            .tray_snapshot_lock
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let (pending_changes_count, conflicts_count, failed_pending_error) = self.storage_summary();
        let mounted = self.mounted.load(Ordering::SeqCst);
        let snap = self
            .counters
            .read()
            .map(|c| {
                let (state, last_error) = effective_sync_state(
                    &c.state,
                    c.online,
                    c.paused,
                    c.locked,
                    c.signed_in,
                    c.last_error.clone(),
                    failed_pending_error.clone(),
                );
                let status = DaemonStatus {
                    daemon_pid: std::process::id(),
                    version: env!("CARGO_PKG_VERSION").to_string(),
                    mountpoint: self.mountpoint.display().to_string(),
                    mounted,
                    account: outpost_drive_ipc::protocol::AccountStatusSummary {
                        signed_in: c.signed_in,
                        instance_url: c.instance_url.clone(),
                        user_id: c.user_id.clone(),
                        locked: c.locked,
                        lock_reason: c.lock_reason.clone(),
                    },
                    sync: outpost_drive_ipc::protocol::SyncStatusSummary {
                        state,
                        online: c.online,
                        paused: c.paused,
                        cursor_seq: 0,
                        pending_changes_count,
                        active_transfers: c.active_transfers,
                        conflicts_count,
                        state_token: self.state_token.load(Ordering::SeqCst),
                        last_error,
                    },
                    tray_mode: self.tray_mode.snapshot(),
                    cache: None,
                    updates: c.updates.clone(),
                };
                TraySnapshot::from(&status)
            })
            .unwrap_or_else(|_| TraySnapshot {
                mounted,
                mountpoint: self.mountpoint.clone(),
                ..TraySnapshot::default()
            });
        self.tray_state_tx.send_if_modified(|cur| {
            if *cur != snap {
                *cur = snap;
                true
            } else {
                false
            }
        });
    }

    fn set_sync_paused(&self, pause: bool) -> SyncControlResult {
        let (effective_paused, state_updated, resumed_from_pause, should_wake, message) =
            match self.counters.write() {
                Ok(mut c) => {
                    if c.locked {
                        (c.paused, false, false, false, "Account is locked")
                    } else if !c.signed_in {
                        (c.paused, false, false, false, "Not signed in")
                    } else if pause {
                        c.paused = true;
                        c.state = "paused".to_string();
                        (true, true, false, false, "Sync paused")
                    } else {
                        let was_paused = c.paused;
                        c.paused = false;
                        c.state = "syncing".to_string();
                        (false, true, was_paused, true, "Sync resumed")
                    }
                }
                Err(_) => (pause, false, false, false, "Internal lock error"),
            };
        #[cfg(target_os = "linux")]
        if state_updated {
            if let Ok(guard) = self.mount_lifecycle.lock() {
                if let Some(ref handle) = guard.handle {
                    handle.set_mount_status_override(if effective_paused {
                        Some("paused")
                    } else {
                        None
                    });
                }
            }
        }
        #[cfg(not(target_os = "linux"))]
        let _ = state_updated;
        if resumed_from_pause {
            self.delta_pull_requested.store(true, Ordering::SeqCst);
        }
        if should_wake {
            self.sync_wake.notify_one();
        }
        self.publish_status_changed();
        SyncControlResult {
            paused: effective_paused,
            message: message.to_string(),
            downloaded_count: None,
            already_fresh_count: None,
            bytes_downloaded: None,
        }
    }

    fn storage_summary(&self) -> (usize, usize, Option<String>) {
        let acct = self.account.read().ok().and_then(|g| g.clone());
        let Some(acct) = acct else {
            return (0, 0, None);
        };
        let pending_list = acct.storage.list_pending_changes().unwrap_or_default();
        let failed_error = first_failed_pending_error(&pending_list);
        let pending = pending_list.len();
        let conflicts = acct.storage.list_conflicts().map(|v| v.len()).unwrap_or(0);
        (pending, conflicts, failed_error)
    }

    /// Atomically denies all future mounts and triggers an immediate FUSE unmount
    /// when a revocation begins (online SSE `auth.revoked` or offline `invalid_grant`).
    fn deny_mount_and_unmount_now(&self, verifying: bool) {
        #[cfg(target_os = "linux")]
        let adapter_to_unmount = {
            let mut guard = self
                .mount_lifecycle
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            guard.mount_denied = true;
            guard.verifying_revocation = verifying;
            guard.adapter.clone()
        };
        #[cfg(not(target_os = "linux"))]
        {
            let mut guard = self
                .mount_lifecycle
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            guard.mount_denied = true;
            guard.verifying_revocation = verifying;
        }

        #[cfg(target_os = "linux")]
        if let Some(adapter) = adapter_to_unmount {
            let _ = adapter.on_revocation_started(None);
        }
        self.mounted.store(false, Ordering::SeqCst);
    }

    /// Cleanly unmounts any active FUSE3 mount with bounded thread join AND lazy
    /// `fusermount3 -u -z` detach fallback if open files or a shell working directory
    /// kept the normal unmount busy (`EBUSY`). Returns `Err` if the mountpoint is
    /// still present in `/proc/self/mountinfo` afterward.
    #[cfg(target_os = "linux")]
    fn finalize_unmount_blocking(&self, deny_future_mounts: bool) -> Result<()> {
        let (adapter, handle) = {
            let mut guard = self
                .mount_lifecycle
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            if deny_future_mounts {
                guard.mount_denied = true;
            }
            (guard.adapter.take(), guard.handle.take())
        };

        if let Some(adapter) = adapter {
            let _ = adapter.on_revocation_started(None);
        }

        if let Some(h) = handle {
            // Join the FUSE background session on a helper thread with a hard bound so
            // an open file handle or busy cwd can NEVER hang SIGTERM past TimeoutStopSec=15s
            // or stall revocation teardown.
            let (done_tx, done_rx) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                let res = h.unmount();
                let _ = done_tx.send(res);
            });
            let _ = done_rx.recv_timeout(UNMOUNT_JOIN_TIMEOUT);
        }

        // If still mounted in /proc/self/mountinfo (e.g. open file or cwd caused EBUSY),
        // force a lazy detach unmount (`fusermount3 -u -z`) so the mount namespace is
        // immediately cleared!
        if is_outpost_mounted(&self.mountpoint) {
            let _ = force_lazy_unmount(&self.mountpoint);
        }

        if is_outpost_mounted(&self.mountpoint) {
            self.mounted.store(true, Ordering::SeqCst);
            return Err(CliError::Config(format!(
                "failed to unmount Outpost Drive at {} (still active in /proc/self/mountinfo)",
                self.mountpoint.display()
            )));
        }

        self.mounted.store(false, Ordering::SeqCst);
        Ok(())
    }

    #[cfg(target_os = "linux")]
    fn mount_account_blocking(
        self: &Arc<Self>,
        acct: &Arc<ActiveAccountRuntime>,
        runtime_handle: tokio::runtime::Handle,
    ) -> Result<()> {
        // Hold mount_lifecycle across pre-checks and publication so a concurrent
        // revocation can never slip between checking and publishing the mount handle.
        let mut guard = self
            .mount_lifecycle
            .lock()
            .unwrap_or_else(|p| p.into_inner());

        if guard.mount_denied {
            return Err(CliError::Config(
                "mount denied: account is locked, revoked, or pending revocation verification"
                    .to_string(),
            ));
        }

        // Verify durable security state directly from SQLite before mounting (H5 & H6).
        if acct.storage.pending_revocation()?.is_some() {
            guard.mount_denied = true;
            return Err(CliError::Config(
                "mount denied: pending revocation has not completed".to_string(),
            ));
        }
        if acct.storage.revocation_verification_pending()?.is_some() {
            guard.mount_denied = true;
            guard.verifying_revocation = true;
            return Err(CliError::Config(
                "mount denied: awaiting server confirmation of revocation".to_string(),
            ));
        }
        if acct.storage.lock_status()?.locked {
            guard.mount_denied = true;
            return Err(CliError::Config(
                "mount denied: account is locked; sign in again to unlock".to_string(),
            ));
        }

        if guard.handle.is_some() && is_outpost_mounted(&self.mountpoint) {
            self.mounted.store(true, Ordering::SeqCst);
            return Ok(());
        }

        // Clean up any stale unmounted handle before mounting fresh (M1).
        if let Some(old_handle) = guard.handle.take() {
            guard.adapter = None;
            let _ = old_handle.unmount();
        }

        // Best-effort KDE Baloo exclusion for the mount folder (Ticket #1294).
        if let Err(err) = ensure_baloo_excluded(&self.mountpoint) {
            eprintln!(
                "outpost-drive: Baloo exclusion skipped for {}: {err}",
                self.mountpoint.display()
            );
        }

        let sleep_guard = Arc::new(SleepGuard::new());
        let access_dyn: Arc<dyn outpost_drive_fuse::AccessProvider> = acct.access_provider.clone();
        let content_cache = acct.content_cache();

        // Wire Ticket #1294 full-cmdline thumbnailer guard + XDG thumbnail pre-population
        // and virtual root `.trackerignore` for GNOME LocalSearch.
        let xdg_cache_home = acct
            .storage
            .paths()
            .cache_app_dir
            .parent()
            .unwrap_or(&acct.storage.paths().cache_app_dir)
            .to_path_buf();
        let thumb_cfg = ThumbnailGuardConfig::new(&self.mountpoint, xdg_cache_home);
        let thumb_fetcher = Arc::new(HttpThumbnailFetcher::new(
            acct.client.clone(),
            Arc::clone(&access_dyn),
        ));
        let read_guard: Arc<dyn outpost_drive_fuse::ReadGuard> = Arc::new(ThumbnailReadGuard::new(
            thumb_cfg,
            Arc::clone(&content_cache),
            thumb_fetcher,
            Arc::new(ProcfsCmdlineReader),
            Arc::new(TokioGuardClock::new()),
            runtime_handle.clone(),
        ));
        let virtual_entries: Arc<dyn outpost_drive_fuse::VirtualEntryProvider> =
            Arc::new(TrackerIgnoreVirtualEntryProvider);

        let weak_daemon = Arc::downgrade(self);
        let fs = OutpostFuseFs::with_hooks(
            Arc::clone(&acct.storage),
            content_cache,
            Arc::clone(&acct.offline_engine),
            access_dyn,
            sleep_guard,
            read_guard,
            virtual_entries,
            FuseFsOptions::default(),
        )
        .map_err(|source| CliError::Io {
            path: Some(self.mountpoint.clone()),
            source,
        })?
        .with_on_local_mutation(Arc::new(move || {
            if let Some(daemon) = weak_daemon.upgrade() {
                let state_token = daemon.bump_state_token();
                daemon.publish_event(IpcEvent::ItemStatusChanged {
                    state_token,
                    paths: Vec::new(),
                });
                daemon.publish_status_changed();
                daemon.sync_wake.notify_one();
            }
        }));

        if self.counters.read().map(|c| c.paused).unwrap_or(false) {
            fs.set_mount_status_override(Some("paused"));
        }

        let mut mount_cfg = FuseMountConfig::new(&self.mountpoint);
        mount_cfg.listen_prepare_for_sleep = self.listen_prepare_for_sleep;

        let handle = mount_drive(fs, &mount_cfg, runtime_handle)?;
        let adapter = handle.os_sync_adapter(Arc::clone(&acct.storage));

        // Guard is still held, so mount_denied cannot have changed concurrently.
        guard.adapter = Some(adapter);
        guard.handle = Some(handle);
        self.mounted.store(true, Ordering::SeqCst);
        Ok(())
    }

    fn clear_mount_denied_after_abort(&self) {
        let mut guard = self
            .mount_lifecycle
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        guard.mount_denied = false;
        guard.verifying_revocation = false;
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
                    c.updates.clone(),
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
                    None,
                )
            });

        let (
            cursor_seq,
            pending_changes_count,
            conflicts_count,
            failed_pending_error,
            cache_summary,
        ) = if let Some(ref acct) = acct_opt {
            let cursor_seq = acct.storage.sync_state().map(|s| s.cursor_seq).unwrap_or(0);
            let pending_list = acct.storage.list_pending_changes().unwrap_or_default();
            let failed_error = first_failed_pending_error(&pending_list);
            let pending = pending_list.len();
            let conflicts = acct.storage.list_conflicts().map(|v| v.len()).unwrap_or(0);
            let cache = compute_cache_status(acct).ok();
            (cursor_seq, pending, conflicts, failed_error, cache)
        } else {
            (0, 0, 0, None, None)
        };

        let (effective_state, effective_last_error) = effective_sync_state(
            &counters.0,
            counters.1,
            counters.2,
            counters.5,
            counters.7,
            counters.4,
            failed_pending_error,
        );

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
                state: effective_state,
                online: counters.1,
                paused: counters.2,
                cursor_seq,
                pending_changes_count,
                active_transfers: counters.3,
                conflicts_count,
                state_token: self.state_token.load(Ordering::SeqCst),
                last_error: effective_last_error,
            },
            tray_mode: self.tray_mode.snapshot(),
            cache: cache_summary,
            updates: counters.10,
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

    fn evaluate_paths_batch(&self, raw_paths: &[String]) -> Vec<PathStatusEntry> {
        let acct_opt = self.account.read().ok().and_then(|g| g.clone());
        let lookup = acct_opt.as_ref().map(|a| BatchLookupContext::load(a));
        raw_paths
            .iter()
            .map(|p| self.evaluate_one_path(p, acct_opt.as_deref(), lookup.as_ref()))
            .collect()
    }

    fn evaluate_one_path(
        &self,
        raw_path: &str,
        acct_opt: Option<&ActiveAccountRuntime>,
        lookup_opt: Option<&BatchLookupContext>,
    ) -> PathStatusEntry {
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

        let (Some(acct), Some(lookup)) = (acct_opt, lookup_opt) else {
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

        if rel_path.is_empty() {
            let has_pending_changes =
                lookup.has_any_error || lookup.has_any_uploading || lookup.has_any_pending;
            let sync_state = if lookup.has_any_conflict {
                PathSyncState::Conflict
            } else if lookup.has_any_error {
                PathSyncState::Error
            } else if lookup.has_any_uploading {
                PathSyncState::Uploading
            } else if lookup.has_any_pending {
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
                has_pending_changes,
                has_conflict: lookup.has_any_conflict,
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
        let has_conflict = lookup.conflict_paths.contains(&rel_path)
            || item_id
                .as_deref()
                .is_some_and(|id| lookup.conflict_item_ids.contains(id));
        let has_error = lookup.error_paths.contains(&rel_path)
            || item_id
                .as_deref()
                .is_some_and(|id| lookup.error_item_ids.contains(id));
        let has_uploading = lookup.uploading_paths.contains(&rel_path)
            || item_id
                .as_deref()
                .is_some_and(|id| lookup.uploading_item_ids.contains(id));
        let has_pending = lookup.pending_paths.contains(&rel_path)
            || item_id
                .as_deref()
                .is_some_and(|id| lookup.pending_item_ids.contains(id));
        let has_pending_changes = has_error || has_uploading || has_pending;

        let (available_offline, hydration) = if let Some(ref id) = item_id {
            let cache = acct.content_cache();
            let avail = cache.is_effectively_available_offline(id).unwrap_or(false);
            let hyd = cache
                .item_state(id)
                .unwrap_or(ItemHydrationState::OnlineOnly);
            (avail, hyd)
        } else {
            (false, ItemHydrationState::OnlineOnly)
        };

        let sync_state = if has_conflict {
            PathSyncState::Conflict
        } else if has_error {
            PathSyncState::Error
        } else if has_uploading {
            PathSyncState::Uploading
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
            has_pending_changes,
            has_conflict,
            size_bytes: remote_item.as_ref().map(|i| i.size_bytes.max(0) as u64),
            modified_at: remote_item.and_then(|i| i.modified_at),
        }
    }

    fn dispatch_open_ui(&self, tab: UiTab) -> OpenUiResult {
        let tray = self.tray_mode.snapshot();
        let omarchy_leased = self.leases.is_active(OMARCHY_PLUGIN_ID);
        let target = if self.leases.is_active(OFFLINE_MANAGER_UI_PLUGIN_ID) {
            OpenUiTarget::ExistingOfflineManager
        } else if tray.omarchy_active {
            OpenUiTarget::OmarchyPanel
        } else {
            // Remember the requested tab so if an Offline Manager process is mid-startup
            // and registers its lease moments later, it immediately switches to this tab.
            if let Ok(mut pending) = self.pending_open_ui_tab.lock() {
                *pending = Some(tab);
            }
            OpenUiTarget::SpawnNeeded
        };

        if target != OpenUiTarget::SpawnNeeded {
            self.publish_event(IpcEvent::OpenUiRequested { tab, target });
        }

        OpenUiResult {
            handled_by: target,
            tab,
            omarchy_active: tray.omarchy_active,
            omarchy_leased,
        }
    }
}

#[cfg(target_os = "linux")]
fn is_outpost_mounted(mountpoint: &Path) -> bool {
    let entries = read_proc_mountinfo().unwrap_or_default();
    find_mountinfo_entry(&entries, mountpoint).is_some_and(|e| e.is_outpost_fuse())
}

#[cfg(target_os = "linux")]
fn force_lazy_unmount(mountpoint: &Path) -> std::io::Result<()> {
    for (bin, args) in [
        ("fusermount3", vec!["-u", "-z"]),
        ("fusermount", vec!["-u", "-z"]),
        ("umount", vec!["-l"]),
    ] {
        if let Ok(status) = std::process::Command::new(bin)
            .args(&args)
            .arg(mountpoint)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
        {
            if status.success() {
                return Ok(());
            }
        }
    }
    Err(std::io::Error::other(format!(
        "lazy unmount failed for {}",
        mountpoint.display()
    )))
}

struct DaemonOsSyncAdapter {
    daemon: Arc<DaemonState>,
}

impl OsSyncAdapter for DaemonOsSyncAdapter {
    fn on_tree_reconciled(&self, batch: &TreeChangeBatch) -> outpost_drive_core::Result<()> {
        #[cfg(target_os = "linux")]
        {
            let adapter = self
                .daemon
                .mount_lifecycle
                .lock()
                .ok()
                .and_then(|g| g.adapter.clone());
            if let Some(adapter) = adapter {
                let _ = adapter.on_tree_reconciled(batch);
            }
        }

        let token = self.daemon.bump_state_token();
        let total_changes = batch.upserted.len().saturating_add(batch.removed.len());
        // If this is a full snapshot, includes deletions (whose old paths may not be
        // present in `upserted`), or exceeds the per-event path cap, emit empty `paths`
        // (wildcard refresh signal) so subscribed file managers refresh all visible roots.
        let paths = if batch.full_snapshot
            || !batch.removed.is_empty()
            || total_changes > MAX_ITEM_EVENT_PATHS
        {
            Vec::new()
        } else {
            batch
                .upserted
                .iter()
                .map(|i| self.daemon.mountpoint.join(&i.path).display().to_string())
                .collect()
        };
        self.daemon.publish_event(IpcEvent::ItemStatusChanged {
            state_token: token,
            paths,
        });
        self.daemon.publish_status_changed();
        Ok(())
    }

    fn on_revocation_started(&self, _reason: Option<&str>) -> outpost_drive_core::Result<()> {
        self.daemon.deny_mount_and_unmount_now(true);
        Ok(())
    }

    fn on_revocation_aborted(&self) -> outpost_drive_core::Result<()> {
        self.daemon.clear_mount_denied_after_abort();
        Ok(())
    }

    fn on_account_locked(&self, reason: Option<&str>) -> outpost_drive_core::Result<()> {
        self.daemon.deny_mount_and_unmount_now(false);
        if let Ok(mut c) = self.daemon.counters.write() {
            c.state = "locked".to_string();
            c.online = false;
            c.locked = true;
            c.lock_reason = reason.map(str::to_string);
            c.signed_in = false;
        }
        self.daemon.bump_state_token();
        self.daemon.sync_tray_snapshot();
        Ok(())
    }

    fn on_account_wiped(&self, reason: Option<&str>) -> outpost_drive_core::Result<()> {
        self.daemon.deny_mount_and_unmount_now(false);
        if let Ok(mut c) = self.daemon.counters.write() {
            c.state = "signed_out".to_string();
            c.online = false;
            c.locked = false;
            c.lock_reason = reason.map(str::to_string);
            c.signed_in = false;
        }
        self.daemon.bump_state_token();
        self.daemon.sync_tray_snapshot();
        Ok(())
    }

    fn on_protocol_too_old(&self, min_revision: u32) -> outpost_drive_core::Result<()> {
        if let Ok(mut c) = self.daemon.counters.write() {
            c.last_error = Some(format!(
                "Outpost Drive is too old for this Instance (requires protocol revision >= {min_revision})"
            ));
            let compat = CompatibilityStatus::from_protocol_too_old(
                DRIVE_PROTOCOL_REVISION,
                min_revision,
                c.last_error.as_deref(),
            );
            let update_status = UpdateStatus {
                state: UpdateStatusKind::NotCheckedYet,
                current_version: env!("CARGO_PKG_VERSION").to_string(),
                latest_version: None,
                release_tag: None,
                release_url: None,
                published_at: None,
                last_checked_at_unix: None,
                next_check_after_unix: None,
                check_enabled_locally: true,
                allowed_by_instance: None,
                notice_headline: None,
                notice_detail: None,
                last_error: None,
            };
            c.updates = Some(UpdateAndCompatibilityStatus::from_parts(
                compat,
                update_status,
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
                    let daemon = Arc::clone(&self.daemon);
                    let status = tokio::task::spawn_blocking(move || daemon.build_daemon_status())
                        .await
                        .map_err(|e| IpcError::InvalidRequest(e.to_string()))?;
                    Ok(serde_json::to_value(status)?)
                }
                IpcRequest::GetStatusBatch(params) => {
                    let daemon = Arc::clone(&self.daemon);
                    let paths = params.paths;
                    let res = tokio::task::spawn_blocking(move || {
                        let items = daemon.evaluate_paths_batch(&paths);
                        StatusBatchResult {
                            mountpoint: daemon.mountpoint.display().to_string(),
                            state_token: daemon.state_token.load(Ordering::SeqCst),
                            items,
                        }
                    })
                    .await
                    .map_err(|e| IpcError::InvalidRequest(e.to_string()))?;
                    Ok(serde_json::to_value(res)?)
                }
                IpcRequest::GetActions(params) => {
                    let daemon = Arc::clone(&self.daemon);
                    let paths = params.paths;
                    let actions = tokio::task::spawn_blocking(move || {
                        let statuses = daemon.evaluate_paths_batch(&paths);
                        build_context_actions(&statuses)
                    })
                    .await
                    .map_err(|e| IpcError::InvalidRequest(e.to_string()))?;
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
                    let is_ui_plugin = params.plugin_id == OFFLINE_MANAGER_UI_PLUGIN_ID;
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

                    // Never run blocking `omarchy-shell` subprocess on the async IPC worker;
                    // compute immediate state from leases + shell.json + cached probe and
                    // trigger async re-probe via the background watcher!
                    let (tray_mode, tray_changed) = self.daemon.tray_mode.refresh_fast();
                    if tray_changed {
                        self.daemon.publish_event(IpcEvent::TrayModeChanged {
                            tray_mode: tray_mode.clone(),
                        });
                    }
                    if lease_changed {
                        self.daemon.tray_mode.notify_change();
                    }

                    // If the Offline Manager UI just registered its lease while a queued
                    // open-ui tab was pending from a double-click during startup, deliver it.
                    if active && is_ui_plugin {
                        let pending_tab = self
                            .daemon
                            .pending_open_ui_tab
                            .lock()
                            .ok()
                            .and_then(|mut g| g.take());
                        if let Some(tab) = pending_tab {
                            self.daemon.publish_event(IpcEvent::OpenUiRequested {
                                tab,
                                target: OpenUiTarget::ExistingOfflineManager,
                            });
                        }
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
                    let mountpoint = self.daemon.mountpoint.clone();
                    let conflicts = tokio::task::spawn_blocking(move || {
                        acct.storage.list_conflicts().map(|list| {
                            list.into_iter()
                                .map(|c| conflict_to_summary(&acct.storage, &mountpoint, c))
                                .collect::<Vec<_>>()
                        })
                    })
                    .await
                    .map_err(|e| IpcError::InvalidRequest(e.to_string()))?
                    .map_err(map_drive_error_to_ipc)?;
                    Ok(serde_json::to_value(ListConflictsResult { conflicts })?)
                }
                IpcRequest::ResolveConflict(params) => {
                    let acct = self.require_account()?;
                    let access_token = self.current_access_token(&acct)?;
                    let _op_guard = acct.sync_op_lock.lock().await;

                    let (resolved_count, failed) = resolve_conflicts_for_ipc(
                        &acct.storage,
                        &acct.offline_engine,
                        &access_token,
                        params.conflict_id.as_deref(),
                        params.all,
                        params.resolution,
                    )
                    .await?;

                    let token = self.daemon.bump_state_token();
                    let (_, conflicts_count, _) = self.daemon.storage_summary();
                    self.daemon.publish_event(IpcEvent::ConflictsChanged {
                        conflicts_count,
                        state_token: token,
                    });
                    self.daemon.publish_event(IpcEvent::ItemStatusChanged {
                        state_token: token,
                        paths: Vec::new(),
                    });
                    self.daemon.sync_wake.notify_one();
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
                                .map_err(map_drive_error_to_ipc)?
                                .items
                        }
                        _ => acct
                            .shares_client
                            .list_current_share_links(&access_token, None)
                            .await
                            .map_err(map_drive_error_to_ipc)?,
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
                            .map_err(map_drive_error_to_ipc)?
                            .ok_or_else(|| IpcError::Remote {
                                code: "not_found".to_string(),
                                message: format!("Drive item not found: {rel}"),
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
                        .map_err(map_drive_error_to_ipc)?;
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
                        .map_err(map_drive_error_to_ipc)?;
                    Ok(serde_json::to_value(RevokeShareResult {
                        share_id: params.share_id,
                        revoked: true,
                    })?)
                }
                IpcRequest::SyncControl(params) => {
                    let res = match params.command {
                        SyncControlCommand::Pause => self.daemon.set_sync_paused(true),
                        SyncControlCommand::Resume => self.daemon.set_sync_paused(false),
                        SyncControlCommand::SyncNow { path } => {
                            let acct = self.require_account()?;
                            let token = self.current_access_token(&acct)?;
                            let rel_priority = match path {
                                Some(raw_path) => {
                                    let rel = self.daemon.resolve_rel_path(&raw_path).ok_or_else(
                                        || {
                                            IpcError::InvalidRequest(
                                                "path is outside Outpost Drive mount".to_string(),
                                            )
                                        },
                                    )?;
                                    if rel.is_empty() {
                                        None
                                    } else {
                                        Some(rel)
                                    }
                                }
                                None => None,
                            };

                            let paused = self
                                .daemon
                                .counters
                                .read()
                                .map(|c| c.paused)
                                .unwrap_or(false);

                            // Serialize with background replay passes so two passes never
                            // upload the same Pending Change simultaneously.
                            let _op_guard = acct.sync_op_lock.lock().await;
                            let _transfer_guard = ActiveTransferGuard::enter(&self.daemon);

                            // Pull remote delta changes and retry previously failed Pending
                            // Changes before replaying uploads / downloading offline items
                            // (Spec M1 & Spec H2).
                            if !paused {
                                let os_adapter: Arc<dyn OsSyncAdapter> =
                                    Arc::new(DaemonOsSyncAdapter {
                                        daemon: Arc::clone(&self.daemon),
                                    });
                                let sync_engine = SyncEngine::with_config(
                                    acct.client.clone(),
                                    Arc::clone(&acct.storage),
                                    Arc::clone(&acct.content_store),
                                    os_adapter,
                                    SyncConfig::default(),
                                );
                                sync_engine
                                    .sync_delta_or_recover(&token)
                                    .await
                                    .map_err(map_drive_error_to_ipc)?;
                                acct.offline_engine
                                    .retry_all_failed()
                                    .map_err(map_drive_error_to_ipc)?;
                            }

                            let cache = acct.content_cache();
                            // When a specific path is requested, put its Available Offline
                            // downloads at the very front of the queue BEFORE pending uploads.
                            let report = if let Some(ref rel) = rel_priority {
                                let dl = cache
                                    .sync_now(&token, Some(rel.as_str()))
                                    .await
                                    .map_err(map_drive_error_to_ipc)?;
                                if !paused {
                                    let replay = acct
                                        .offline_engine
                                        .replay_all(&token)
                                        .await
                                        .map_err(map_drive_error_to_ipc)?;
                                    record_replay_last_error(
                                        &self.daemon,
                                        Some(&replay),
                                        Some(&dl),
                                    );
                                }
                                dl
                            } else {
                                let replay_opt = if !paused {
                                    Some(
                                        acct.offline_engine
                                            .replay_all(&token)
                                            .await
                                            .map_err(map_drive_error_to_ipc)?,
                                    )
                                } else {
                                    None
                                };
                                let dl = cache
                                    .sync_now(&token, None)
                                    .await
                                    .map_err(map_drive_error_to_ipc)?;
                                record_replay_last_error(
                                    &self.daemon,
                                    replay_opt.as_ref(),
                                    Some(&dl),
                                );
                                dl
                            };

                            let state_token = self.daemon.bump_state_token();
                            self.daemon.publish_event(IpcEvent::ItemStatusChanged {
                                state_token,
                                paths: Vec::new(),
                            });
                            self.daemon.sync_wake.notify_one();
                            self.daemon.publish_status_changed();

                            SyncControlResult {
                                paused,
                                message: if let Some(ref rel) = rel_priority {
                                    format!(
                                        "Synced {} ({} downloaded, {} already up to date)",
                                        rel,
                                        report.downloaded_ids.len(),
                                        report.already_fresh_ids.len()
                                    )
                                } else {
                                    format!(
                                        "Sync complete ({} downloaded, {} already up to date)",
                                        report.downloaded_ids.len(),
                                        report.already_fresh_ids.len()
                                    )
                                },
                                downloaded_count: Some(report.downloaded_ids.len()),
                                already_fresh_count: Some(report.already_fresh_ids.len()),
                                bytes_downloaded: Some(report.bytes_downloaded),
                            }
                        }
                    };
                    Ok(serde_json::to_value(res)?)
                }
                IpcRequest::CacheStatus => {
                    let acct = self.require_account()?;
                    let status = tokio::task::spawn_blocking(move || compute_cache_status(&acct))
                        .await
                        .map_err(|e| internal_ipc_error(e.to_string()))?
                        .map_err(map_drive_error_to_ipc)?;
                    Ok(serde_json::to_value(status)?)
                }
                IpcRequest::SetCacheLimit(params) => {
                    let acct = self.require_account()?;
                    let new_cap = ipc_cap_to_auto_cache(params.cap)
                        .map_err(|e| IpcError::InvalidRequest(e.to_string()))?;
                    let config_path = self.daemon.config_path.clone();
                    let status = tokio::task::spawn_blocking(move || {
                        let mut cfg = DriveAppConfig::load_or_default(&config_path)
                            .map_err(|e| internal_ipc_error(e.to_string()))?;
                        cfg.cache.cap = new_cap;
                        cfg.save(&config_path)
                            .map_err(|e| internal_ipc_error(e.to_string()))?;

                        {
                            let mut guard = acct
                                .configured_cap
                                .write()
                                .unwrap_or_else(|p| p.into_inner());
                            *guard = new_cap;
                        }

                        // Evict excess disposable auto-cache blocks down to the new cap
                        // without constructing a second ContentCache (never touching
                        // in-flight Available Offline `.tmp` files or splitting locks).
                        evict_auto_cache_to_cap(&acct.storage, new_cap)
                            .map_err(map_drive_error_to_ipc)?;

                        compute_cache_status(&acct).map_err(map_drive_error_to_ipc)
                    })
                    .await
                    .map_err(|e| internal_ipc_error(e.to_string()))??;
                    self.daemon.bump_state_token();
                    self.daemon.publish_status_changed();
                    Ok(serde_json::to_value(status)?)
                }
                IpcRequest::ListOffline => {
                    let acct = self.require_account()?;
                    let daemon = Arc::clone(&self.daemon);
                    let res = tokio::task::spawn_blocking(move || {
                        build_offline_list(&daemon, &acct).map_err(map_drive_error_to_ipc)
                    })
                    .await
                    .map_err(|e| internal_ipc_error(e.to_string()))??;
                    Ok(serde_json::to_value(res)?)
                }
                IpcRequest::SetAvailableOffline(params) => {
                    let acct = self.require_account()?;
                    let daemon = Arc::clone(&self.daemon);
                    let paths = params.paths;
                    let items = tokio::task::spawn_blocking(move || {
                        let cache = acct.content_cache();
                        // Validate ALL paths and verify every item exists BEFORE mutating
                        // durable marks so multi-path calls never half-apply silently.
                        let mut validated_items = Vec::with_capacity(paths.len());
                        for raw in &paths {
                            let rel = daemon.resolve_rel_path(raw).ok_or_else(|| {
                                IpcError::InvalidRequest(format!(
                                    "path is outside Outpost Drive mount: {raw}"
                                ))
                            })?;
                            if rel.is_empty() {
                                return Err(IpcError::InvalidRequest(
                                    "specify a file or folder path inside Outpost Drive"
                                        .to_string(),
                                ));
                            }
                            let item = acct
                                .storage
                                .get_remote_item_by_path(&rel)
                                .map_err(map_drive_error_to_ipc)?
                                .ok_or_else(|| IpcError::Remote {
                                    code: "not_found".to_string(),
                                    message: format!("Drive item not found: {rel}"),
                                })?;
                            validated_items.push(item);
                        }

                        let mut out = Vec::with_capacity(validated_items.len());
                        for item in validated_items {
                            let mark = cache
                                .mark_available_offline(&item.id)
                                .map_err(map_drive_error_to_ipc)?;
                            out.push(build_offline_entry(&daemon, &cache, &item, &mark));
                        }
                        Ok::<_, IpcError>(out)
                    })
                    .await
                    .map_err(|e| internal_ipc_error(e.to_string()))??;

                    let state_token = self.daemon.bump_state_token();
                    let event_paths: Vec<String> = items.iter().map(|i| i.path.clone()).collect();
                    self.daemon.publish_event(IpcEvent::ItemStatusChanged {
                        state_token,
                        paths: event_paths,
                    });
                    self.daemon.sync_wake.notify_one();
                    self.daemon.publish_status_changed();
                    Ok(serde_json::to_value(SetAvailableOfflineResult { items })?)
                }
                IpcRequest::FreeUpSpace(params) => {
                    let acct = self.require_account()?;
                    let daemon = Arc::clone(&self.daemon);
                    let report = tokio::task::spawn_blocking(move || {
                        let cache = acct.content_cache();
                        if let Some(raw_path) = params.path {
                            let rel = daemon.resolve_rel_path(&raw_path).ok_or_else(|| {
                                IpcError::InvalidRequest(
                                    "path is outside Outpost Drive mount".to_string(),
                                )
                            })?;
                            cache
                                .free_up_space_path(&rel)
                                .map_err(map_drive_error_to_ipc)
                        } else {
                            cache.free_up_space_global().map_err(map_drive_error_to_ipc)
                        }
                    })
                    .await
                    .map_err(|e| internal_ipc_error(e.to_string()))??;
                    let state_token = self.daemon.bump_state_token();
                    self.daemon.publish_event(IpcEvent::ItemStatusChanged {
                        state_token,
                        paths: Vec::new(),
                    });
                    self.daemon.publish_status_changed();
                    Ok(serde_json::to_value(FreeUpSpaceResult {
                        freed_bytes: report
                            .freed_auto_cache_bytes
                            .saturating_add(report.freed_offline_bytes),
                        unmarked_offline: report.unmarked_items,
                        evicted_blocks: 0,
                    })?)
                }
                IpcRequest::Logout(params) => {
                    let res = self.handle_logout(params).await?;
                    Ok(serde_json::to_value(res)?)
                }
                IpcRequest::ReloadAccount => {
                    let status = self.handle_reload_account().await?;
                    Ok(serde_json::to_value(status)?)
                }
                IpcRequest::MountControl(params) => {
                    if let Some(ref requested_mp) = params.mountpoint {
                        let req_path = Path::new(requested_mp);
                        if req_path != self.daemon.mountpoint.as_path() {
                            return Err(IpcError::InvalidRequest(format!(
                                "requested mountpoint {} does not match daemon mountpoint {}",
                                req_path.display(),
                                self.daemon.mountpoint.display()
                            )));
                        }
                    }
                    match params.command {
                        MountControlCommand::Status => {}
                        MountControlCommand::Unmount => {
                            #[cfg(target_os = "linux")]
                            {
                                let daemon = Arc::clone(&self.daemon);
                                tokio::task::spawn_blocking(move || {
                                    daemon.finalize_unmount_blocking(false)
                                })
                                .await
                                .map_err(|e| IpcError::InvalidRequest(e.to_string()))?
                                .map_err(|e| IpcError::InvalidRequest(e.to_string()))?;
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
            // Fast non-blocking refresh only — never spawn subprocesses in Drop!
            let (tray_mode, tray_changed) = self.daemon.tray_mode.refresh_fast();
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
            .ok_or_else(|| IpcError::Remote {
                code: "not_signed_in".to_string(),
                message: "not signed in to an Outpost Instance".to_string(),
            })
    }

    fn current_access_token(
        &self,
        acct: &ActiveAccountRuntime,
    ) -> std::result::Result<String, IpcError> {
        acct.keystore
            .load(&acct.account_key)
            .map_err(map_drive_error_to_ipc)?
            .map(|c| c.access_token.expose_secret().to_string())
            .ok_or_else(|| IpcError::Remote {
                code: "auth_required".to_string(),
                message: "no stored credentials".to_string(),
            })
    }

    async fn handle_logout(
        &self,
        params: outpost_drive_ipc::LogoutParams,
    ) -> std::result::Result<LogoutResult, IpcError> {
        let active_acct = self.daemon.account.read().ok().and_then(|g| g.clone());

        if let Some(acct) = active_acct {
            let export_dir_validated: Option<PathBuf> = match params.export_unsaved_dir.as_deref() {
                Some(raw) => Some(
                    validate_export_dir(
                        Path::new(raw),
                        Some(&self.daemon.mountpoint),
                        &acct.storage_roots,
                        acct.storage.paths(),
                    )
                    .map_err(|e| IpcError::InvalidRequest(e.to_string()))?,
                ),
                None => None,
            };

            // Fast pre-check BEFORE unmounting so a clearly blocked logout doesn't
            // disrupt an active mount.
            let initial_counts =
                count_unsaved_work(&acct.storage).map_err(|e| internal_ipc_error(e.to_string()))?;
            if initial_counts.has_unsaved() && export_dir_validated.is_none() && !params.discard {
                return Err(IpcError::Remote {
                    code: "unsaved_changes".to_string(),
                    message: format!(
                        "cannot sign out: {initial_counts} exist; wait to sync, pass --export-unsaved <dir>, or pass --discard"
                    ),
                });
            }

            // Hold sync_op_lock to pause background replay/downloads WITHOUT cancelling
            // `logout_cancel` yet, so if export fails or unmount is aborted the daemon's
            // sync loop and mount stay completely healthy (Spec M4).
            let _op_guard = acct.sync_op_lock.lock().await;

            // Perform `--export-unsaved` BEFORE unmounting or cancelling sync so a failed
            // export (disk full, permissions, missing staged file) never leaves the daemon
            // dead or unmounted.
            let pre_export_fp = unsaved_work_fingerprint(&acct.storage)
                .map_err(|e| internal_ipc_error(e.to_string()))?;
            let mut exported_dir: Option<String> = None;
            let mut exported_files = 0usize;
            if let Some(ref dir_path) = export_dir_validated {
                let acct_export = Arc::clone(&acct);
                let mp_export = self.daemon.mountpoint.clone();
                let dir_clone = dir_path.clone();
                exported_files = tokio::task::spawn_blocking(move || {
                    export_unsaved_copies(&acct_export.storage, Some(&mp_export), &dir_clone)
                })
                .await
                .map_err(|e| internal_ipc_error(e.to_string()))?
                .map_err(|e| IpcError::Remote {
                    code: "export_failed".to_string(),
                    message: format!("failed to export unsaved copies: {e}"),
                })?;
                exported_dir = Some(dir_path.display().to_string());
            }

            // Unmount FUSE3 now so no new desktop writes can slip in before final check/wipe.
            #[cfg(target_os = "linux")]
            {
                let daemon_for_unmount = Arc::clone(&self.daemon);
                tokio::task::spawn_blocking(move || {
                    daemon_for_unmount.finalize_unmount_blocking(false)
                })
                .await
                .map_err(|e| internal_ipc_error(e.to_string()))?
                .map_err(|e| internal_ipc_error(e.to_string()))?;
            }

            // Re-count AFTER FUSE3 unmount so any write that landed between the pre-check
            // and unmount is guaranteed to be caught (and remount cleanly with sync still
            // alive if we must abort).
            let final_counts =
                count_unsaved_work(&acct.storage).map_err(|e| internal_ipc_error(e.to_string()))?;
            let post_unmount_fp = unsaved_work_fingerprint(&acct.storage)
                .map_err(|e| internal_ipc_error(e.to_string()))?;
            if final_counts.has_unsaved() && export_dir_validated.is_none() && !params.discard {
                #[cfg(target_os = "linux")]
                {
                    let d = Arc::clone(&self.daemon);
                    let a = Arc::clone(&acct);
                    let rt = self.runtime_handle.clone();
                    let _ =
                        tokio::task::spawn_blocking(move || d.mount_account_blocking(&a, rt)).await;
                }
                return Err(IpcError::Remote {
                    code: "unsaved_changes".to_string(),
                    message: format!(
                        "cannot sign out: {final_counts} appeared before unmount; wait to sync, pass --export-unsaved <dir>, or pass --discard"
                    ),
                });
            }

            // If new unsaved work appeared between the pre-unmount export and unmount,
            // export the final post-unmount snapshot; remount cleanly if that fails.
            if let Some(ref dir_path) = export_dir_validated {
                if post_unmount_fp != pre_export_fp {
                    let acct_export = Arc::clone(&acct);
                    let dir_clone = dir_path.clone();
                    match tokio::task::spawn_blocking(move || {
                        export_unsaved_copies(&acct_export.storage, None, &dir_clone)
                    })
                    .await
                    {
                        Ok(Ok(count)) => {
                            exported_files = exported_files.saturating_add(count);
                        }
                        Ok(Err(e)) => {
                            #[cfg(target_os = "linux")]
                            {
                                let d = Arc::clone(&self.daemon);
                                let a = Arc::clone(&acct);
                                let rt = self.runtime_handle.clone();
                                let _ = tokio::task::spawn_blocking(move || {
                                    d.mount_account_blocking(&a, rt)
                                })
                                .await;
                            }
                            return Err(IpcError::Remote {
                                code: "export_failed".to_string(),
                                message: format!("failed to export unsaved copies: {e}"),
                            });
                        }
                        Err(e) => {
                            #[cfg(target_os = "linux")]
                            {
                                let d = Arc::clone(&self.daemon);
                                let a = Arc::clone(&acct);
                                let rt = self.runtime_handle.clone();
                                let _ = tokio::task::spawn_blocking(move || {
                                    d.mount_account_blocking(&a, rt)
                                })
                                .await;
                            }
                            return Err(internal_ipc_error(e.to_string()));
                        }
                    }
                }
            }

            // Only after export and unmount succeed: cancel background sync, revoke token,
            // wipe local storage, and detach daemon account!
            acct.logout_cancel.cancel();
            #[cfg(target_os = "linux")]
            acct.access_provider.set_offline();

            let token_revoked = revoke_and_wipe_account(
                &acct.client,
                acct.keystore.as_ref().as_ref(),
                &acct.storage_roots,
                &acct.account_key,
                &self.daemon.config_path,
            )
            .await
            .map_err(|e| internal_ipc_error(e.to_string()))?;

            self.daemon.deny_mount_and_unmount_now(false);
            if let Ok(mut guard) = self.daemon.account.write() {
                *guard = None;
            }
            if let Ok(mut c) = self.daemon.counters.write() {
                *c = DaemonSyncCounters::default();
            }
            self.daemon.bump_state_token();
            self.daemon.publish_status_changed();

            let (discarded_pending, discarded_conflicts) = if exported_dir.is_some() {
                (0, 0)
            } else {
                (final_counts.pending_changes, final_counts.conflicts)
            };

            return Ok(LogoutResult {
                signed_out: true,
                unmounted: !self.daemon.mounted.load(Ordering::SeqCst),
                token_revoked,
                exported_dir,
                exported_files,
                discarded_pending_changes: discarded_pending,
                discarded_conflicts,
            });
        }

        // Handle logout for a locked account (daemon.account is None when locked, Finding #10).
        let cfg = DriveAppConfig::load_or_default(&self.daemon.config_path)
            .map_err(|e| internal_ipc_error(e.to_string()))?;
        let Some(account_key) = resolve_active_account_key(&cfg, &self.daemon.storage_roots)
            .map_err(|e| internal_ipc_error(e.to_string()))?
        else {
            return Err(IpcError::Remote {
                code: "not_signed_in".to_string(),
                message: "not signed in to an Outpost Instance".to_string(),
            });
        };

        let storage = AccountStorage::open(&self.daemon.storage_roots, &account_key)
            .map_err(map_drive_error_to_ipc)?;
        let export_dir_validated: Option<PathBuf> = match params.export_unsaved_dir.as_deref() {
            Some(raw) => Some(
                validate_export_dir(
                    Path::new(raw),
                    Some(&self.daemon.mountpoint),
                    &self.daemon.storage_roots,
                    storage.paths(),
                )
                .map_err(|e| IpcError::InvalidRequest(e.to_string()))?,
            ),
            None => None,
        };

        let counts = count_unsaved_work(&storage).map_err(|e| internal_ipc_error(e.to_string()))?;
        if counts.has_unsaved() && export_dir_validated.is_none() && !params.discard {
            return Err(IpcError::Remote {
                code: "unsaved_changes".to_string(),
                message: format!(
                    "cannot sign out: {counts} exist on this locked account; pass --export-unsaved <dir> or --discard"
                ),
            });
        }

        let mut exported_dir: Option<String> = None;
        let mut exported_files = 0usize;
        if let Some(dir_path) = export_dir_validated {
            exported_files =
                export_unsaved_copies(&storage, None, &dir_path).map_err(|e| IpcError::Remote {
                    code: "export_failed".to_string(),
                    message: format!("failed to export unsaved copies: {e}"),
                })?;
            exported_dir = Some(dir_path.display().to_string());
        }
        drop(storage);

        // Best-effort delete any residual keystore entry (locked accounts already dropped credentials).
        if let Ok(ks) = open_configured_keystore(
            &cfg,
            &self.daemon.storage_roots,
            self.daemon.passphrase_env.as_deref(),
        ) {
            let _ = ks.delete(&account_key);
        }

        wipe_account_dirs_and_config(
            &self.daemon.storage_roots,
            &account_key,
            &self.daemon.config_path,
        )
        .map_err(|e| internal_ipc_error(e.to_string()))?;

        if let Ok(mut c) = self.daemon.counters.write() {
            *c = DaemonSyncCounters::default();
        }
        self.daemon.bump_state_token();
        self.daemon.publish_status_changed();

        let (discarded_pending, discarded_conflicts) = if exported_dir.is_some() {
            (0, 0)
        } else {
            (counts.pending_changes, counts.conflicts)
        };

        Ok(LogoutResult {
            signed_out: true,
            unmounted: !self.daemon.mounted.load(Ordering::SeqCst),
            token_revoked: false,
            exported_dir,
            exported_files,
            discarded_pending_changes: discarded_pending,
            discarded_conflicts,
        })
    }

    async fn handle_reload_account(&self) -> std::result::Result<DaemonStatus, IpcError> {
        if self
            .daemon
            .account
            .read()
            .ok()
            .and_then(|g| g.clone())
            .is_some()
        {
            return Ok(self.daemon.build_daemon_status());
        }

        let cfg = DriveAppConfig::load_or_default(&self.daemon.config_path)
            .map_err(|e| internal_ipc_error(e.to_string()))?;
        let Some(account_key) = resolve_active_account_key(&cfg, &self.daemon.storage_roots)
            .map_err(|e| internal_ipc_error(e.to_string()))?
        else {
            return Ok(self.daemon.build_daemon_status());
        };

        let keystore = Arc::new(
            open_configured_keystore(
                &cfg,
                &self.daemon.storage_roots,
                self.daemon.passphrase_env.as_deref(),
            )
            .map_err(|e| IpcError::Remote {
                code: "keystore_error".to_string(),
                message: e.to_string(),
            })?,
        );
        let storage = Arc::new(
            AccountStorage::open(&self.daemon.storage_roots, &account_key)
                .map_err(map_drive_error_to_ipc)?,
        );
        if storage
            .lock_status()
            .map_err(map_drive_error_to_ipc)?
            .locked
        {
            return Err(IpcError::Remote {
                code: "account_locked".to_string(),
                message: "account is still locked; sign in to unlock".to_string(),
            });
        }

        let mut client_cfg = DriveClientConfig::new(account_key.instance_url.clone()).with_device(
            DeviceMetadata::current(
                DeviceMetadata::default_device_name(),
                env!("CARGO_PKG_VERSION"),
            ),
        );
        if let Some(ref ca) = cfg.ca_cert_path {
            client_cfg = client_cfg.with_ca_cert(ca);
        }
        let client = DriveHttpClient::new(client_cfg).map_err(map_drive_error_to_ipc)?;
        let content_store: Arc<dyn ContentStore> =
            Arc::new(LocalContentStore::new(storage.paths().clone()));
        let cache_cfg = CacheConfig {
            cap: cfg.cache.cap,
            ..CacheConfig::default()
        };
        let content_cache = Arc::new(
            ContentCache::new(client.clone(), Arc::clone(&storage), cache_cfg)
                .map_err(map_drive_error_to_ipc)?,
        );
        let offline_engine = Arc::new(OfflineWriteEngine::new(
            client.clone(),
            Arc::clone(&storage),
            Arc::clone(&content_store),
            ReplayConfig::default(),
        ));
        let shares_client = ShareLinksClient::new(client.clone());

        let initial_creds = keystore.load(&account_key).ok().flatten();
        #[cfg(target_os = "linux")]
        let access_provider = match initial_creds {
            Some(ref creds) => Arc::new(StaticAccessProvider::online(
                creds.access_token.expose_secret().to_string(),
            )),
            None => Arc::new(StaticAccessProvider::offline()),
        };
        #[cfg(not(target_os = "linux"))]
        let _ = &initial_creds;

        let runtime = Arc::new(ActiveAccountRuntime {
            account_key: account_key.clone(),
            client,
            keystore,
            storage,
            storage_roots: self.daemon.storage_roots.clone(),
            content_store,
            content_cache,
            configured_cap: RwLock::new(cfg.cache.cap),
            offline_engine,
            shares_client,
            updates_config: cfg.updates.clone(),
            ca_cert_path: cfg.ca_cert_path.clone(),
            logout_cancel: self.daemon.shutdown.child_token(),
            sync_op_lock: Arc::new(tokio::sync::Mutex::new(())),
            #[cfg(target_os = "linux")]
            access_provider,
        });

        self.daemon.clear_mount_denied_after_abort();
        if let Ok(mut guard) = self.daemon.account.write() {
            *guard = Some(Arc::clone(&runtime));
        }
        if let Ok(mut c) = self.daemon.counters.write() {
            c.state = "idle".to_string();
            c.signed_in = true;
            c.locked = false;
            c.lock_reason = None;
            c.instance_url = Some(account_key.instance_url.to_string());
            c.user_id = Some(account_key.user_id.clone());
        }

        #[cfg(target_os = "linux")]
        {
            let d = Arc::clone(&self.daemon);
            let r = Arc::clone(&runtime);
            let rt = self.runtime_handle.clone();
            tokio::task::spawn_blocking(move || d.mount_account_blocking(&r, rt))
                .await
                .map_err(|e| internal_ipc_error(e.to_string()))?
                .map_err(|e| internal_ipc_error(e.to_string()))?;
        }

        let sync_daemon = Arc::clone(&self.daemon);
        let sync_shutdown = runtime.logout_cancel.clone();
        let rt = self.runtime_handle.clone();
        let task = tokio::spawn(async move {
            run_sync_supervisor(sync_daemon, runtime, sync_shutdown, rt).await;
        });
        if let Ok(mut slot) = self.daemon.sync_task.lock() {
            if let Some(old) = slot.replace(task) {
                old.abort();
            }
        }

        self.daemon.bump_state_token();
        self.daemon.publish_status_changed();
        Ok(self.daemon.build_daemon_status())
    }

    async fn handle_perform_action(
        &self,
        action: ContextActionId,
        paths: &[String],
    ) -> std::result::Result<PerformActionResult, IpcError> {
        match action {
            ContextActionId::ResolveConflicts => {
                let dispatched = self.daemon.dispatch_open_ui(UiTab::Conflicts);
                match dispatched.handled_by {
                    OpenUiTarget::OmarchyPanel | OpenUiTarget::ExistingOfflineManager => {
                        Ok(PerformActionResult {
                            action,
                            affected: paths.len(),
                            share_url: None,
                            message: Some("Focused conflicts view".to_string()),
                        })
                    }
                    OpenUiTarget::SpawnNeeded => {
                        let open_opts = OpenUiOptions::new(
                            UiTab::Conflicts,
                            self.daemon.socket_path.clone(),
                            Some(self.daemon.omarchy_shell_bin.clone()),
                            None,
                        );
                        match run_open_ui(&open_opts).await {
                            Ok(_) => Ok(PerformActionResult {
                                action,
                                affected: paths.len(),
                                share_url: None,
                                message: Some("Opened conflicts view".to_string()),
                            }),
                            Err(err) => Err(IpcError::InvalidRequest(err.to_string())),
                        }
                    }
                }
            }
            ContextActionId::MakeAvailableOffline => {
                let acct = self.require_account()?;
                let daemon = Arc::clone(&self.daemon);
                let paths_owned = paths.to_vec();
                let affected = tokio::task::spawn_blocking(move || {
                    let cache = acct.content_cache();
                    let mut count = 0usize;
                    for raw in &paths_owned {
                        if let Some(rel) = daemon.resolve_rel_path(raw) {
                            if !rel.is_empty() && cache.mark_available_offline_by_path(&rel).is_ok()
                            {
                                count += 1;
                            }
                        }
                    }
                    count
                })
                .await
                .map_err(|e| IpcError::InvalidRequest(e.to_string()))?;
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
                let daemon = Arc::clone(&self.daemon);
                let paths_owned = paths.to_vec();
                let affected = tokio::task::spawn_blocking(move || {
                    let cache = acct.content_cache();
                    let mut count = 0usize;
                    for raw in &paths_owned {
                        if let Some(rel) = daemon.resolve_rel_path(raw) {
                            if !rel.is_empty() && cache.free_up_space_path(&rel).is_ok() {
                                count += 1;
                            }
                        }
                    }
                    count
                })
                .await
                .map_err(|e| IpcError::InvalidRequest(e.to_string()))?;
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
                if let Ok(acct) = self.require_account() {
                    let _ = acct.offline_engine.retry_all_failed();
                }
                self.daemon
                    .delta_pull_requested
                    .store(true, Ordering::SeqCst);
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

fn internal_ipc_error(message: String) -> IpcError {
    IpcError::Remote {
        code: "internal_error".to_string(),
        message,
    }
}

fn map_drive_error_to_ipc(err: DriveError) -> IpcError {
    match err {
        DriveError::InvalidConfig(_) | DriveError::InvalidInstanceUrl(_) => {
            IpcError::InvalidRequest(err.to_string())
        }
        DriveError::ItemNotFound { .. }
        | DriveError::ConflictNotFound { .. }
        | DriveError::ShareLinkNotFound { .. } => IpcError::Remote {
            code: "not_found".to_string(),
            message: err.to_string(),
        },
        DriveError::FreeUpSpaceBlocked { .. } => IpcError::Remote {
            code: "blocked_by_pending_changes".to_string(),
            message: err.to_string(),
        },
        DriveError::AccountLocked { .. } => IpcError::Remote {
            code: "account_locked".to_string(),
            message: err.to_string(),
        },
        DriveError::OAuthInvalidGrant { .. } | DriveError::OAuthDenied => IpcError::Remote {
            code: "auth_required".to_string(),
            message: err.to_string(),
        },
        DriveError::ProtocolTooOld { .. } => IpcError::Remote {
            code: "protocol_too_old".to_string(),
            message: err.to_string(),
        },
        DriveError::HttpTransport(_) => IpcError::Remote {
            code: "network_error".to_string(),
            message: err.to_string(),
        },
        DriveError::KeystoreUnavailable { .. }
        | DriveError::KeystoreInvalidConfig(_)
        | DriveError::KeystoreIo(_)
        | DriveError::KeystoreDecryptionFailed(_) => IpcError::Remote {
            code: "keystore_error".to_string(),
            message: err.to_string(),
        },
        other => internal_ipc_error(other.to_string()),
    }
}

fn evict_auto_cache_to_cap(
    storage: &AccountStorage,
    cap: AutoCacheCap,
) -> outpost_drive_core::Result<()> {
    let free = OsFilesystemStats
        .available_bytes(&storage.paths().blocks_dir)
        .unwrap_or(0);
    let current = storage.total_cached_block_bytes()?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let snap = compute_cache_cap(free, current, cap, FREE_DISK_FLOOR_BYTES, now);
    if current <= snap.effective_cap_bytes {
        return Ok(());
    }

    let mut remaining = current;
    while remaining > snap.effective_cap_bytes {
        let batch = storage.list_lru_cached_blocks(64)?;
        if batch.is_empty() {
            break;
        }
        let mut evicted_any = false;
        for blk in batch {
            if remaining <= snap.effective_cap_bytes {
                break;
            }
            if let Ok(path) = storage
                .paths()
                .block_file_path(&blk.item_id, blk.block_index)
            {
                let _ = std::fs::remove_file(path);
            }
            if let Some(bytes) = storage.delete_cached_block(&blk.item_id, blk.block_index)? {
                remaining = remaining.saturating_sub(bytes);
                evicted_any = true;
            }
        }
        if !evicted_any {
            break;
        }
    }
    Ok(())
}

fn record_replay_last_error(
    daemon: &DaemonState,
    replay: Option<&outpost_drive_core::offline::ReplayReport>,
    offline: Option<&outpost_drive_core::content::OfflineSyncReport>,
) {
    let first_err = replay
        .and_then(|r| {
            r.stopped_transient_error
                .clone()
                .or_else(|| r.failed.first().map(|(id, msg)| format!("{id}: {msg}")))
        })
        .or_else(|| {
            offline.and_then(|o| {
                o.failed_items
                    .first()
                    .map(|f| format!("{}: {}", f.path, f.error))
            })
        });

    if let Ok(mut c) = daemon.counters.write() {
        c.last_error = first_err;
    }
}

/// RAII guard incrementing `DaemonSyncCounters::active_transfers` while an upload/download
/// pass is in flight and guaranteeing decrement even on task abort.
struct ActiveTransferGuard {
    daemon: Arc<DaemonState>,
}

impl ActiveTransferGuard {
    fn enter(daemon: &Arc<DaemonState>) -> Self {
        if let Ok(mut c) = daemon.counters.write() {
            c.active_transfers = c.active_transfers.saturating_add(1);
            if !c.paused && c.online && !c.locked && c.signed_in {
                c.state = "syncing".to_string();
            }
        }
        daemon.publish_status_changed();
        Self {
            daemon: Arc::clone(daemon),
        }
    }
}

impl Drop for ActiveTransferGuard {
    fn drop(&mut self) {
        if let Ok(mut c) = self.daemon.counters.write() {
            c.active_transfers = c.active_transfers.saturating_sub(1);
            if c.active_transfers == 0
                && !c.paused
                && c.online
                && !c.locked
                && c.signed_in
                && c.state == "syncing"
            {
                c.state = "idle".to_string();
            }
        }
        self.daemon.publish_status_changed();
    }
}

fn build_offline_entry(
    daemon: &DaemonState,
    cache: &ContentCache,
    item: &outpost_drive_core::storage::RemoteDriveItem,
    mark: &outpost_drive_core::storage::AvailableOfflineMark,
) -> OfflineItemEntry {
    let hyd = cache
        .item_state(&item.id)
        .unwrap_or(ItemHydrationState::AvailableOfflinePending);
    let sync_state = match hyd {
        ItemHydrationState::AvailableOffline => PathSyncState::AvailableOffline,
        ItemHydrationState::AvailableOfflinePending => PathSyncState::Downloading,
        ItemHydrationState::Cached => PathSyncState::Cached,
        ItemHydrationState::OnlineOnly => PathSyncState::OnlineOnly,
    };
    let rel_path = item.path.trim_start_matches('/').to_string();
    let full_path = daemon.mountpoint.join(&rel_path).display().to_string();
    OfflineItemEntry {
        item_id: item.id.clone(),
        path: full_path,
        rel_path,
        kind: item.kind.clone(),
        recursive: mark.recursive,
        sync_state,
        display_label: sync_state.display_label().to_string(),
        size_bytes: item.size_bytes.max(0) as u64,
        marked_at: mark.marked_at,
    }
}

fn build_offline_list(
    daemon: &DaemonState,
    acct: &ActiveAccountRuntime,
) -> outpost_drive_core::Result<ListOfflineResult> {
    let cache = acct.content_cache();
    let marks = acct.storage.list_available_offline_marks()?;
    let mut items = Vec::with_capacity(marks.len());
    for mark in marks {
        if let Some(item) = acct.storage.get_remote_item(&mark.item_id)? {
            items.push(build_offline_entry(daemon, &cache, &item, &mark));
        }
    }
    items.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok(ListOfflineResult {
        mountpoint: daemon.mountpoint.display().to_string(),
        items,
    })
}

fn compute_cache_status(
    acct: &ActiveAccountRuntime,
) -> outpost_drive_core::Result<CacheStatusResult> {
    let cap = acct.configured_cap();
    let free = OsFilesystemStats
        .available_bytes(&acct.storage.paths().blocks_dir)
        .unwrap_or(0);
    let current = acct.storage.total_cached_block_bytes()?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let snap = compute_cache_cap(free, current, cap, FREE_DISK_FLOOR_BYTES, now);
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
        configured_cap: Some(auto_cache_cap_to_ipc(cap)),
    })
}

fn conflict_to_summary(
    storage: &AccountStorage,
    mountpoint: &Path,
    c: ConflictRecord,
) -> ConflictSummary {
    let server_copy_abs_path = c
        .server_copy_path
        .as_deref()
        .and_then(|rel| storage.paths().resolve_durable_relative_path(rel).ok())
        .map(|p| p.display().to_string());
    let local_mount_path = mountpoint.join(c.local_path.trim_start_matches('/'));
    let local_abs_path = if local_mount_path.exists() {
        Some(local_mount_path.display().to_string())
    } else {
        c.local_copy_path
            .as_deref()
            .and_then(|rel| storage.paths().resolve_durable_relative_path(rel).ok())
            .map(|p| p.display().to_string())
            .or_else(|| Some(local_mount_path.display().to_string()))
    };
    ConflictSummary {
        id: c.id,
        item_id: c.item_id,
        local_path: c.local_path,
        server_copy_path: c.server_copy_path,
        local_abs_path,
        server_copy_abs_path,
        local_copy_path: c.local_copy_path,
        local_modified_at: c.local_modified_at.map(|v| v.to_string()),
        server_modified_at: c.server_modified_at.map(|v| v.to_string()),
        server_write_etag: c.server_write_etag,
        server_content_sha256: c.server_content_sha256,
        local_sha256: c.local_sha256,
        server_device_name: c.server_device_name,
        server_source: c.server_source,
        pending_change_id: c.pending_change_id,
        active_share_count: (c.active_share_count > 0).then_some(c.active_share_count),
        affected_item_count: (c.affected_item_count > 0).then_some(c.affected_item_count),
        reason: c.reason,
        created_at: c.created_at,
    }
}

/// Runs the Outpost Drive daemon until `SIGTERM` / `SIGINT` or cancellation.
pub async fn run_daemon(opts: DaemonOptions) -> Result<()> {
    // 0. Install SIGTERM/SIGINT handlers IMMEDIATELY before mounting or binding anything
    //    so a signal arriving during startup cancels cleanly instead of leaving a stale mount.
    let shutdown = CancellationToken::new();
    let _signal_task = spawn_shutdown_signal_listener(shutdown.clone());

    // 1. Single-instance locks: both the runtime-dir lock AND the storage data-root lock
    //    (so two daemons with different --socket values can never corrupt one mount/storage).
    let runtime_lock_path = opts
        .socket_path
        .parent()
        .map(|p| p.join(DAEMON_LOCK_FILENAME))
        .unwrap_or_else(|| PathBuf::from(DAEMON_LOCK_FILENAME));
    let _runtime_lock = InstanceLock::acquire(&runtime_lock_path)?;

    let storage_roots = StorageRoots::from_xdg_env()?;
    let storage_lock_path = storage_roots.data_root.join(DAEMON_LOCK_FILENAME);
    let _storage_lock = if storage_lock_path != runtime_lock_path {
        Some(InstanceLock::acquire(&storage_lock_path)?)
    } else {
        None
    };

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

    let env_tray = std::env::var(ENV_TRAY_MODE).ok();
    let configured_tray_mode =
        resolve_configured_tray_mode(opts.tray_mode_override, env_tray.as_deref(), cfg.tray.mode);

    let leases = PluginLeaseRegistry::default();
    let probe: Arc<dyn OmarchyProbe> = Arc::new(CommandOmarchyProbe::new(&opts.omarchy_shell_bin));
    // Non-blocking construction: initial `omarchy-shell` probe runs asynchronously in
    // `spawn_watcher` AFTER mount + READY=1 so a hung shell never blocks startup.
    let tray_mode = TrayModeController::new(
        configured_tray_mode,
        opts.omarchy_shell_json_path.clone(),
        probe,
        leases.clone(),
    );

    let (tray_state_tx, tray_state_rx) = watch::channel(TraySnapshot {
        mountpoint: mountpoint.clone(),
        ..TraySnapshot::default()
    });

    let daemon = Arc::new(DaemonState {
        config_path: opts.config_path.clone(),
        storage_roots: storage_roots.clone(),
        passphrase_env: opts.passphrase_env.clone(),
        shutdown: shutdown.clone(),
        sync_task: Mutex::new(None),
        mountpoint: mountpoint.clone(),
        socket_path: opts.socket_path.clone(),
        omarchy_shell_bin: opts.omarchy_shell_bin.clone(),
        listen_prepare_for_sleep: opts.listen_prepare_for_sleep,
        mounted: AtomicBool::new(false),
        state_token: AtomicU64::new(1),
        counters: RwLock::new(DaemonSyncCounters::default()),
        account: RwLock::new(None),
        mount_lifecycle: Mutex::new(MountLifecycle::default()),
        leases,
        tray_mode: Arc::clone(&tray_mode),
        registered_roots: Mutex::new(BTreeMap::new()),
        pending_open_ui_tab: Mutex::new(None),
        publisher: RwLock::new(None),
        tray_snapshot_lock: Mutex::new(()),
        tray_state_tx,
        sync_wake: Arc::new(Notify::new()),
        delta_pull_requested: AtomicBool::new(false),
    });

    if shutdown.is_cancelled() {
        return Ok(());
    }

    // 3. Resolve account & keystore, enforce pending/unverified revocation checks, and
    //    mount FUSE3 offline-first strictly BEFORE sending sd_notify("READY=1").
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
            daemon.deny_mount_and_unmount_now(false);
        } else if storage.lock_status()?.locked {
            daemon.deny_mount_and_unmount_now(false);
            if let Ok(mut c) = daemon.counters.write() {
                let lock = storage.lock_status()?;
                c.state = "locked".to_string();
                c.locked = true;
                c.lock_reason = lock.reason;
                c.signed_in = false;
                c.instance_url = Some(account_key.instance_url.to_string());
                c.user_id = Some(account_key.user_id.clone());
            }
        } else {
            // Check unverified revocation flag persisted before a crash/offline restart (H6).
            let verification_pending = storage.revocation_verification_pending()?;

            // Load credentials carefully: a transient keyring read error (e.g. locked keyring
            // right after login) must NOT block offline-first mounting of an unlocked account.
            let initial_creds = match keystore.load(&account_key) {
                Ok(Some(c)) => Some(c),
                Ok(None) => None,
                Err(err) => {
                    eprintln!(
                        "outpost-drive: keystore temporarily unavailable at startup ({err}); starting offline"
                    );
                    None
                }
            };

            let should_activate_runtime = initial_creds.is_some()
                || verification_pending.is_some()
                || storage.sync_state()?.snapshot_complete;

            if should_activate_runtime {
                let cache_cfg = CacheConfig {
                    cap: cfg.cache.cap,
                    ..CacheConfig::default()
                };
                let content_cache = Arc::new(ContentCache::new(
                    client.clone(),
                    Arc::clone(&storage),
                    cache_cfg,
                )?);
                let offline_engine = Arc::new(OfflineWriteEngine::new(
                    client.clone(),
                    Arc::clone(&storage),
                    Arc::clone(&content_store),
                    ReplayConfig::default(),
                ));
                let shares_client = ShareLinksClient::new(client.clone());

                #[cfg(target_os = "linux")]
                let access_provider = match initial_creds {
                    Some(ref creds) => Arc::new(StaticAccessProvider::online(
                        creds.access_token.expose_secret().to_string(),
                    )),
                    None => Arc::new(StaticAccessProvider::offline()),
                };
                #[cfg(not(target_os = "linux"))]
                let _ = &initial_creds;

                let runtime = Arc::new(ActiveAccountRuntime {
                    account_key: account_key.clone(),
                    client,
                    keystore,
                    storage,
                    storage_roots: storage_roots.clone(),
                    content_store,
                    content_cache,
                    configured_cap: RwLock::new(cfg.cache.cap),
                    offline_engine,
                    shares_client,
                    updates_config: cfg.updates.clone(),
                    ca_cert_path: cfg.ca_cert_path.clone(),
                    logout_cancel: shutdown.child_token(),
                    sync_op_lock: Arc::new(tokio::sync::Mutex::new(())),
                    #[cfg(target_os = "linux")]
                    access_provider,
                });

                if let Ok(mut guard) = daemon.account.write() {
                    *guard = Some(Arc::clone(&runtime));
                }

                if verification_pending.is_some() {
                    // MUST stay unmounted until server confirms token status (H6)!
                    daemon.deny_mount_and_unmount_now(true);
                    if let Ok(mut c) = daemon.counters.write() {
                        c.state = "verifying_revocation".to_string();
                        c.signed_in = true;
                        c.locked = false;
                        c.instance_url = Some(account_key.instance_url.to_string());
                        c.user_id = Some(account_key.user_id.clone());
                    }
                } else {
                    if let Ok(mut c) = daemon.counters.write() {
                        c.state = "idle".to_string();
                        c.signed_in = true;
                        c.locked = false;
                        c.instance_url = Some(account_key.instance_url.to_string());
                        c.user_id = Some(account_key.user_id.clone());
                    }

                    // Offline-first FUSE3 mount MUST succeed BEFORE binding readiness & READY=1.
                    #[cfg(target_os = "linux")]
                    if !shutdown.is_cancelled() {
                        let daemon_for_mount = Arc::clone(&daemon);
                        let runtime_for_mount = Arc::clone(&runtime);
                        let handle = tokio::runtime::Handle::current();
                        tokio::task::spawn_blocking(move || {
                            daemon_for_mount.mount_account_blocking(&runtime_for_mount, handle)
                        })
                        .await
                        .map_err(|e| CliError::Config(format!("mount task panicked: {e}")))??;
                    }
                }

                active_runtime = Some(runtime);
            }
        }
    }

    if shutdown.is_cancelled() {
        #[cfg(target_os = "linux")]
        {
            let daemon_for_unmount = Arc::clone(&daemon);
            let _ = tokio::task::spawn_blocking(move || {
                let _ = daemon_for_unmount.finalize_unmount_blocking(true);
            })
            .await;
        }
        return Ok(());
    }

    // 4. Bind the 0600 NDJSON Unix-domain socket IPC server & attach lock-free publisher.
    let handler = Arc::new(DaemonIpcHandler {
        daemon: Arc::clone(&daemon),
        runtime_handle: tokio::runtime::Handle::current(),
    });
    let ipc_server: IpcServerHandle =
        IpcServer::start(&opts.socket_path, handler, IpcServerConfig::default())?;
    let publisher = ipc_server.publisher();
    if let Ok(mut g) = daemon.publisher.write() {
        *g = Some(publisher);
    }

    // 5. Start live tray_mode watcher (inotify on shell.json + initial async probe + lease timers)
    //    and wire the daemon-owned ksni SNI tray host directly to its live transitions.
    daemon.sync_tray_snapshot();
    let tray_daemon = Arc::clone(&daemon);
    let tray_watcher = tray_mode.spawn_watcher(
        shutdown.clone(),
        Arc::new(move |snap| {
            tray_daemon.publish_event(IpcEvent::TrayModeChanged { tray_mode: snap });
        }),
    );

    let tray_host = spawn_tray_host(
        TrayHostConfig::default(),
        tray_mode.subscribe(),
        tray_mode.subscribe_initial_probe(),
        tray_state_rx,
        shutdown.clone(),
    );
    let tray_cmd_task =
        spawn_tray_command_dispatcher(Arc::clone(&daemon), tray_host.command_rx, shutdown.clone());
    let mut tray_host_task = tray_host.join_handle;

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

    // 8. Spawn background offline-first sync + SSE + concurrent replay supervisor loop.
    let rt_handle = tokio::runtime::Handle::current();
    if let Some(acct) = active_runtime {
        let sync_daemon = Arc::clone(&daemon);
        let sync_shutdown = acct.logout_cancel.clone();
        let handle = tokio::spawn(async move {
            run_sync_supervisor(sync_daemon, acct, sync_shutdown, rt_handle).await;
        });
        if let Ok(mut slot) = daemon.sync_task.lock() {
            *slot = Some(handle);
        }
    }

    // 9. Wait for SIGTERM / SIGINT for clean bounded unmount and teardown.
    shutdown.cancelled().await;
    let _ = sd_notify::notify_stopping();

    // Unmount FUSE3 FIRST (with bounded join + lazy detach fallback) so SIGTERM is
    // guaranteed to unmount cleanly well within systemd's TimeoutStopSec=15s even if
    // a network request or subprocess is stalled (H2 & M2).
    #[cfg(target_os = "linux")]
    {
        let daemon_for_unmount = Arc::clone(&daemon);
        let _ = tokio::task::spawn_blocking(move || {
            let _ = daemon_for_unmount.finalize_unmount_blocking(true);
        })
        .await;
    }

    let sync_task = daemon.sync_task.lock().ok().and_then(|mut g| g.take());
    if let Some(mut task) = sync_task {
        if tokio::time::timeout(SHUTDOWN_TASK_JOIN_TIMEOUT, &mut task)
            .await
            .is_err()
        {
            task.abort();
        }
    }
    let mut tray_watcher = tray_watcher;
    if tokio::time::timeout(SHUTDOWN_TASK_JOIN_TIMEOUT, &mut tray_watcher)
        .await
        .is_err()
    {
        tray_watcher.abort();
    }
    if tokio::time::timeout(SHUTDOWN_TASK_JOIN_TIMEOUT, &mut tray_host_task)
        .await
        .is_err()
    {
        tray_host_task.abort();
    }
    let mut tray_cmd_task = tray_cmd_task;
    if tokio::time::timeout(SHUTDOWN_TASK_JOIN_TIMEOUT, &mut tray_cmd_task)
        .await
        .is_err()
    {
        tray_cmd_task.abort();
    }

    if let Ok(mut g) = daemon.publisher.write() {
        *g = None;
    }
    let _ = tokio::time::timeout(SHUTDOWN_TASK_JOIN_TIMEOUT, ipc_server.shutdown()).await;

    Ok(())
}

async fn run_sync_supervisor(
    daemon: Arc<DaemonState>,
    acct: Arc<ActiveAccountRuntime>,
    shutdown: CancellationToken,
    runtime_handle: tokio::runtime::Handle,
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
    let mut consecutive_401_refreshes: u32 = 0;

    loop {
        if shutdown.is_cancelled() {
            break;
        }

        // H6: If an unverified revocation was recorded before restart, verify against
        // POST /api/v1/oauth/token FIRST before syncing or allowing mounts!
        if acct
            .storage
            .revocation_verification_pending()
            .ok()
            .flatten()
            .is_some()
        {
            let coord = RevocationCoordinator::new(
                &acct.client,
                acct.keystore.as_ref().as_ref(),
                &acct.account_key,
                &acct.storage,
                &acct.content_store,
                &os_adapter,
            );
            let verify_res = tokio::select! {
                _ = shutdown.cancelled() => return,
                res = coord.verify_with_token_endpoint() => res,
            };
            match verify_res {
                Ok(RevocationVerification::Confirmed(decision)) => {
                    let reason = acct
                        .storage
                        .revocation_verification_pending()
                        .ok()
                        .flatten();
                    if coord
                        .execute_action(decision.action, reason.as_deref())
                        .is_ok()
                    {
                        finish_revocation_teardown(&daemon, &acct, decision.action, reason).await;
                    } else {
                        fail_closed_revocation_error(&daemon, &acct, "revocation teardown failed")
                            .await;
                    }
                    return;
                }
                Ok(RevocationVerification::StillValid(rotated)) => {
                    let _ = acct.storage.clear_revocation_verification_pending();
                    let _ = os_adapter.on_revocation_aborted();
                    #[cfg(target_os = "linux")]
                    {
                        acct.access_provider
                            .set_online(rotated.access_token.expose_secret());
                        let d = Arc::clone(&daemon);
                        let a = Arc::clone(&acct);
                        let rt = runtime_handle.clone();
                        let _ =
                            tokio::task::spawn_blocking(move || d.mount_account_blocking(&a, rt))
                                .await;
                    }
                    #[cfg(not(target_os = "linux"))]
                    let _ = &rotated;
                    backoff = INITIAL_BACKOFF;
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

        // Load credentials; distinguish Ok(None) (signed out/wiped) from transient Err (M10).
        let creds = match acct.keystore.load(&acct.account_key) {
            Ok(Some(c)) => c,
            Ok(None) => break,
            Err(err) => {
                mark_offline_backoff(&daemon, &acct, &err.to_string());
                if !sleep_or_wake(&shutdown, &daemon.sync_wake, backoff).await {
                    break;
                }
                backoff = (backoff * 2).min(MAX_BACKOFF);
                continue;
            }
        };

        let mut access_token = creds.access_token.expose_secret().to_string();
        #[cfg(target_os = "linux")]
        acct.access_provider.set_online(&access_token);

        let is_paused = daemon.counters.read().map(|c| c.paused).unwrap_or(false);
        if !is_paused {
            if let Ok(mut c) = daemon.counters.write() {
                c.state = "syncing".to_string();
                c.last_error = None;
            }
            daemon.publish_status_changed();
        }

        // Always connect SSE (even while paused! — M3) so auth.revoked fires immediately.
        // When paused, open SSE directly without running delta/snapshot mutations.
        let sse_result = if is_paused {
            tokio::select! {
                _ = shutdown.cancelled() => return,
                res = acct.client.open_events_stream(&access_token, None) => res,
            }
        } else {
            tokio::select! {
                _ = shutdown.cancelled() => return,
                res = sync_engine.sync_and_open_sse(&access_token) => res.map(|(_, s)| s),
            }
        };

        let mut sse_stream = match sse_result {
            Ok(stream) => {
                backoff = INITIAL_BACKOFF;
                consecutive_401_refreshes = 0;
                if let Ok(mut c) = daemon.counters.write() {
                    c.online = true;
                    c.state = if c.paused {
                        "paused".to_string()
                    } else {
                        "idle".to_string()
                    };
                    c.last_error = None;
                    if c.updates.as_ref().is_some_and(|u| {
                        u.compatibility.state
                            == outpost_drive_core::updates::CompatibilityState::ClientTooOld
                    }) {
                        c.updates = None;
                    }
                }
                daemon.publish_status_changed();
                stream
            }
            Err(DriveError::ApiError { status: 401, .. }) => {
                let refresh_res = tokio::select! {
                    _ = shutdown.cancelled() => return,
                    res = refresh_and_persist(
                        &acct.client,
                        acct.keystore.as_ref().as_ref(),
                        &acct.account_key,
                    ) => res,
                };
                match refresh_res {
                    Ok(rotated) => {
                        access_token = rotated.access_token.expose_secret().to_string();
                        #[cfg(target_os = "linux")]
                        acct.access_provider.set_online(&access_token);
                        consecutive_401_refreshes = consecutive_401_refreshes.saturating_add(1);
                        if consecutive_401_refreshes > 1 {
                            // Guard against tight CPU/network loop on repeated 401s (M11).
                            if !sleep_or_wake(&shutdown, &daemon.sync_wake, backoff).await {
                                break;
                            }
                            backoff = (backoff * 2).min(MAX_BACKOFF);
                        }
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

        // Run compatibility + daily passive update checks asynchronously in a cancelable
        // background task so SSE `auth.revoked` events are NEVER delayed (Findings #15 & #19).
        let mut updates_task = Some(spawn_daily_compat_and_updates_task(
            Arc::clone(&daemon),
            Arc::clone(&acct),
            access_token.clone(),
            shutdown.clone(),
        ));

        // Run replay_all + reconcile_available_offline concurrently in a cancelable
        // background task so live SSE `auth.revoked` events interrupt and unmount
        // IMMEDIATELY even mid-replay (M4)!
        let mut replay_task: Option<tokio::task::JoinHandle<()>> = if !is_paused {
            Some(spawn_replay_task(
                Arc::clone(&daemon),
                Arc::clone(&acct),
                access_token.clone(),
            ))
        } else {
            None
        };
        let mut replay_dirty = false;

        // Stream SSE events until disconnect, revocation, or shutdown.
        loop {
            let next_ev = tokio::select! {
                _ = shutdown.cancelled() => {
                    abort_replay_task(&mut replay_task);
                    abort_replay_task(&mut updates_task);
                    return;
                }
                _ = async {
                    if let Some(handle) = replay_task.as_mut() {
                        let _ = handle.await;
                    } else {
                        std::future::pending::<()>().await;
                    }
                } => {
                    replay_task = None;
                    let paused = daemon.counters.read().map(|c| c.paused).unwrap_or(false);
                    if replay_dirty && !paused {
                        replay_dirty = false;
                        replay_task = Some(spawn_replay_task(
                            Arc::clone(&daemon),
                            Arc::clone(&acct),
                            access_token.clone(),
                        ));
                    }
                    continue;
                }
                _ = daemon.sync_wake.notified() => {
                    let paused = daemon.counters.read().map(|c| c.paused).unwrap_or(false);
                    if !paused {
                        if replay_task.as_ref().is_none_or(|h| h.is_finished()) {
                            replay_dirty = false;
                            replay_task = Some(spawn_replay_task(
                                Arc::clone(&daemon),
                                Arc::clone(&acct),
                                access_token.clone(),
                            ));
                        } else {
                            // Remember wake-ups arriving mid-pass so newly marked
                            // Available Offline items are never dropped (Finding #16).
                            replay_dirty = true;
                        }
                    }
                    continue;
                }
                ev = sse_stream.next_event() => ev,
            };

            match next_ev {
                Ok(Some(event)) => {
                    let paused_now = daemon.counters.read().map(|c| c.paused).unwrap_or(false);
                    // While paused, still process AuthRevoked / AuthExpired immediately (M3).
                    if paused_now
                        && !matches!(
                            event,
                            outpost_drive_core::sse::SseEvent::AuthRevoked(_)
                                | outpost_drive_core::sse::SseEvent::AuthExpired(_)
                        )
                    {
                        continue;
                    }

                    let outcome_res = tokio::select! {
                        _ = shutdown.cancelled() => {
                            abort_replay_task(&mut replay_task);
                            abort_replay_task(&mut updates_task);
                            return;
                        }
                        res = sync_engine.apply_sse_event(&access_token, event) => res,
                    };

                    match outcome_res {
                        Ok(SseEventOutcome::AuthRevoked { reason }) => {
                            abort_replay_task(&mut replay_task);
                            abort_replay_task(&mut updates_task);
                            let coord = RevocationCoordinator::new(
                                &acct.client,
                                acct.keystore.as_ref().as_ref(),
                                &acct.account_key,
                                &acct.storage,
                                &acct.content_store,
                                &os_adapter,
                            );
                            let rev_res = tokio::select! {
                                _ = shutdown.cancelled() => return,
                                res = coord.handle_sse_auth_revoked(&reason) => res,
                            };
                            match rev_res {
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
                                    {
                                        acct.access_provider.set_online(&access_token);
                                        // M1: Remount cleanly after false-alarm revocation aborted!
                                        let d = Arc::clone(&daemon);
                                        let a = Arc::clone(&acct);
                                        let rt = runtime_handle.clone();
                                        let _ = tokio::task::spawn_blocking(move || {
                                            d.mount_account_blocking(&a, rt)
                                        })
                                        .await;
                                    }
                                    daemon.publish_status_changed();
                                    break;
                                }
                                Err(_) => {
                                    // Keep mount_denied = true; retry verification on next loop!
                                    break;
                                }
                            }
                        }
                        Ok(SseEventOutcome::AuthExpired { .. }) => {
                            abort_replay_task(&mut replay_task);
                            abort_replay_task(&mut updates_task);
                            let refresh_res = tokio::select! {
                                _ = shutdown.cancelled() => return,
                                res = refresh_and_persist(
                                    &acct.client,
                                    acct.keystore.as_ref().as_ref(),
                                    &acct.account_key,
                                ) => res,
                            };
                            match refresh_res {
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
                        Ok(SseEventOutcome::Applied(_) | SseEventOutcome::Resynced { .. }) => {
                            // Proactively reconcile Available Offline items whenever SSE
                            // applies remote Drive changes or completes a resync.
                            daemon.sync_wake.notify_one();
                        }
                        Ok(
                            SseEventOutcome::IgnoredDuplicate { .. }
                            | SseEventOutcome::Operational(_),
                        ) => {}
                        Err(_) => break,
                    }
                }
                Ok(None) | Err(_) => {
                    abort_replay_task(&mut replay_task);
                    abort_replay_task(&mut updates_task);
                    break;
                }
            }
        }

        abort_replay_task(&mut replay_task);
        abort_replay_task(&mut updates_task);

        if !sleep_or_wake(&shutdown, &daemon.sync_wake, backoff).await {
            break;
        }
        backoff = (backoff * 2).min(MAX_BACKOFF);
    }
}

fn spawn_daily_compat_and_updates_task(
    daemon: Arc<DaemonState>,
    acct: Arc<ActiveAccountRuntime>,
    access_token: String,
    shutdown: CancellationToken,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(86_400));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = shutdown.cancelled() => break,
                _ = interval.tick() => {
                    tokio::select! {
                        _ = shutdown.cancelled() => break,
                        _ = refresh_compat_and_updates(&daemon, &acct, &access_token) => {}
                    }
                }
            }
        }
    })
}

async fn refresh_compat_and_updates(
    daemon: &Arc<DaemonState>,
    acct: &ActiveAccountRuntime,
    access_token: &str,
) {
    let meta = match acct.client.get_meta().await {
        Ok(m) => m,
        Err(DriveError::ProtocolTooOld {
            min_revision,
            message,
        }) => {
            let compat = CompatibilityStatus::from_protocol_too_old(
                DRIVE_PROTOCOL_REVISION,
                min_revision,
                Some(&message),
            );
            let update_status = UpdateStatus {
                state: UpdateStatusKind::NotCheckedYet,
                current_version: env!("CARGO_PKG_VERSION").to_string(),
                latest_version: None,
                release_tag: None,
                release_url: None,
                published_at: None,
                last_checked_at_unix: None,
                next_check_after_unix: None,
                check_enabled_locally: acct.updates_config.check_enabled,
                allowed_by_instance: None,
                notice_headline: None,
                notice_detail: None,
                last_error: None,
            };
            publish_updates_if_changed(
                daemon,
                UpdateAndCompatibilityStatus::from_parts(compat, update_status),
            );
            return;
        }
        Err(_) => return,
    };

    let compat = CompatibilityStatus::from_meta(&meta, DRIVE_PROTOCOL_REVISION);
    let caps = acct.client.get_capabilities(access_token).await.ok();

    let mut checker_cfg = UpdateCheckerConfig::default();
    if let Ok(custom_url) = std::env::var("OUTPOST_DRIVE_UPDATES_URL") {
        let trimmed = custom_url.trim();
        if !trimmed.is_empty() {
            checker_cfg.releases_url = trimmed.to_string();
        }
    }
    checker_cfg.ca_cert_path = acct.ca_cert_path.clone();

    let state_store = Arc::new(FileUpdateStateStore::new(
        acct.storage_roots.update_check_state_path(),
    ));
    let ctx = UpdateCheckContext {
        signed_in: true,
        capabilities: caps.as_ref(),
        local_config: &acct.updates_config,
    };

    let update_status =
        match UpdateChecker::new(checker_cfg, Arc::new(SystemUpdateClock), state_store) {
            Ok(checker) => checker.check_if_due(&ctx).await,
            Err(_) => UpdateStatus {
                state: UpdateStatusKind::NotCheckedYet,
                current_version: env!("CARGO_PKG_VERSION").to_string(),
                latest_version: None,
                release_tag: None,
                release_url: None,
                published_at: None,
                last_checked_at_unix: None,
                next_check_after_unix: None,
                check_enabled_locally: acct.updates_config.check_enabled,
                allowed_by_instance: caps.as_ref().map(|c| c.allows_external_lookups()),
                notice_headline: None,
                notice_detail: None,
                last_error: None,
            },
        };

    let combined = UpdateAndCompatibilityStatus::from_parts(compat, update_status);
    publish_updates_if_changed(daemon, combined);
}

fn publish_updates_if_changed(daemon: &DaemonState, combined: UpdateAndCompatibilityStatus) {
    let changed = match daemon.counters.write() {
        Ok(mut c) => {
            let diff = c.updates.as_ref() != Some(&combined);
            if diff {
                c.updates = Some(combined.clone());
            }
            diff
        }
        Err(_) => false,
    };
    if changed {
        daemon.publish_event(IpcEvent::UpdateChanged {
            status: Box::new(combined),
        });
        daemon.publish_status_changed();
    }
}

fn spawn_replay_task(
    daemon: Arc<DaemonState>,
    acct: Arc<ActiveAccountRuntime>,
    access_token: String,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let _op_guard = acct.sync_op_lock.lock().await;
        let _transfer_guard = ActiveTransferGuard::enter(&daemon);

        // Spec M1: pull remote delta changes when resuming from pause or on SyncNow wake.
        let mut delta_err: Option<String> = None;
        if daemon.delta_pull_requested.swap(false, Ordering::SeqCst) {
            let os_adapter: Arc<dyn OsSyncAdapter> = Arc::new(DaemonOsSyncAdapter {
                daemon: Arc::clone(&daemon),
            });
            let sync_engine = SyncEngine::with_config(
                acct.client.clone(),
                Arc::clone(&acct.storage),
                Arc::clone(&acct.content_store),
                os_adapter,
                SyncConfig::default(),
            );
            if let Err(err) = sync_engine.sync_delta_or_recover(&access_token).await {
                delta_err = Some(err.to_string());
            }
        }

        let replay_res = acct.offline_engine.replay_all(&access_token).await;
        let cache = acct.content_cache();
        let offline_res = cache.reconcile_available_offline(&access_token).await;

        match (&replay_res, &offline_res) {
            (Err(err), _) | (_, Err(err)) => {
                if let Ok(mut c) = daemon.counters.write() {
                    c.last_error = Some(err.to_string());
                }
            }
            (Ok(r), Ok(o)) => {
                record_replay_last_error(&daemon, Some(r), Some(o));
                if let Some(d_err) = delta_err {
                    if let Ok(mut c) = daemon.counters.write() {
                        if c.last_error.is_none() {
                            c.last_error = Some(d_err);
                        }
                    }
                }
            }
        }

        let replay_changed = replay_res.as_ref().is_ok_and(|r| {
            !r.completed.is_empty()
                || !r.self_healed.is_empty()
                || !r.conflicts_held.is_empty()
                || !r.trash_impact_held.is_empty()
        });
        let conflicts_added = replay_res
            .as_ref()
            .is_ok_and(|r| !r.conflicts_held.is_empty() || !r.trash_impact_held.is_empty());
        let offline_changed = offline_res
            .as_ref()
            .is_ok_and(|r| !r.downloaded_ids.is_empty() || !r.pruned_ids.is_empty());

        if replay_changed || offline_changed {
            let state_token = daemon.bump_state_token();
            daemon.publish_event(IpcEvent::ItemStatusChanged {
                state_token,
                paths: Vec::new(),
            });
            if conflicts_added {
                let (_, conflicts_count, _) = daemon.storage_summary();
                daemon.publish_event(IpcEvent::ConflictsChanged {
                    conflicts_count,
                    state_token,
                });
            }
        }
    })
}

fn abort_replay_task(task: &mut Option<tokio::task::JoinHandle<()>>) {
    if let Some(handle) = task.take() {
        handle.abort();
    }
}

async fn execute_confirmed_refresh_revocation(
    daemon: &Arc<DaemonState>,
    acct: &Arc<ActiveAccountRuntime>,
    os_adapter: &Arc<dyn OsSyncAdapter>,
    revocation_action: Option<RevocationAction>,
    reason: Option<&str>,
) {
    // Deny mounts immediately BEFORE running teardown (H5 & M5).
    daemon.deny_mount_and_unmount_now(false);

    let coord = RevocationCoordinator::new(
        &acct.client,
        acct.keystore.as_ref().as_ref(),
        &acct.account_key,
        &acct.storage,
        &acct.content_store,
        os_adapter,
    );
    match coord.handle_refresh_invalid_grant(revocation_action, reason) {
        Ok(RevocationOutcome::Executed {
            decision,
            trigger_reason,
        }) => {
            finish_revocation_teardown(daemon, acct, decision.action, trigger_reason).await;
        }
        Ok(RevocationOutcome::TokenStillValid(_)) => {
            daemon.clear_mount_denied_after_abort();
        }
        Err(err) => {
            // M5: Never swallow revocation teardown failure with an active account left behind!
            fail_closed_revocation_error(daemon, acct, &err.to_string()).await;
        }
    }
}

async fn fail_closed_revocation_error(
    daemon: &Arc<DaemonState>,
    acct: &Arc<ActiveAccountRuntime>,
    err_msg: &str,
) {
    #[cfg(target_os = "linux")]
    {
        acct.access_provider.set_offline();
        let daemon_for_unmount = Arc::clone(daemon);
        let _ = tokio::task::spawn_blocking(move || {
            let _ = daemon_for_unmount.finalize_unmount_blocking(true);
        })
        .await;
    }
    #[cfg(not(target_os = "linux"))]
    let _ = acct;

    if let Ok(mut guard) = daemon.account.write() {
        *guard = None;
    }
    if let Ok(mut c) = daemon.counters.write() {
        c.state = "error".to_string();
        c.online = false;
        c.signed_in = false;
        c.last_error = Some(format!("revocation teardown failed: {err_msg}"));
    }
    daemon.publish_status_changed();
}

async fn finish_revocation_teardown(
    daemon: &Arc<DaemonState>,
    acct: &Arc<ActiveAccountRuntime>,
    action: RevocationAction,
    reason: Option<String>,
) {
    // Clear account BEFORE unmounting/publishing so no concurrent IPC request can
    // grab `daemon.account` while teardown finishes (H5).
    if let Ok(mut guard) = daemon.account.write() {
        *guard = None;
    }

    #[cfg(target_os = "linux")]
    {
        acct.access_provider.set_offline();
        let daemon_for_unmount = Arc::clone(daemon);
        let _ = tokio::task::spawn_blocking(move || {
            let _ = daemon_for_unmount.finalize_unmount_blocking(true);
        })
        .await;
    }
    #[cfg(not(target_os = "linux"))]
    let _ = acct;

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
        if !c.paused && c.state != "verifying_revocation" {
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

pub(crate) fn resolve_active_account_key(
    cfg: &DriveAppConfig,
    roots: &StorageRoots,
) -> Result<Option<AccountKey>> {
    if let Some(key) = cfg.account_key()? {
        return Ok(Some(key));
    }
    let stored = roots.list_stored_accounts()?;
    Ok(stored.into_iter().next().map(|a| a.account_key))
}

pub(crate) fn open_configured_keystore(
    cfg: &DriveAppConfig,
    roots: &StorageRoots,
    passphrase_env: Option<&str>,
) -> Result<Box<dyn CredentialStore>> {
    open_configured_keystore_with_passphrase(cfg, roots, passphrase_env, None)
}

pub(crate) fn open_configured_keystore_with_passphrase(
    cfg: &DriveAppConfig,
    roots: &StorageRoots,
    passphrase_env: Option<&str>,
    passphrase_override: Option<zeroize::Zeroizing<String>>,
) -> Result<Box<dyn CredentialStore>> {
    if !cfg.allow_file_keystore {
        return Ok(open_keystore(KeystorePolicy::OsKeyringOnly)?);
    }

    let keystore_path = cfg
        .keystore_path
        .clone()
        .unwrap_or_else(|| roots.data_root.join(DEFAULT_KEYSTORE_FILENAME));

    let key_source = if let Some(secret) = passphrase_override {
        FileKeySource::Passphrase(passphrase_secret(secret.as_str().to_string()))
    } else if let Some(var_name) = passphrase_env {
        let raw = zeroize::Zeroizing::new(std::env::var(var_name).map_err(|_| {
            CliError::Config(format!(
                "--passphrase-env {var_name} is not set in environment"
            ))
        })?);
        FileKeySource::Passphrase(passphrase_secret(raw.as_str().to_string()))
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

fn spawn_shutdown_signal_listener(shutdown: CancellationToken) -> tokio::task::JoinHandle<()> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        // Register signal handlers synchronously BEFORE returning so SIGTERM during
        // startup is immediately caught rather than terminating the process mid-mount (M9).
        let sigterm = signal(SignalKind::terminate()).ok();
        let sigint = signal(SignalKind::interrupt()).ok();
        tokio::spawn(async move {
            match (sigterm, sigint) {
                (Some(mut term), Some(mut int)) => {
                    tokio::select! {
                        _ = term.recv() => {}
                        _ = int.recv() => {}
                    }
                }
                (Some(mut term), None) => {
                    let _ = term.recv().await;
                }
                (None, Some(mut int)) => {
                    let _ = int.recv().await;
                }
                (None, None) => {
                    let _ = tokio::signal::ctrl_c().await;
                }
            }
            shutdown.cancel();
        })
    }

    #[cfg(not(unix))]
    {
        tokio::spawn(async move {
            let _ = tokio::signal::ctrl_c().await;
            shutdown.cancel();
        })
    }
}

fn spawn_tray_command_dispatcher(
    daemon: Arc<DaemonState>,
    mut command_rx: tokio::sync::mpsc::UnboundedReceiver<TrayCommand>,
    shutdown: CancellationToken,
) -> tokio::task::JoinHandle<()> {
    let opener = Arc::new(XdgFolderOpener::default());
    tokio::spawn(async move {
        loop {
            let cmd = tokio::select! {
                _ = shutdown.cancelled() => break,
                next = command_rx.recv() => match next {
                    Some(c) => c,
                    None => break,
                },
            };
            match cmd {
                TrayCommand::OpenUi { tab } => {
                    // Spawn short-lived `outpost-drive open-ui` helper as a child process
                    // and reap it on a detached OS thread so blocking `flock`/`omarchy-shell`
                    // calls never tie up Tokio workers, never stall shutdown, and never leave
                    // zombie UI processes in the resident daemon.
                    let exe =
                        std::env::current_exe().unwrap_or_else(|_| PathBuf::from("outpost-drive"));
                    let socket = daemon.socket_path.clone();
                    let omarchy_bin = daemon.omarchy_shell_bin.clone();
                    let _ = std::thread::Builder::new()
                        .name("outpost-open-ui-reap".to_string())
                        .spawn(move || {
                            match std::process::Command::new(&exe)
                                .arg("--socket")
                                .arg(&socket)
                                .arg("open-ui")
                                .arg("--tab")
                                .arg(tab.as_str())
                                .arg("--omarchy-shell-bin")
                                .arg(&omarchy_bin)
                                .stdin(std::process::Stdio::null())
                                .stdout(std::process::Stdio::null())
                                .stderr(std::process::Stdio::null())
                                .spawn()
                            {
                                Ok(mut child) => {
                                    let _ = child.wait();
                                }
                                Err(err) => {
                                    eprintln!(
                                        "outpost-drive: tray open-ui ({}) failed: {err}",
                                        tab.as_str()
                                    );
                                }
                            }
                        });
                }
                TrayCommand::TogglePause { pause } => {
                    let daemon_ref = Arc::clone(&daemon);
                    let _ = tokio::task::spawn_blocking(move || {
                        let _ = daemon_ref.set_sync_paused(pause);
                    })
                    .await;
                }
                TrayCommand::OpenMountFolder { mountpoint } => {
                    let opener_ref = Arc::clone(&opener);
                    tokio::task::spawn_blocking(move || {
                        if let Err(err) = opener_ref.open_folder(&mountpoint) {
                            eprintln!(
                                "outpost-drive: failed to open mount folder {}: {err}",
                                mountpoint.display()
                            );
                        }
                    });
                }
                TrayCommand::Quit => {
                    shutdown.cancel();
                    break;
                }
            }
        }
    })
}

/// Resolves one conflict or all conflicts over IPC, dispatching Share-Link Trash-impact
/// holds (`trash_share_link_impact`) to `resolve_trash_impact` and content/name conflicts
/// to `resolve_conflict`, rejecting mismatched strategies cleanly, and inspecting actual
/// outcomes (`Resolved*` vs `Reconflicted` / `HeldTrashImpact`) so `resolved_count` is
/// always accurate (Spec C1 + Spec M5).
async fn resolve_conflicts_for_ipc(
    storage: &AccountStorage,
    offline_engine: &OfflineWriteEngine,
    access_token: &str,
    conflict_id: Option<&str>,
    all: bool,
    resolution: ConflictResolutionChoice,
) -> std::result::Result<(usize, Vec<String>), IpcError> {
    if !all {
        let id = conflict_id.ok_or_else(|| {
            IpcError::InvalidRequest(
                "resolve_conflict requires conflict_id or all=true".to_string(),
            )
        })?;
        let conflict = storage
            .get_conflict(id)
            .map_err(map_drive_error_to_ipc)?
            .ok_or_else(|| IpcError::Remote {
                code: "not_found".to_string(),
                message: format!("Drive conflict not found: {id}"),
            })?;

        let is_trash_hold = conflict.reason == CONFLICT_REASON_TRASH_SHARE_LINK_IMPACT;
        if is_trash_hold && !resolution.is_trash_impact_strategy() {
            return Err(IpcError::InvalidRequest(format!(
                "conflict {id} is a Trash Share-Link impact hold (trash_impact_hold); use confirm_trash_revoke_shares (--confirm-trash) or cancel_trash_keep_file (--keep-file)"
            )));
        }
        if !is_trash_hold && resolution.is_trash_impact_strategy() {
            return Err(IpcError::InvalidRequest(format!(
                "conflict {id} is not a Trash Share-Link impact hold (reason={}); use keep_mine, keep_server, or keep_both",
                conflict.reason
            )));
        }

        return match resolve_one_conflict_record(
            offline_engine,
            access_token,
            &conflict,
            resolution,
        )
        .await
        {
            Ok(Ok(())) => Ok((1, Vec::new())),
            Ok(Err(reason)) => Ok((0, vec![reason])),
            Err(err) => Err(map_drive_error_to_ipc(err)),
        };
    }

    let conflicts = storage.list_conflicts().map_err(map_drive_error_to_ipc)?;
    let mut resolved_count = 0usize;
    let mut failed = Vec::new();
    for conflict in &conflicts {
        let is_trash_hold = conflict.reason == CONFLICT_REASON_TRASH_SHARE_LINK_IMPACT;
        if is_trash_hold && !resolution.is_trash_impact_strategy() {
            failed.push(format!(
                "{}: Trash Share-Link impact hold requires confirm_trash_revoke_shares (--confirm-trash) or cancel_trash_keep_file (--keep-file)",
                conflict.id
            ));
            continue;
        }
        if !is_trash_hold && resolution.is_trash_impact_strategy() {
            failed.push(format!(
                "{}: strategy {} only applies to Trash Share-Link impact holds (reason={})",
                conflict.id,
                resolution.as_str(),
                conflict.reason
            ));
            continue;
        }

        match resolve_one_conflict_record(offline_engine, access_token, conflict, resolution).await
        {
            Ok(Ok(())) => resolved_count += 1,
            Ok(Err(reason)) => failed.push(reason),
            Err(err) => {
                if err.is_protocol_too_old() || matches!(err, DriveError::AccountLocked { .. }) {
                    return Err(map_drive_error_to_ipc(err));
                }
                failed.push(format!("{}: {err}", conflict.id));
            }
        }
    }
    Ok((resolved_count, failed))
}

async fn resolve_one_conflict_record(
    offline_engine: &OfflineWriteEngine,
    access_token: &str,
    conflict: &ConflictRecord,
    resolution: ConflictResolutionChoice,
) -> outpost_drive_core::Result<std::result::Result<(), String>> {
    match resolution {
        ConflictResolutionChoice::ConfirmTrashRevokeShares => {
            let outcome = offline_engine
                .resolve_trash_impact(
                    access_token,
                    &conflict.id,
                    TrashImpactResolution::TrashAndRevokeShareLinks,
                )
                .await?;
            Ok(classify_trash_impact_outcome(&conflict.id, outcome))
        }
        ConflictResolutionChoice::CancelTrashKeepFile => {
            let outcome = offline_engine
                .resolve_trash_impact(access_token, &conflict.id, TrashImpactResolution::KeepFile)
                .await?;
            Ok(classify_trash_impact_outcome(&conflict.id, outcome))
        }
        ConflictResolutionChoice::KeepMine
        | ConflictResolutionChoice::KeepServer
        | ConflictResolutionChoice::KeepBoth => {
            let strategy = match resolution {
                ConflictResolutionChoice::KeepMine => ConflictResolution::KeepMine,
                ConflictResolutionChoice::KeepServer => ConflictResolution::KeepServer,
                ConflictResolutionChoice::KeepBoth => ConflictResolution::KeepBoth,
                ConflictResolutionChoice::ConfirmTrashRevokeShares
                | ConflictResolutionChoice::CancelTrashKeepFile => unreachable!(),
            };
            let outcome = offline_engine
                .resolve_conflict(access_token, &conflict.id, strategy)
                .await?;
            Ok(classify_conflict_resolution_outcome(&conflict.id, outcome))
        }
    }
}

fn classify_conflict_resolution_outcome(
    conflict_id: &str,
    outcome: ConflictResolutionOutcome,
) -> std::result::Result<(), String> {
    match outcome {
        ConflictResolutionOutcome::ResolvedKeepMine { .. }
        | ConflictResolutionOutcome::ResolvedKeepServer { .. }
        | ConflictResolutionOutcome::ResolvedKeepBoth { .. } => Ok(()),
        ConflictResolutionOutcome::Reconflicted(refreshed) => Err(format!(
            "{conflict_id}: reconflicted — file changed again on the server during resolution; refreshed conflict {} ({})",
            refreshed.id, refreshed.local_path
        )),
        ConflictResolutionOutcome::HeldTrashImpact(hold) => Err(format!(
            "{conflict_id}: held_trash_impact — {} active Share Link(s) would be revoked (conflict {}); resolve with confirm_trash_revoke_shares (--confirm-trash) or cancel_trash_keep_file (--keep-file)",
            hold.active_share_count, hold.id
        )),
    }
}

fn classify_trash_impact_outcome(
    conflict_id: &str,
    outcome: ReplayStepOutcome,
) -> std::result::Result<(), String> {
    match outcome {
        ReplayStepOutcome::Completed { .. } | ReplayStepOutcome::SelfHealed { .. } => Ok(()),
        ReplayStepOutcome::HeldTrashImpact { conflict, .. } => Err(format!(
            "{conflict_id}: held_trash_impact — {} active Share Link(s) still require confirmation (conflict {})",
            conflict.active_share_count, conflict.id
        )),
        ReplayStepOutcome::HeldConflict { conflict, .. } => Err(format!(
            "{conflict_id}: reconflicted — Trash operation hit a conflict {} ({})",
            conflict.id, conflict.reason
        )),
        ReplayStepOutcome::PartialUpload { .. } | ReplayStepOutcome::NoRunnableOps => Err(format!(
            "{conflict_id}: Trash impact resolution did not complete"
        )),
    }
}

fn unsaved_work_fingerprint(storage: &AccountStorage) -> Result<Vec<String>> {
    let mut fp = Vec::new();
    for op in storage.list_pending_changes()? {
        fp.push(format!(
            "p:{}:{}:{}:{}",
            op.id,
            op.seq,
            op.state,
            op.local_sha256.as_deref().unwrap_or("")
        ));
    }
    for c in storage.list_conflicts()? {
        fp.push(format!("c:{}:{}:{}", c.id, c.created_at, c.reason));
    }
    fp.extend(git_folder_fingerprints(storage.paths())?);
    fp.sort();
    Ok(fp)
}

/// Validates an Instance URL override (exposed for tests and CLI validation).
pub fn parse_instance_url_override(raw: &str) -> Result<InstanceUrl> {
    Ok(InstanceUrl::parse(raw)?)
}

fn first_failed_pending_error(
    pending: &[outpost_drive_core::storage::PendingChangeRecord],
) -> Option<String> {
    pending.iter().find_map(|p| {
        if p.state == "failed" {
            let detail = p
                .last_error
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Sync operation failed");
            Some(detail.to_string())
        } else {
            None
        }
    })
}

fn effective_sync_state(
    base_state: &str,
    online: bool,
    paused: bool,
    locked: bool,
    signed_in: bool,
    base_error: Option<String>,
    failed_pending_error: Option<String>,
) -> (String, Option<String>) {
    if signed_in && !locked && !paused && online && failed_pending_error.is_some() {
        let state = if base_state == "error" {
            base_state.to_string()
        } else {
            "error".to_string()
        };
        let err = base_error.or(failed_pending_error);
        return (state, err);
    }
    (base_state.to_string(), base_error)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use outpost_drive_core::keystore::StoredCredentials;
    use outpost_drive_core::offline::{OP_EDIT, OP_TRASH, STATE_QUEUED, STATE_TRASH_IMPACT_HOLD};
    use outpost_drive_core::storage::{
        AvailableOfflineMark, OfflineFileRecord, PendingChangeRecord,
    };

    use super::*;

    struct TestNoopKeystore;

    impl CredentialStore for TestNoopKeystore {
        fn save(
            &self,
            _key: &AccountKey,
            _creds: &StoredCredentials,
        ) -> outpost_drive_core::Result<()> {
            Ok(())
        }
        fn load(&self, _key: &AccountKey) -> outpost_drive_core::Result<Option<StoredCredentials>> {
            Ok(None)
        }
        fn delete(&self, _key: &AccountKey) -> outpost_drive_core::Result<()> {
            Ok(())
        }
    }

    fn test_daemon_and_runtime(
        base_url: &str,
    ) -> (
        tempfile::TempDir,
        Arc<DaemonState>,
        Arc<ActiveAccountRuntime>,
    ) {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let instance_url = InstanceUrl::parse(base_url).unwrap();
        let key = AccountKey::new(instance_url.clone(), "usr_test").unwrap();
        let storage = Arc::new(AccountStorage::open(&roots, &key).unwrap());
        let client = DriveHttpClient::new(DriveClientConfig::new(instance_url.clone())).unwrap();
        let content_store: Arc<dyn ContentStore> =
            Arc::new(LocalContentStore::new(storage.paths().clone()));
        let content_cache = Arc::new(
            ContentCache::new(client.clone(), Arc::clone(&storage), CacheConfig::default())
                .unwrap(),
        );
        let offline_engine = Arc::new(OfflineWriteEngine::new(
            client.clone(),
            Arc::clone(&storage),
            Arc::clone(&content_store),
            ReplayConfig::default(),
        ));
        let shares_client = ShareLinksClient::new(client.clone());
        let keystore: Arc<Box<dyn CredentialStore>> = Arc::new(Box::new(TestNoopKeystore));

        let shutdown = CancellationToken::new();
        let mountpoint = tmp.path().join("Outpost Drive");
        let (tray_state_tx, _rx) = watch::channel(TraySnapshot::default());
        let leases = PluginLeaseRegistry::default();
        let probe: Arc<dyn OmarchyProbe> = Arc::new(CommandOmarchyProbe::new("/nonexistent"));
        let tray_mode = TrayModeController::new(TrayModeName::Auto, None, probe, leases.clone());

        let runtime = Arc::new(ActiveAccountRuntime {
            account_key: key.clone(),
            client,
            keystore,
            storage,
            storage_roots: roots.clone(),
            content_store,
            content_cache,
            configured_cap: RwLock::new(AutoCacheCap::default()),
            offline_engine,
            shares_client,
            updates_config: UpdatesConfig::default(),
            ca_cert_path: None,
            logout_cancel: shutdown.child_token(),
            sync_op_lock: Arc::new(tokio::sync::Mutex::new(())),
            #[cfg(target_os = "linux")]
            access_provider: Arc::new(StaticAccessProvider::online("tok")),
        });

        let daemon = Arc::new(DaemonState {
            config_path: tmp.path().join("config.toml"),
            storage_roots: roots,
            passphrase_env: None,
            shutdown,
            sync_task: Mutex::new(None),
            mountpoint,
            socket_path: tmp.path().join("ipc.sock"),
            omarchy_shell_bin: PathBuf::from("/nonexistent"),
            listen_prepare_for_sleep: false,
            mounted: AtomicBool::new(false),
            state_token: AtomicU64::new(1),
            counters: RwLock::new(DaemonSyncCounters {
                state: "idle".to_string(),
                online: true,
                signed_in: true,
                instance_url: Some(instance_url.to_string()),
                user_id: Some("usr_test".to_string()),
                ..DaemonSyncCounters::default()
            }),
            account: RwLock::new(Some(Arc::clone(&runtime))),
            mount_lifecycle: Mutex::new(MountLifecycle::default()),
            leases,
            tray_mode,
            registered_roots: Mutex::new(BTreeMap::new()),
            pending_open_ui_tab: Mutex::new(None),
            publisher: RwLock::new(None),
            tray_snapshot_lock: Mutex::new(()),
            tray_state_tx,
            sync_wake: Arc::new(Notify::new()),
            delta_pull_requested: AtomicBool::new(false),
        });

        (tmp, daemon, runtime)
    }

    fn remote_item(
        id: &str,
        parent_id: &str,
        name: &str,
        kind: &str,
        path: &str,
    ) -> RemoteDriveItem {
        RemoteDriveItem {
            id: id.to_string(),
            parent_id: parent_id.to_string(),
            name: name.to_string(),
            kind: kind.to_string(),
            size_bytes: if kind == "folder" { 0 } else { 64 },
            modified_at: Some("2026-12-23T00:00:00Z".to_string()),
            path: path.to_string(),
            mime_type: None,
            write_etag: Some(format!("etag_{id}")),
            content_sha256: None,
            last_modified_device_name: None,
            last_modified_source: None,
            starred: false,
            hidden: false,
        }
    }

    #[test]
    fn evaluate_one_path_surfaces_uploading_error_and_subfolder_rollup_precedence() {
        let (_tmp, daemon, runtime) = test_daemon_and_runtime("http://127.0.0.1:9");
        runtime
            .storage
            .replace_remote_tree(
                &[
                    remote_item("fld_root_a", "", "Projects", "folder", "Projects"),
                    remote_item(
                        "fld_sub_err",
                        "fld_root_a",
                        "ErrSub",
                        "folder",
                        "Projects/ErrSub",
                    ),
                    remote_item(
                        "fld_sub_up",
                        "fld_root_a",
                        "UpSub",
                        "folder",
                        "Projects/UpSub",
                    ),
                    remote_item(
                        "fld_sub_cnf",
                        "fld_root_a",
                        "CnfSub",
                        "folder",
                        "Projects/CnfSub",
                    ),
                    remote_item("fld_offline", "", "Offline", "folder", "Offline"),
                    remote_item(
                        "f_err",
                        "fld_sub_err",
                        "broken.md",
                        "file",
                        "Projects/ErrSub/broken.md",
                    ),
                    remote_item(
                        "f_up",
                        "fld_sub_up",
                        "sending.md",
                        "file",
                        "Projects/UpSub/sending.md",
                    ),
                    remote_item(
                        "f_cnf",
                        "fld_sub_cnf",
                        "diverged.md",
                        "file",
                        "Projects/CnfSub/diverged.md",
                    ),
                    remote_item("f_off", "fld_offline", "ok.md", "file", "Offline/ok.md"),
                ],
                1,
            )
            .unwrap();

        // Mark `Offline` Available Offline and materialize `Offline/ok.md`.
        runtime
            .storage
            .set_available_offline_mark(&AvailableOfflineMark {
                item_id: "fld_offline".to_string(),
                marked_at: 1,
                recursive: true,
                synced_write_etag: None,
                synced_content_sha256: None,
            })
            .unwrap();
        LocalContentStore::new(runtime.storage.paths().clone())
            .write_offline_bytes("f_off", &[b'a'; 64])
            .unwrap();
        runtime
            .storage
            .upsert_offline_file(&OfflineFileRecord {
                item_id: "f_off".to_string(),
                size_bytes: 64,
                write_etag: Some("etag_f_off".to_string()),
                content_sha256: None,
                modified_at: Some("2026-12-23T00:00:00Z".to_string()),
                synced_at: 1,
            })
            .unwrap();

        // Add STATE_FAILED op on `Projects/ErrSub/broken.md`.
        runtime
            .storage
            .upsert_pending_change(&PendingChangeRecord {
                id: "pch_err".to_string(),
                item_id: Some("f_err".to_string()),
                op: OP_EDIT.to_string(),
                local_path: Some("Projects/ErrSub/broken.md".to_string()),
                state: STATE_FAILED.to_string(),
                last_error: Some("422 invalid".to_string()),
                created_at: 1,
                ..Default::default()
            })
            .unwrap();

        // Add STATE_IN_PROGRESS op on `Projects/UpSub/sending.md`.
        runtime
            .storage
            .upsert_pending_change(&PendingChangeRecord {
                id: "pch_up".to_string(),
                item_id: Some("f_up".to_string()),
                op: OP_EDIT.to_string(),
                local_path: Some("Projects/UpSub/sending.md".to_string()),
                state: STATE_IN_PROGRESS.to_string(),
                created_at: 1,
                ..Default::default()
            })
            .unwrap();

        // Add Conflict on `Projects/CnfSub/diverged.md`.
        runtime
            .storage
            .upsert_conflict(&ConflictRecord {
                id: "cnf_1".to_string(),
                item_id: "f_cnf".to_string(),
                local_path: "Projects/CnfSub/diverged.md".to_string(),
                reason: "version_conflict".to_string(),
                created_at: 1,
                ..ConflictRecord::default()
            })
            .unwrap();

        let entries = daemon.evaluate_paths_batch(&[
            "Projects/ErrSub/broken.md".to_string(),
            "Projects/ErrSub".to_string(),
            "Projects/UpSub/sending.md".to_string(),
            "Projects/UpSub".to_string(),
            "Projects/CnfSub".to_string(),
            "Projects".to_string(),
            "Offline".to_string(),
            "".to_string(),
        ]);

        assert_eq!(entries[0].sync_state, PathSyncState::Error);
        assert!(entries[0].has_pending_changes);
        assert_eq!(entries[1].sync_state, PathSyncState::Error);
        assert_eq!(entries[2].sync_state, PathSyncState::Uploading);
        assert!(entries[2].has_pending_changes);
        assert_eq!(entries[3].sync_state, PathSyncState::Uploading);
        assert_eq!(entries[4].sync_state, PathSyncState::Conflict);
        // Parent `Projects` has Conflict + Error + Uploading descendants -> Conflict wins!
        assert_eq!(entries[5].sync_state, PathSyncState::Conflict);
        assert_eq!(entries[6].sync_state, PathSyncState::AvailableOffline);
        // Root has Conflict + Error + Uploading -> Conflict wins!
        assert_eq!(entries[7].sync_state, PathSyncState::Conflict);

        // Remove the conflict -> `Projects` rolls up Error > Uploading!
        runtime.storage.delete_conflict("cnf_1").unwrap();
        let after_no_cnf = daemon.evaluate_paths_batch(&["Projects".to_string(), "".to_string()]);
        assert_eq!(after_no_cnf[0].sync_state, PathSyncState::Error);
        assert_eq!(after_no_cnf[1].sync_state, PathSyncState::Error);

        // Remove the failed op -> `Projects` rolls up Uploading!
        runtime.storage.delete_pending_change("pch_err").unwrap();
        let after_no_err = daemon.evaluate_paths_batch(&["Projects".to_string(), "".to_string()]);
        assert_eq!(after_no_err[0].sync_state, PathSyncState::Uploading);
        assert_eq!(after_no_err[1].sync_state, PathSyncState::Uploading);
    }

    #[tokio::test]
    async fn resolve_conflicts_for_ipc_handles_trash_impact_and_mismatched_strategies() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        // Minimal mock HTTP server returning 200 OK for POST /api/v1/drive/trash.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let _ = stream.read(&mut buf).await;
            let body = br#"{"trashed_ids":["itm_shared_2"]}"#;
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(head.as_bytes()).await;
            let _ = stream.write_all(body).await;
            let _ = stream.shutdown().await;
        });

        let (_tmp, _daemon, runtime) = test_daemon_and_runtime(&format!("http://{addr}"));
        runtime
            .storage
            .replace_remote_tree(
                &[
                    remote_item("itm_shared_1", "", "keep.pdf", "file", "keep.pdf"),
                    remote_item("itm_shared_2", "", "trash.pdf", "file", "trash.pdf"),
                ],
                1,
            )
            .unwrap();

        // Seed two trash_impact_hold conflicts.
        for (cid, pid, iid, path) in [
            ("cnf_keep", "pch_keep", "itm_shared_1", "keep.pdf"),
            ("cnf_trash", "pch_trash", "itm_shared_2", "trash.pdf"),
        ] {
            runtime
                .storage
                .upsert_pending_change(&PendingChangeRecord {
                    id: pid.to_string(),
                    item_id: Some(iid.to_string()),
                    op: OP_TRASH.to_string(),
                    local_path: Some(path.to_string()),
                    state: STATE_TRASH_IMPACT_HOLD.to_string(),
                    conflict_id: Some(cid.to_string()),
                    created_at: 1,
                    ..Default::default()
                })
                .unwrap();
            runtime
                .storage
                .upsert_conflict(&ConflictRecord {
                    id: cid.to_string(),
                    item_id: iid.to_string(),
                    local_path: path.to_string(),
                    pending_change_id: Some(pid.to_string()),
                    active_share_count: 2,
                    affected_item_count: 1,
                    reason: CONFLICT_REASON_TRASH_SHARE_LINK_IMPACT.to_string(),
                    created_at: 1,
                    ..ConflictRecord::default()
                })
                .unwrap();
        }

        // Mismatched strategy (`KeepMine` on a `trash_impact_hold`) MUST be rejected cleanly.
        let mismatch = resolve_conflicts_for_ipc(
            &runtime.storage,
            &runtime.offline_engine,
            "tok",
            Some("cnf_keep"),
            false,
            ConflictResolutionChoice::KeepMine,
        )
        .await
        .expect_err("KeepMine must be rejected for trash_impact_hold");
        assert!(matches!(mismatch, IpcError::InvalidRequest(_)));

        // CancelTrashKeepFile keeps the file and removes both conflict + queued trash op.
        let (resolved_keep, failed_keep) = resolve_conflicts_for_ipc(
            &runtime.storage,
            &runtime.offline_engine,
            "tok",
            Some("cnf_keep"),
            false,
            ConflictResolutionChoice::CancelTrashKeepFile,
        )
        .await
        .unwrap();
        assert_eq!(resolved_keep, 1);
        assert!(failed_keep.is_empty());
        assert!(runtime.storage.get_conflict("cnf_keep").unwrap().is_none());
        assert!(runtime
            .storage
            .get_pending_change("pch_keep")
            .unwrap()
            .is_none());

        // ConfirmTrashRevokeShares executes POST /api/v1/drive/trash and resolves cleanly.
        let (resolved_trash, failed_trash) = resolve_conflicts_for_ipc(
            &runtime.storage,
            &runtime.offline_engine,
            "tok",
            Some("cnf_trash"),
            false,
            ConflictResolutionChoice::ConfirmTrashRevokeShares,
        )
        .await
        .unwrap();
        assert_eq!(resolved_trash, 1);
        assert!(failed_trash.is_empty());
        assert!(runtime.storage.get_conflict("cnf_trash").unwrap().is_none());
    }

    #[test]
    fn classify_outcomes_never_overcounts_reconflicted_or_held_trash_impact() {
        let reconf = classify_conflict_resolution_outcome(
            "cnf_1",
            ConflictResolutionOutcome::Reconflicted(ConflictRecord {
                id: "cnf_2".to_string(),
                local_path: "Notes/a.md".to_string(),
                ..ConflictRecord::default()
            }),
        );
        let msg = reconf.expect_err("Reconflicted must not count as resolved");
        assert!(msg.contains("reconflicted"));
        assert!(msg.contains("cnf_2"));

        let held = classify_conflict_resolution_outcome(
            "cnf_3",
            ConflictResolutionOutcome::HeldTrashImpact(ConflictRecord {
                id: "cnf_hold".to_string(),
                active_share_count: 3,
                ..ConflictRecord::default()
            }),
        );
        let hold_msg = held.expect_err("HeldTrashImpact must not count as resolved");
        assert!(hold_msg.contains("held_trash_impact"));
        assert!(hold_msg.contains("3 active Share Link"));
    }

    #[tokio::test]
    async fn handle_logout_failed_export_preserves_sync_loop_and_account() {
        let (tmp, daemon, runtime) = test_daemon_and_runtime("http://127.0.0.1:9");
        // Seed a Pending Change whose staged payload file is missing so export fails closed!
        runtime
            .storage
            .upsert_pending_change(&PendingChangeRecord {
                id: "pch_missing".to_string(),
                item_id: Some("local_1".to_string()),
                op: "create_file".to_string(),
                local_path: Some("broken.txt".to_string()),
                payload_path: Some("staged/does-not-exist.bin".to_string()),
                state: STATE_QUEUED.to_string(),
                created_at: 1,
                ..Default::default()
            })
            .unwrap();

        let export_dir = tmp.path().join("backup-out");
        let handler = DaemonIpcHandler {
            daemon: Arc::clone(&daemon),
            runtime_handle: tokio::runtime::Handle::current(),
        };
        let err = handler
            .handle_logout(outpost_drive_ipc::LogoutParams {
                export_unsaved_dir: Some(export_dir.display().to_string()),
                discard: false,
            })
            .await
            .expect_err("missing staged payload must fail export");
        assert!(matches!(
            err,
            IpcError::Remote { ref code, .. } if code == "export_failed"
        ));
        assert!(
            !runtime.logout_cancel.is_cancelled(),
            "failed export must NOT cancel background sync!"
        );
        assert!(
            daemon.account.read().unwrap().is_some(),
            "failed export must NOT detach active account!"
        );
    }

    #[tokio::test]
    async fn handle_logout_blocks_on_local_git_folder_and_keeps_it() {
        let (_tmp, daemon, runtime) = test_daemon_and_runtime("http://127.0.0.1:9");
        let git = runtime
            .storage
            .paths()
            .local_ignored_dir()
            .join("Projects/app/.git");
        std::fs::create_dir_all(&git).unwrap();
        std::fs::write(git.join("HEAD"), b"ref: refs/heads/main\n").unwrap();

        let handler = DaemonIpcHandler {
            daemon: Arc::clone(&daemon),
            runtime_handle: tokio::runtime::Handle::current(),
        };
        let err = handler
            .handle_logout(outpost_drive_ipc::LogoutParams::default())
            .await
            .expect_err("a local-only .git folder must block sign-out");
        match err {
            IpcError::Remote { code, message } => {
                assert_eq!(code, "unsaved_changes");
                assert!(
                    message.contains("1 never-synced .git folder(s)"),
                    "{message}"
                );
            }
            other => panic!("unexpected error: {other:?}"),
        }
        assert!(git.join("HEAD").is_file());
        assert!(!runtime.logout_cancel.is_cancelled());
        assert!(daemon.account.read().unwrap().is_some());
    }

    #[test]
    fn build_daemon_status_surfaces_failed_pending_change_as_error() {
        let (_tmp, daemon, runtime) = test_daemon_and_runtime("http://127.0.0.1:9");
        {
            let mut c = daemon.counters.write().unwrap();
            c.signed_in = true;
            c.online = true;
            c.paused = false;
            c.locked = false;
            c.state = "idle".to_string();
            c.last_error = None;
        }
        runtime
            .storage
            .upsert_pending_change(&PendingChangeRecord {
                id: "pch_failed_1".to_string(),
                item_id: Some("itm_1".to_string()),
                op: "rename".to_string(),
                local_path: Some("Important/test.pdf".to_string()),
                state: "failed".to_string(),
                last_error: Some("Drive job failed: A source item changed".to_string()),
                created_at: 1,
                ..Default::default()
            })
            .unwrap();

        let status = daemon.build_daemon_status();
        assert_eq!(status.sync.state, "error");
        assert_eq!(status.sync.pending_changes_count, 1);
        assert_eq!(
            status.sync.last_error.as_deref(),
            Some("Drive job failed: A source item changed")
        );
    }
}

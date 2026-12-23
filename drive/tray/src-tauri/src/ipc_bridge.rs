//! Strict daemon NDJSON Unix-domain socket IPC bridge & push-event subscription
//! loop for the Outpost Drive Offline Manager (Ticket #1300 / ADR-0039).

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use outpost_drive_ipc::{
    AsyncIpcClient, CacheStatusResult, ConflictResolutionChoice, ContextActionId,
    CreateShareParams, CreateShareResult, DaemonStatus, FreeUpSpaceParams, FreeUpSpaceResult,
    IpcEventKind, IpcRequest, LeasePluginParams, ListConflictsResult, ListSharesParams,
    ListSharesResult, PathStatusEntry, PerformActionParams, PerformActionResult, PushEventEnvelope,
    ResolveConflictParams, ResolveConflictResult, RevokeShareParams, RevokeShareResult,
    StatusBatchParams, StatusBatchResult, SubscribeParams, SyncControlCommand, SyncControlParams,
    SyncControlResult, MAX_BATCH_PATHS,
};
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use crate::error::{Result, UiError};
use crate::lifecycle::{OFFLINE_MANAGER_UI_PLUGIN_ID, UI_LEASE_RENEW_INTERVAL, UI_LEASE_TTL_SECS};
use crate::preferences::ProcessOpener;

/// Maximum directory depth scanned under the mountpoint when discovering `Available Offline`
/// items strictly via daemon `get_status_batch` IPC.
const MAX_DISCOVERY_DEPTH: usize = 2;

/// Combined Offline Manager payload returned to the UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OfflineItemsResponse {
    pub cache: Option<CacheStatusResult>,
    pub items: Vec<PathStatusEntry>,
}

/// Side of a conflict to open for comparison (`--mine` vs `--server`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConflictVersionSide {
    Mine,
    Server,
}

/// Validates that `candidate` resolves inside `mountpoint` (canonicalized, rejecting
/// symlink escapes, `..` traversal, and optionally rejecting the bare mountpoint root).
pub fn validate_path_within_mount(
    candidate: &Path,
    mountpoint: &Path,
    allow_mount_root: bool,
) -> Result<PathBuf> {
    let canon_mount = fs::canonicalize(mountpoint).map_err(|e| {
        UiError::InvalidPath(format!(
            "Outpost Drive mountpoint {} is not accessible: {e}",
            mountpoint.display()
        ))
    })?;
    let canon_candidate = fs::canonicalize(candidate).map_err(|e| {
        UiError::InvalidPath(format!(
            "selected path {} is not accessible: {e}",
            candidate.display()
        ))
    })?;
    if !canon_candidate.starts_with(&canon_mount) {
        return Err(UiError::InvalidPath(format!(
            "selected path must be inside Outpost Drive ({})",
            mountpoint.display()
        )));
    }
    if !allow_mount_root && canon_candidate == canon_mount {
        return Err(UiError::InvalidPath(
            "choose a file or folder inside Outpost Drive rather than the root drive folder"
                .to_string(),
        ));
    }
    Ok(canon_candidate)
}

async fn connect_daemon(socket_path: &Path) -> Result<AsyncIpcClient> {
    AsyncIpcClient::connect(socket_path)
        .await
        .map_err(|e| UiError::DaemonUnreachable {
            socket_path: socket_path.to_path_buf(),
            message: e.to_string(),
        })
}

/// Queries live [`DaemonStatus`] from the daemon over NDJSON IPC.
pub async fn fetch_status(socket_path: &Path) -> Result<DaemonStatus> {
    let mut client = connect_daemon(socket_path).await?;
    Ok(client.request_typed(IpcRequest::GetStatus).await?)
}

/// Queries [`CacheStatusResult`] from the daemon over NDJSON IPC.
pub async fn fetch_cache_status(socket_path: &Path) -> Result<CacheStatusResult> {
    let mut client = connect_daemon(socket_path).await?;
    Ok(client.request_typed(IpcRequest::CacheStatus).await?)
}

/// Discovers candidate paths under `mountpoint` (bounded depth <= 2, capped to `MAX_BATCH_PATHS`)
/// merged with any session-tracked paths, then asks the daemon over IPC (`get_status_batch`)
/// which ones are marked `Available Offline`.
pub async fn fetch_offline_items(
    socket_path: &Path,
    extra_tracked_paths: &[PathBuf],
) -> Result<OfflineItemsResponse> {
    let status = fetch_status(socket_path).await?;
    let cache = match fetch_cache_status(socket_path).await {
        Ok(c) => Some(c),
        Err(_) => status.cache.clone(),
    };

    let mountpoint = PathBuf::from(&status.mountpoint);
    let extra = extra_tracked_paths.to_vec();
    let candidates = tokio::task::spawn_blocking(move || {
        collect_discovery_paths(&mountpoint, &extra, MAX_DISCOVERY_DEPTH, MAX_BATCH_PATHS)
    })
    .await
    .unwrap_or_default();

    if candidates.is_empty() {
        return Ok(OfflineItemsResponse {
            cache,
            items: Vec::new(),
        });
    }

    let mut client = connect_daemon(socket_path).await?;
    let batch: StatusBatchResult = client
        .request_typed(IpcRequest::GetStatusBatch(StatusBatchParams {
            paths: candidates,
        }))
        .await?;

    let items = batch
        .items
        .into_iter()
        .filter(|entry| entry.available_offline)
        .collect();

    Ok(OfflineItemsResponse { cache, items })
}

fn collect_discovery_paths(
    mountpoint: &Path,
    extra_paths: &[PathBuf],
    max_depth: usize,
    limit: usize,
) -> Vec<String> {
    let mut unique = BTreeSet::new();
    for p in extra_paths {
        if unique.len() >= limit {
            break;
        }
        unique.insert(p.display().to_string());
    }

    if mountpoint.is_dir() {
        let mut stack = vec![(mountpoint.to_path_buf(), 0usize)];
        while let Some((dir, depth)) = stack.pop() {
            if unique.len() >= limit || depth >= max_depth {
                continue;
            }
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                if unique.len() >= limit {
                    break;
                }
                let path = entry.path();
                unique.insert(path.display().to_string());
                if depth + 1 < max_depth && entry.file_type().is_ok_and(|ft| ft.is_dir()) {
                    stack.push((path, depth + 1));
                }
            }
        }
    }

    unique.into_iter().take(limit).collect()
}

/// Marks a validated folder/file inside the active Outpost Drive mount as `Available Offline`.
pub async fn mark_folder_offline(
    socket_path: &Path,
    raw_path: &Path,
) -> Result<PerformActionResult> {
    let status = fetch_status(socket_path).await?;
    let validated = validate_path_within_mount(raw_path, Path::new(&status.mountpoint), false)?;
    let mut client = connect_daemon(socket_path).await?;
    Ok(client
        .request_typed(IpcRequest::PerformAction(PerformActionParams {
            action: ContextActionId::MakeAvailableOffline,
            paths: vec![validated.display().to_string()],
        }))
        .await?)
}

/// Runs per-item or global `Free Up Space` via daemon IPC.
pub async fn free_up_space(
    socket_path: &Path,
    raw_path: Option<&Path>,
) -> Result<FreeUpSpaceResult> {
    let validated = if let Some(path) = raw_path {
        let status = fetch_status(socket_path).await?;
        let mount = Path::new(&status.mountpoint);
        // Allow paths that may be virtual/evicted; fall back to mount prefix check if canonicalize fails.
        let resolved = match validate_path_within_mount(path, mount, false) {
            Ok(p) => p,
            Err(_) if path.starts_with(mount) && path != mount => path.to_path_buf(),
            Err(err) => return Err(err),
        };
        Some(resolved.display().to_string())
    } else {
        None
    };

    let mut client = connect_daemon(socket_path).await?;
    Ok(client
        .request_typed(IpcRequest::FreeUpSpace(FreeUpSpaceParams {
            path: validated,
        }))
        .await?)
}

/// Controls daemon sync state (`pause`, `resume`, `sync_now`).
pub async fn control_sync(
    socket_path: &Path,
    command: SyncControlCommand,
) -> Result<SyncControlResult> {
    let mut client = connect_daemon(socket_path).await?;
    Ok(client
        .request_typed(IpcRequest::SyncControl(SyncControlParams { command }))
        .await?)
}

/// Lists all unresolved conflicts via daemon IPC.
pub async fn fetch_conflicts(socket_path: &Path) -> Result<ListConflictsResult> {
    let mut client = connect_daemon(socket_path).await?;
    Ok(client.request_typed(IpcRequest::ListConflicts).await?)
}

/// Resolves one conflict or all conflicts in bulk via daemon IPC.
pub async fn resolve_conflicts(
    socket_path: &Path,
    conflict_id: Option<String>,
    all: bool,
    resolution: ConflictResolutionChoice,
) -> Result<ResolveConflictResult> {
    let mut client = connect_daemon(socket_path).await?;
    Ok(client
        .request_typed(IpcRequest::ResolveConflict(ResolveConflictParams {
            conflict_id,
            all,
            resolution,
        }))
        .await?)
}

/// Opens either the user's live version (`Mine`) or staged read-only server copy (`Server`)
/// for a conflict by looking up the daemon-authoritative path from `list_conflicts` first.
/// Never trusts arbitrary paths from the WebView.
pub async fn open_conflict_version(
    socket_path: &Path,
    conflict_id: &str,
    side: ConflictVersionSide,
    opener: &dyn ProcessOpener,
) -> Result<()> {
    let list = fetch_conflicts(socket_path).await?;
    let conflict = list
        .conflicts
        .into_iter()
        .find(|c| c.id == conflict_id)
        .ok_or_else(|| UiError::ConflictNotFound(conflict_id.to_string()))?;

    let target = match side {
        ConflictVersionSide::Mine => conflict.local_path,
        ConflictVersionSide::Server => conflict.server_copy_path.ok_or_else(|| {
            UiError::InvalidPath("server copy is not staged locally for this conflict".to_string())
        })?,
    };
    if target.trim().is_empty() {
        return Err(UiError::InvalidPath(
            "conflict file path is empty".to_string(),
        ));
    }
    opener.open_target(&target)
}

/// Lists Drive `Share Link`s (`"current"` or `"archived"`) via daemon IPC.
pub async fn fetch_shares(
    socket_path: &Path,
    lifecycle: Option<String>,
) -> Result<ListSharesResult> {
    let mut client = connect_daemon(socket_path).await?;
    Ok(client
        .request_typed(IpcRequest::ListShares(ListSharesParams { lifecycle }))
        .await?)
}

/// Creates a new Drive `Share Link` for a validated path inside Outpost Drive via daemon IPC.
pub async fn create_share(
    socket_path: &Path,
    raw_path: &Path,
    label: Option<String>,
    expires_at: Option<String>,
    password: Option<String>,
) -> Result<CreateShareResult> {
    let status = fetch_status(socket_path).await?;
    let validated = validate_path_within_mount(raw_path, Path::new(&status.mountpoint), false)?;
    if let Some(ref pw) = password {
        if pw.chars().count() < 8 {
            return Err(UiError::InvalidConfig(
                "Share Link password must be at least 8 characters".to_string(),
            ));
        }
    }
    let mut client = connect_daemon(socket_path).await?;
    Ok(client
        .request_typed(IpcRequest::CreateShare(CreateShareParams {
            path: Some(validated.display().to_string()),
            item_id: None,
            label,
            expires_at,
            password,
        }))
        .await?)
}

/// Revokes a Drive `Share Link` by ID via daemon IPC.
pub async fn revoke_share(socket_path: &Path, share_id: String) -> Result<RevokeShareResult> {
    let mut client = connect_daemon(socket_path).await?;
    Ok(client
        .request_typed(IpcRequest::RevokeShare(RevokeShareParams { share_id }))
        .await?)
}

/// Runs the live daemon IPC push-event subscription and `com.tumbleweedlabs.outpost-drive.ui`
/// plugin lease renewal loop until `cancel` fires, releasing the lease cleanly on exit.
pub async fn run_subscription_loop<F>(
    socket_path: PathBuf,
    cancel: CancellationToken,
    mut on_event: F,
) where
    F: FnMut(PushEventEnvelope) + Send + 'static,
{
    let mut reconnect_backoff = std::time::Duration::from_millis(250);
    let max_backoff = std::time::Duration::from_secs(5);

    while !cancel.is_cancelled() {
        let Ok(client) = AsyncIpcClient::connect(&socket_path).await else {
            tokio::select! {
                () = cancel.cancelled() => break,
                () = tokio::time::sleep(reconnect_backoff) => {}
            }
            reconnect_backoff = (reconnect_backoff * 2).min(max_backoff);
            continue;
        };

        let Ok(mut sub) = client
            .into_subscription(SubscribeParams {
                events: IpcEventKind::all(),
                roots: Vec::new(),
            })
            .await
        else {
            tokio::select! {
                () = cancel.cancelled() => break,
                () = tokio::time::sleep(reconnect_backoff) => {}
            }
            reconnect_backoff = (reconnect_backoff * 2).min(max_backoff);
            continue;
        };

        reconnect_backoff = std::time::Duration::from_millis(250);

        // Acquire the canonical UI plugin lease on the subscribed connection so
        // `outpost-drive open-ui` focuses this window AND abrupt disconnect drops the lease.
        let _ = sub
            .send_fire_and_forget(IpcRequest::LeasePlugin(LeasePluginParams {
                plugin_id: OFFLINE_MANAGER_UI_PLUGIN_ID.to_string(),
                kind: Some("offline_manager_ui".to_string()),
                ttl_secs: Some(UI_LEASE_TTL_SECS),
                release: false,
            }))
            .await;

        let mut renew_tick = tokio::time::interval(UI_LEASE_RENEW_INTERVAL);
        renew_tick.tick().await; // consume immediate first tick

        loop {
            tokio::select! {
                () = cancel.cancelled() => {
                    let _ = sub
                        .send_fire_and_forget(IpcRequest::LeasePlugin(LeasePluginParams {
                            plugin_id: OFFLINE_MANAGER_UI_PLUGIN_ID.to_string(),
                            kind: Some("offline_manager_ui".to_string()),
                            ttl_secs: None,
                            release: true,
                        }))
                        .await;
                    drop(sub);
                    return;
                }
                _ = renew_tick.tick() => {
                    if sub
                        .send_fire_and_forget(IpcRequest::LeasePlugin(LeasePluginParams {
                            plugin_id: OFFLINE_MANAGER_UI_PLUGIN_ID.to_string(),
                            kind: Some("offline_manager_ui".to_string()),
                            ttl_secs: Some(UI_LEASE_TTL_SECS),
                            release: false,
                        }))
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                next = sub.next_event() => {
                    match next {
                        Ok(env) => on_event(env),
                        Err(_) => break,
                    }
                }
            }
        }
    }
}

#[cfg(all(test, unix))]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use std::future::Future;
    use std::pin::Pin;
    use std::sync::{Arc, Mutex};

    use outpost_drive_core::shares::{ShareLink, ShareLinkStatus};
    use outpost_drive_ipc::protocol::{AccountStatusSummary, SyncStatusSummary};
    use outpost_drive_ipc::{
        ConflictSummary, IpcError, IpcEvent, IpcHandler, IpcServer, IpcServerConfig,
        LeasePluginResult, OpenUiResult, OpenUiTarget, PathSyncState, PluginLeaseRegistry,
        RequestContext, SystemLeaseClock, TrayModeSnapshot, UiTab,
    };

    struct MockDaemonHandler {
        mountpoint: PathBuf,
        leases: PluginLeaseRegistry,
        paused: Mutex<bool>,
        offline_paths: Mutex<BTreeSet<String>>,
        conflicts: Mutex<Vec<ConflictSummary>>,
        shares: Mutex<Vec<ShareLink>>,
        publisher: Mutex<Option<outpost_drive_ipc::IpcEventPublisher>>,
    }

    impl MockDaemonHandler {
        fn new(mountpoint: PathBuf) -> Self {
            let server_copy = mountpoint.join(".conflict-server-copy.md");
            Self {
                mountpoint: mountpoint.clone(),
                leases: PluginLeaseRegistry::new(Arc::new(SystemLeaseClock::default())),
                paused: Mutex::new(false),
                offline_paths: Mutex::new(BTreeSet::new()),
                conflicts: Mutex::new(vec![ConflictSummary {
                    id: "conf_42".to_string(),
                    item_id: "itm_42".to_string(),
                    local_path: mountpoint.join("Notes/spec.md").display().to_string(),
                    server_copy_path: Some(server_copy.display().to_string()),
                    local_modified_at: Some("2026-12-23T08:00:00Z".to_string()),
                    server_modified_at: Some("2026-12-23T08:05:00Z".to_string()),
                    server_device_name: Some("Laptop".to_string()),
                    server_source: Some("drive".to_string()),
                    reason: "412 version_conflict".to_string(),
                    created_at: 1_798_013_100,
                }]),
                shares: Mutex::new(vec![ShareLink {
                    id: "shr_1".to_string(),
                    item_id: "itm_1".to_string(),
                    item_name: Some("report.pdf".to_string()),
                    item_kind: Some("file".to_string()),
                    item_path: Some("Docs/report.pdf".to_string()),
                    label: "Quarterly".to_string(),
                    permission: "read".to_string(),
                    status: ShareLinkStatus::Active,
                    url: Some("/s/token123".to_string()),
                    can_copy: true,
                    password_protected: false,
                    can_reveal_password: false,
                    view_count: 3,
                    download_count: 1,
                    last_accessed_at: None,
                    expires_at: None,
                    revoked_at: None,
                    revoked_reason: None,
                    created_at: "2026-12-23T00:00:00Z".to_string(),
                    updated_at: "2026-12-23T00:00:00Z".to_string(),
                }]),
                publisher: Mutex::new(None),
            }
        }
    }

    impl IpcHandler for MockDaemonHandler {
        fn handle_request<'a>(
            &'a self,
            ctx: RequestContext,
            request: IpcRequest,
        ) -> Pin<
            Box<dyn Future<Output = std::result::Result<serde_json::Value, IpcError>> + Send + 'a>,
        > {
            Box::pin(async move {
                match request {
                    IpcRequest::GetStatus => Ok(serde_json::to_value(DaemonStatus {
                        daemon_pid: 99,
                        version: "0.1.0".to_string(),
                        mountpoint: self.mountpoint.display().to_string(),
                        mounted: true,
                        account: AccountStatusSummary {
                            signed_in: true,
                            instance_url: Some("https://cloud.example.com".to_string()),
                            user_id: Some("usr_alice".to_string()),
                            locked: false,
                            lock_reason: None,
                        },
                        sync: SyncStatusSummary {
                            state: if *self.paused.lock().unwrap() {
                                "paused"
                            } else {
                                "idle"
                            }
                            .to_string(),
                            online: true,
                            paused: *self.paused.lock().unwrap(),
                            cursor_seq: 5,
                            pending_changes_count: 0,
                            active_transfers: 0,
                            conflicts_count: self.conflicts.lock().unwrap().len(),
                            state_token: 3,
                            last_error: None,
                        },
                        tray_mode: TrayModeSnapshot::default(),
                        cache: Some(CacheStatusResult {
                            auto_cache_bytes: 1024,
                            available_offline_bytes: 4096,
                            effective_cap_bytes: 1024 * 1024,
                            raw_cap_bytes: 1024 * 1024,
                            filesystem_free_bytes: 10 * 1024 * 1024,
                            auto_cache_paused: false,
                            offline_items_count: self.offline_paths.lock().unwrap().len(),
                        }),
                        updates: None,
                    })?),
                    IpcRequest::CacheStatus => Ok(serde_json::to_value(CacheStatusResult {
                        auto_cache_bytes: 1024,
                        available_offline_bytes: 4096,
                        effective_cap_bytes: 1024 * 1024,
                        raw_cap_bytes: 1024 * 1024,
                        filesystem_free_bytes: 10 * 1024 * 1024,
                        auto_cache_paused: false,
                        offline_items_count: self.offline_paths.lock().unwrap().len(),
                    })?),
                    IpcRequest::GetStatusBatch(p) => {
                        let marked = self.offline_paths.lock().unwrap().clone();
                        let items = p
                            .paths
                            .into_iter()
                            .map(|path| {
                                let is_off = marked.contains(&path);
                                PathStatusEntry {
                                    rel_path: Path::new(&path)
                                        .strip_prefix(&self.mountpoint)
                                        .ok()
                                        .map(|r| r.display().to_string()),
                                    path,
                                    item_id: Some("itm_x".to_string()),
                                    kind: Some("folder".to_string()),
                                    sync_state: if is_off {
                                        PathSyncState::AvailableOffline
                                    } else {
                                        PathSyncState::OnlineOnly
                                    },
                                    display_label: if is_off {
                                        "Available Offline"
                                    } else {
                                        "Online only"
                                    }
                                    .to_string(),
                                    emblem: None,
                                    available_offline: is_off,
                                    has_pending_changes: false,
                                    has_conflict: false,
                                    size_bytes: Some(2048),
                                    modified_at: None,
                                }
                            })
                            .collect();
                        Ok(serde_json::to_value(StatusBatchResult {
                            mountpoint: self.mountpoint.display().to_string(),
                            state_token: 3,
                            items,
                        })?)
                    }
                    IpcRequest::PerformAction(p) => {
                        if p.action == ContextActionId::MakeAvailableOffline {
                            let mut set = self.offline_paths.lock().unwrap();
                            for path in &p.paths {
                                set.insert(path.clone());
                            }
                        }
                        Ok(serde_json::to_value(PerformActionResult {
                            action: p.action,
                            affected: p.paths.len(),
                            share_url: None,
                            message: None,
                        })?)
                    }
                    IpcRequest::FreeUpSpace(p) => {
                        let mut unmarked = 0;
                        if let Some(path) = p.path {
                            if self.offline_paths.lock().unwrap().remove(&path) {
                                unmarked = 1;
                            }
                        }
                        Ok(serde_json::to_value(FreeUpSpaceResult {
                            freed_bytes: 1024,
                            unmarked_offline: unmarked,
                            evicted_blocks: 4,
                        })?)
                    }
                    IpcRequest::SyncControl(p) => {
                        let paused = match p.command {
                            SyncControlCommand::Pause => {
                                *self.paused.lock().unwrap() = true;
                                true
                            }
                            SyncControlCommand::Resume => {
                                *self.paused.lock().unwrap() = false;
                                false
                            }
                            SyncControlCommand::SyncNow { .. } => *self.paused.lock().unwrap(),
                        };
                        Ok(serde_json::to_value(SyncControlResult {
                            paused,
                            message: "ok".to_string(),
                        })?)
                    }
                    IpcRequest::ListConflicts => Ok(serde_json::to_value(ListConflictsResult {
                        conflicts: self.conflicts.lock().unwrap().clone(),
                    })?),
                    IpcRequest::ResolveConflict(p) => {
                        let mut list = self.conflicts.lock().unwrap();
                        let before = list.len();
                        if p.all {
                            list.clear();
                        } else if let Some(id) = p.conflict_id {
                            list.retain(|c| c.id != id);
                        }
                        Ok(serde_json::to_value(ResolveConflictResult {
                            resolved_count: before - list.len(),
                            failed: Vec::new(),
                        })?)
                    }
                    IpcRequest::ListShares(_) => Ok(serde_json::to_value(ListSharesResult {
                        shares: self.shares.lock().unwrap().clone(),
                    })?),
                    IpcRequest::CreateShare(p) => {
                        let link = ShareLink {
                            id: "shr_new".to_string(),
                            item_id: "itm_new".to_string(),
                            item_name: p.path.clone(),
                            item_kind: Some("file".to_string()),
                            item_path: p.path,
                            label: p.label.unwrap_or_default(),
                            permission: "read".to_string(),
                            status: ShareLinkStatus::Active,
                            url: Some("https://cloud.example.com/s/fresh".to_string()),
                            can_copy: true,
                            password_protected: p.password.is_some(),
                            can_reveal_password: false,
                            view_count: 0,
                            download_count: 0,
                            last_accessed_at: None,
                            expires_at: p.expires_at,
                            revoked_at: None,
                            revoked_reason: None,
                            created_at: "2026-12-23T00:00:00Z".to_string(),
                            updated_at: "2026-12-23T00:00:00Z".to_string(),
                        };
                        self.shares.lock().unwrap().push(link.clone());
                        Ok(serde_json::to_value(CreateShareResult {
                            share: link,
                            copyable_url: Some("https://cloud.example.com/s/fresh".to_string()),
                        })?)
                    }
                    IpcRequest::RevokeShare(p) => {
                        self.shares.lock().unwrap().retain(|s| s.id != p.share_id);
                        Ok(serde_json::to_value(RevokeShareResult {
                            share_id: p.share_id,
                            revoked: true,
                        })?)
                    }
                    IpcRequest::LeasePlugin(p) => {
                        let (active, exp) = if p.release {
                            self.leases.release(&p.plugin_id, ctx.conn_id);
                            (false, None)
                        } else {
                            let (e, _) =
                                self.leases
                                    .acquire(&p.plugin_id, p.kind, ctx.conn_id, p.ttl_secs);
                            (true, Some(e))
                        };
                        Ok(serde_json::to_value(LeasePluginResult {
                            plugin_id: p.plugin_id,
                            active,
                            expires_at_unix: exp,
                            tray_mode: TrayModeSnapshot::default(),
                        })?)
                    }
                    IpcRequest::OpenUi(p) => {
                        let target = if self.leases.is_active(OFFLINE_MANAGER_UI_PLUGIN_ID) {
                            OpenUiTarget::ExistingOfflineManager
                        } else {
                            OpenUiTarget::SpawnNeeded
                        };
                        if target == OpenUiTarget::ExistingOfflineManager {
                            if let Some(pub_ref) = self.publisher.lock().unwrap().as_ref() {
                                pub_ref.publish(IpcEvent::OpenUiRequested { tab: p.tab, target });
                            }
                        }
                        Ok(serde_json::to_value(OpenUiResult {
                            handled_by: target,
                            tab: p.tab,
                            omarchy_active: false,
                            omarchy_leased: false,
                        })?)
                    }
                    _ => Err(IpcError::InvalidRequest("unsupported".to_string())),
                }
            })
        }

        fn on_client_disconnected(&self, conn_id: u64) {
            self.leases.release_connection(conn_id);
        }
    }

    #[derive(Default)]
    struct CaptureOpener(Mutex<Vec<String>>);
    impl ProcessOpener for CaptureOpener {
        fn open_target(&self, target: &str) -> Result<()> {
            self.0.lock().unwrap().push(target.to_string());
            Ok(())
        }
    }

    #[tokio::test]
    async fn ipc_bridge_exercises_all_commands_path_guards_and_push_tab_handoff() {
        let tmp = tempfile::tempdir().unwrap();
        let mount = tmp.path().join("Outpost Drive");
        let notes_dir = mount.join("Notes");
        let outside_dir = tmp.path().join("Outside");
        fs::create_dir_all(&notes_dir).unwrap();
        fs::create_dir_all(&outside_dir).unwrap();
        let sock = tmp.path().join("outpost-drive").join("ipc.sock");

        let handler = Arc::new(MockDaemonHandler::new(mount.clone()));
        let srv =
            IpcServer::start(&sock, Arc::clone(&handler) as _, IpcServerConfig::default()).unwrap();
        *handler.publisher.lock().unwrap() = Some(srv.publisher());

        // 1. Offline folder validation rejects outside-mount and mount root, accepts inside-mount
        assert!(mark_folder_offline(&sock, &outside_dir).await.is_err());
        assert!(mark_folder_offline(&sock, &mount).await.is_err());
        let added = mark_folder_offline(&sock, &notes_dir).await.unwrap();
        assert_eq!(added.affected, 1);

        let offline = fetch_offline_items(&sock, std::slice::from_ref(&notes_dir))
            .await
            .unwrap();
        assert_eq!(offline.items.len(), 1);
        assert!(offline.items[0].available_offline);

        // 2. Per-item Free Up Space unmarks item; global Free Up Space succeeds
        let freed_item = free_up_space(&sock, Some(&notes_dir)).await.unwrap();
        assert_eq!(freed_item.unmarked_offline, 1);
        let freed_global = free_up_space(&sock, None).await.unwrap();
        assert_eq!(freed_global.freed_bytes, 1024);

        // 3. Pause / Resume sync
        let paused = control_sync(&sock, SyncControlCommand::Pause)
            .await
            .unwrap();
        assert!(paused.paused);
        let resumed = control_sync(&sock, SyncControlCommand::Resume)
            .await
            .unwrap();
        assert!(!resumed.paused);

        // 4. Conflicts: open authoritative mine & server paths, reject unknown id, then resolve
        let opener = CaptureOpener::default();
        open_conflict_version(&sock, "conf_42", ConflictVersionSide::Mine, &opener)
            .await
            .unwrap();
        open_conflict_version(&sock, "conf_42", ConflictVersionSide::Server, &opener)
            .await
            .unwrap();
        assert!(
            open_conflict_version(&sock, "nonexistent", ConflictVersionSide::Mine, &opener)
                .await
                .is_err()
        );
        assert_eq!(opener.0.lock().unwrap().len(), 2);

        let resolved = resolve_conflicts(
            &sock,
            Some("conf_42".to_string()),
            false,
            ConflictResolutionChoice::KeepBoth,
        )
        .await
        .unwrap();
        assert_eq!(resolved.resolved_count, 1);
        assert!(fetch_conflicts(&sock).await.unwrap().conflicts.is_empty());

        // 5. Share Links: list, reject short password, create, revoke
        assert_eq!(
            fetch_shares(&sock, Some("current".to_string()))
                .await
                .unwrap()
                .shares
                .len(),
            1
        );
        assert!(
            create_share(&sock, &notes_dir, None, None, Some("short".to_string()))
                .await
                .is_err()
        );
        let created = create_share(
            &sock,
            &notes_dir,
            Some("Team".to_string()),
            Some("2027-01-01T00:00:00Z".to_string()),
            Some("strongpass123".to_string()),
        )
        .await
        .unwrap();
        assert_eq!(
            created.copyable_url.as_deref(),
            Some("https://cloud.example.com/s/fresh")
        );
        let revoked = revoke_share(&sock, "shr_new".to_string()).await.unwrap();
        assert!(revoked.revoked);

        // 6. Push subscription + lease + OpenUiRequested tab handoff + clean teardown
        let cancel = CancellationToken::new();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<PushEventEnvelope>();
        let sub_task = tokio::spawn(run_subscription_loop(
            sock.clone(),
            cancel.clone(),
            move |ev| {
                let _ = tx.send(ev);
            },
        ));

        // Wait on observable daemon lease state (never fixed sleep!)
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        while !handler.leases.is_active(OFFLINE_MANAGER_UI_PLUGIN_ID) {
            assert!(
                tokio::time::Instant::now() < deadline,
                "UI subscription loop must acquire plugin lease"
            );
            tokio::task::yield_now().await;
        }

        // Send OpenUi(Shares) as `outpost-drive open-ui --tab shares` would
        let mut trigger = AsyncIpcClient::connect(&sock).await.unwrap();
        let open_res: OpenUiResult = trigger
            .request_typed(IpcRequest::OpenUi(outpost_drive_ipc::OpenUiParams {
                tab: UiTab::Shares,
            }))
            .await
            .unwrap();
        assert_eq!(open_res.handled_by, OpenUiTarget::ExistingOfflineManager);

        let received = tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            received.event,
            IpcEvent::OpenUiRequested {
                tab: UiTab::Shares,
                target: OpenUiTarget::ExistingOfflineManager,
            }
        );

        // Cancel subscription (window close) -> lease is released cleanly!
        cancel.cancel();
        sub_task.await.unwrap();
        let release_deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        while handler.leases.is_active(OFFLINE_MANAGER_UI_PLUGIN_ID) {
            assert!(
                tokio::time::Instant::now() < release_deadline,
                "closing UI must release plugin lease so next open-ui spawns cleanly"
            );
            tokio::task::yield_now().await;
        }

        srv.shutdown().await;
    }
}

//! Strict daemon NDJSON Unix-domain socket IPC bridge & push-event subscription
//! loop for the Outpost Drive Offline Manager (Ticket #1300 / ADR-0039).

use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::net::UnixStream as StdUnixStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use outpost_drive_ipc::{
    AsyncIpcClient, CacheCapSpec, CacheStatusResult, CreateShareParams, CreateShareResult,
    DaemonStatus, FreeUpSpaceParams, FreeUpSpaceResult, IpcError, IpcEventKind, IpcRequest,
    LeasePluginParams, ListConflictsResult, ListOfflineResult, ListSharesParams, ListSharesResult,
    LogoutParams, LogoutResult, OfflineItemEntry, PushEventEnvelope, ResolveConflictResult,
    ResponseEnvelope, RevokeShareParams, RevokeShareResult, SetAvailableOfflineParams,
    SetAvailableOfflineResult, SetCacheLimitParams, SubscribeParams, SyncControlCommand,
    SyncControlParams, SyncControlResult, DEFAULT_IPC_REQUEST_TIMEOUT, IPC_PROTOCOL_VERSION,
    MAX_FRAME_BYTES,
};
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use crate::error::{Result, UiError};
use crate::lifecycle::{OFFLINE_MANAGER_UI_PLUGIN_ID, UI_LEASE_RENEW_INTERVAL, UI_LEASE_TTL_SECS};
use crate::preferences::ProcessOpener;

/// Combined Offline Manager payload returned to the UI strictly from daemon IPC.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OfflineItemsResponse {
    pub cache: Option<CacheStatusResult>,
    pub items: Vec<OfflineItemEntry>,
}

/// Side of a conflict to open for comparison (`--mine` vs `--server`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConflictVersionSide {
    Mine,
    Server,
}

/// Conflict resolution strategy accepted from the Offline Manager UI and forwarded over
/// daemon NDJSON IPC (`resolve_conflict`).
///
/// Defined locally so the UI supports both three-way conflict strategies (`keep_mine`,
/// `keep_server`, `keep_both`) and Share-Link Trash-impact confirmation strategies
/// (`confirm_trash_revoke_shares`, `cancel_trash_keep_file`) cleanly over the v1 wire protocol.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UiConflictResolution {
    KeepMine,
    KeepServer,
    KeepBoth,
    ConfirmTrashRevokeShares,
    CancelTrashKeepFile,
}

impl UiConflictResolution {
    /// Returns `true` when this strategy resolves a Share-Link Trash-impact hold.
    pub fn is_trash_impact_resolution(self) -> bool {
        matches!(
            self,
            Self::ConfirmTrashRevokeShares | Self::CancelTrashKeepFile
        )
    }
}

static NEXT_RESOLVE_REQ_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Serialize)]
struct RawResolveConflictParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    conflict_id: Option<String>,
    all: bool,
    resolution: UiConflictResolution,
}

#[derive(Serialize)]
struct RawResolveConflictEnvelope {
    v: u32,
    id: String,
    method: &'static str,
    params: RawResolveConflictParams,
}

fn send_resolve_conflict_sync(
    socket_path: &Path,
    conflict_id: Option<String>,
    all: bool,
    resolution: UiConflictResolution,
) -> Result<ResolveConflictResult> {
    let timeout = DEFAULT_IPC_REQUEST_TIMEOUT.max(Duration::from_secs(60));
    let stream = StdUnixStream::connect(socket_path).map_err(|e| UiError::DaemonUnreachable {
        socket_path: socket_path.to_path_buf(),
        message: e.to_string(),
    })?;
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;
    let reader_stream = stream.try_clone()?;
    let mut reader = BufReader::new(reader_stream);
    let mut writer = stream;

    let req_id = format!(
        "ui-resolve-{}",
        NEXT_RESOLVE_REQ_ID.fetch_add(1, Ordering::Relaxed)
    );
    let env = RawResolveConflictEnvelope {
        v: IPC_PROTOCOL_VERSION,
        id: req_id.clone(),
        method: "resolve_conflict",
        params: RawResolveConflictParams {
            conflict_id,
            all,
            resolution,
        },
    };
    let mut encoded = serde_json::to_string(&env).map_err(IpcError::Json)?;
    encoded.push('\n');
    writer
        .write_all(encoded.as_bytes())
        .map_err(|source| IpcError::Io {
            path: Some(socket_path.to_path_buf()),
            source,
        })?;
    writer.flush().map_err(|source| IpcError::Io {
        path: Some(socket_path.to_path_buf()),
        source,
    })?;

    let mut buf = Vec::new();
    loop {
        buf.clear();
        let mut limited = (&mut reader).take((MAX_FRAME_BYTES + 1) as u64);
        let n = limited.read_until(b'\n', &mut buf).map_err(|source| {
            if matches!(
                source.kind(),
                std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
            ) {
                IpcError::Timeout
            } else {
                IpcError::Io {
                    path: Some(socket_path.to_path_buf()),
                    source,
                }
            }
        })?;
        if n == 0 {
            return Err(IpcError::Disconnected.into());
        }
        if buf.len() > MAX_FRAME_BYTES {
            return Err(IpcError::FrameTooLarge {
                max_bytes: MAX_FRAME_BYTES,
            }
            .into());
        }
        let val: serde_json::Value = serde_json::from_slice(&buf).map_err(IpcError::Json)?;
        if val.get("event").is_some() {
            continue;
        }
        let resp: ResponseEnvelope = serde_json::from_value(val).map_err(IpcError::Json)?;
        if let Some(ref resp_id) = resp.id {
            if resp_id != &req_id {
                return Err(IpcError::InvalidRequest(format!(
                    "mismatched IPC response id: expected {req_id}, got {resp_id}"
                ))
                .into());
            }
        }
        if resp.ok {
            let result_val = resp.result.unwrap_or(serde_json::Value::Null);
            let parsed: ResolveConflictResult =
                serde_json::from_value(result_val).map_err(IpcError::Json)?;
            return Ok(parsed);
        }
        if let Some(err) = resp.error {
            return Err(IpcError::Remote {
                code: err.code,
                message: err.message,
            }
            .into());
        }
        return Err(IpcError::Remote {
            code: "unknown_error".to_string(),
            message: "IPC server returned ok=false without error details".to_string(),
        }
        .into());
    }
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

/// Applies and persists a new auto-cache cap live via daemon `set_cache_limit` IPC.
pub async fn set_cache_limit(socket_path: &Path, cap: CacheCapSpec) -> Result<CacheStatusResult> {
    let mut client = connect_daemon(socket_path).await?;
    Ok(client
        .request_typed(IpcRequest::SetCacheLimit(SetCacheLimitParams { cap }))
        .await?)
}

/// Fetches the authoritative `Available Offline` list and cache breakdown strictly
/// from the daemon via `list_offline` and `cache_status` IPC (zero filesystem scanning).
pub async fn fetch_offline_items(socket_path: &Path) -> Result<OfflineItemsResponse> {
    let mut client = connect_daemon(socket_path).await?;
    let list: ListOfflineResult = client.request_typed(IpcRequest::ListOffline).await?;
    let cache = client
        .request_typed::<CacheStatusResult>(IpcRequest::CacheStatus)
        .await
        .ok();
    Ok(OfflineItemsResponse {
        cache,
        items: list.items,
    })
}

/// Marks a validated folder/file inside the active Outpost Drive mount as `Available Offline`
/// using `set_available_offline` so daemon errors surface cleanly instead of returning 0 affected.
pub async fn mark_folder_offline(
    socket_path: &Path,
    raw_path: &Path,
) -> Result<SetAvailableOfflineResult> {
    let status = fetch_status(socket_path).await?;
    let validated = validate_path_within_mount(raw_path, Path::new(&status.mountpoint), false)?;
    let validated_str = validated.into_os_string().into_string().map_err(|_| {
        UiError::InvalidPath("selected path contains non-UTF-8 characters".to_string())
    })?;
    let mut client = connect_daemon(socket_path).await?;
    Ok(client
        .request_typed(IpcRequest::SetAvailableOffline(SetAvailableOfflineParams {
            paths: vec![validated_str],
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
        let resolved = match validate_path_within_mount(path, mount, false) {
            Ok(p) => p,
            Err(_) if path.starts_with(mount) && path != mount => path.to_path_buf(),
            Err(err) => return Err(err),
        };
        let as_str = resolved.into_os_string().into_string().map_err(|_| {
            UiError::InvalidPath("selected path contains non-UTF-8 characters".to_string())
        })?;
        Some(as_str)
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

/// Resolves one conflict (including Share-Link Trash-impact holds) or all standard
/// conflicts in bulk via daemon IPC.
pub async fn resolve_conflicts(
    socket_path: &Path,
    conflict_id: Option<String>,
    all: bool,
    resolution: UiConflictResolution,
) -> Result<ResolveConflictResult> {
    if resolution.is_trash_impact_resolution() {
        if all {
            return Err(UiError::InvalidConfig(
                "Share-Link Trash-impact holds must be confirmed individually, not in bulk"
                    .to_string(),
            ));
        }
        if conflict_id
            .as_deref()
            .map(str::trim)
            .is_none_or(str::is_empty)
        {
            return Err(UiError::InvalidConfig(
                "conflict_id is required to resolve a Share-Link Trash-impact hold".to_string(),
            ));
        }
    }

    let sock = socket_path.to_path_buf();
    tokio::task::spawn_blocking(move || {
        send_resolve_conflict_sync(&sock, conflict_id, all, resolution)
    })
    .await
    .map_err(|e| UiError::CommandFailed(format!("resolve_conflict task failed: {e}")))?
}

/// Opens either the user's live version (`Mine`) or staged read-only server copy (`Server`)
/// for a conflict by looking up the daemon-authoritative absolute path (`local_abs_path` /
/// `server_copy_abs_path`) from `list_conflicts` first. Never opens relative or WebView-supplied paths.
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
        ConflictVersionSide::Mine => conflict.local_abs_path.ok_or_else(|| {
            UiError::InvalidPath(
                "daemon did not provide an absolute local path for this conflict".to_string(),
            )
        })?,
        ConflictVersionSide::Server => conflict.server_copy_abs_path.ok_or_else(|| {
            UiError::InvalidPath("server copy is not staged locally for this conflict".to_string())
        })?,
    };
    let trimmed = target.trim();
    if trimmed.is_empty() || !Path::new(trimmed).is_absolute() {
        return Err(UiError::InvalidPath(
            "conflict version path must be an absolute path".to_string(),
        ));
    }
    opener.open_target(trimmed)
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
    let validated_str = validated.into_os_string().into_string().map_err(|_| {
        UiError::InvalidPath("selected path contains non-UTF-8 characters".to_string())
    })?;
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
            path: Some(validated_str),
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

/// Coordinates sign-out (including locked accounts) atomically via daemon `logout` IPC.
pub async fn logout_via_daemon(
    socket_path: &Path,
    export_unsaved_dir: Option<String>,
    discard: bool,
) -> Result<LogoutResult> {
    let mut client = connect_daemon(socket_path).await?;
    Ok(client
        .request_typed(IpcRequest::Logout(LogoutParams {
            export_unsaved_dir,
            discard,
        }))
        .await?)
}

/// Instructs the running daemon to reload account config (custom CA cert, update-check setting,
/// or freshly completed login credentials) via `reload_account` IPC.
pub async fn reload_account(socket_path: &Path) -> Result<DaemonStatus> {
    let mut client = connect_daemon(socket_path).await?;
    Ok(client.request_typed(IpcRequest::ReloadAccount).await?)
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

        let _ = sub
            .send_fire_and_forget(IpcRequest::LeasePlugin(LeasePluginParams {
                plugin_id: OFFLINE_MANAGER_UI_PLUGIN_ID.to_string(),
                kind: Some("offline_manager_ui".to_string()),
                ttl_secs: Some(UI_LEASE_TTL_SECS),
                release: false,
            }))
            .await;

        let mut renew_tick = tokio::time::interval(UI_LEASE_RENEW_INTERVAL);
        renew_tick.tick().await;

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
    use std::collections::BTreeSet;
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
        configured_cap: Mutex<CacheCapSpec>,
        offline_paths: Mutex<BTreeSet<String>>,
        conflicts: Mutex<Vec<ConflictSummary>>,
        shares: Mutex<Vec<ShareLink>>,
        reload_count: Mutex<usize>,
        publisher: Mutex<Option<outpost_drive_ipc::IpcEventPublisher>>,
        lease_changed: Arc<tokio::sync::Notify>,
    }

    impl MockDaemonHandler {
        fn new(mountpoint: PathBuf) -> Self {
            let server_copy_abs = mountpoint.join(".conflict-server-copy.md");
            let local_abs = mountpoint.join("Notes/spec.md");
            Self {
                mountpoint,
                leases: PluginLeaseRegistry::new(Arc::new(SystemLeaseClock::default())),
                paused: Mutex::new(false),
                configured_cap: Mutex::new(CacheCapSpec::Percent { percent: 20 }),
                offline_paths: Mutex::new(BTreeSet::new()),
                conflicts: Mutex::new(vec![
                    ConflictSummary {
                        id: "conf_42".to_string(),
                        item_id: "itm_42".to_string(),
                        // Mirrors real daemon: relative local_path & server_copy_path,
                        // absolute local_abs_path & server_copy_abs_path!
                        local_path: "Notes/spec.md".to_string(),
                        server_copy_path: Some("conflicts/conf_42.md".to_string()),
                        local_abs_path: Some(local_abs.display().to_string()),
                        server_copy_abs_path: Some(server_copy_abs.display().to_string()),
                        local_copy_path: None,
                        local_modified_at: Some("1798012800".to_string()),
                        server_modified_at: Some("1798013100".to_string()),
                        server_write_etag: Some("etag-2".to_string()),
                        server_content_sha256: None,
                        local_sha256: None,
                        server_device_name: Some("Laptop".to_string()),
                        server_source: Some("drive".to_string()),
                        pending_change_id: None,
                        active_share_count: None,
                        affected_item_count: None,
                        reason: "412 version_conflict".to_string(),
                        created_at: 1_798_013_100,
                    },
                    ConflictSummary {
                        id: "conf_rel_only".to_string(),
                        item_id: "itm_43".to_string(),
                        local_path: "Notes/relative.md".to_string(),
                        server_copy_path: Some("conflicts/rel.md".to_string()),
                        local_abs_path: Some("relative/not/absolute.md".to_string()),
                        server_copy_abs_path: None,
                        local_copy_path: None,
                        local_modified_at: None,
                        server_modified_at: None,
                        server_write_etag: None,
                        server_content_sha256: None,
                        local_sha256: None,
                        server_device_name: None,
                        server_source: None,
                        pending_change_id: None,
                        active_share_count: None,
                        affected_item_count: None,
                        reason: "test".to_string(),
                        created_at: 1_798_013_100,
                    },
                ]),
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
                reload_count: Mutex::new(0),
                publisher: Mutex::new(None),
                lease_changed: Arc::new(tokio::sync::Notify::new()),
            }
        }

        fn cache_status_result(&self) -> CacheStatusResult {
            CacheStatusResult {
                auto_cache_bytes: 1024,
                available_offline_bytes: 4096,
                effective_cap_bytes: 1024 * 1024,
                raw_cap_bytes: 1024 * 1024,
                filesystem_free_bytes: 10 * 1024 * 1024,
                auto_cache_paused: false,
                offline_items_count: self.offline_paths.lock().unwrap().len(),
                configured_cap: Some(*self.configured_cap.lock().unwrap()),
            }
        }

        fn build_status(&self) -> DaemonStatus {
            DaemonStatus {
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
                cache: Some(self.cache_status_result()),
                updates: None,
            }
        }

        fn to_offline_entry(&self, path: &str) -> OfflineItemEntry {
            let rel = Path::new(path)
                .strip_prefix(&self.mountpoint)
                .map(|r| r.display().to_string())
                .unwrap_or_else(|_| path.to_string());
            OfflineItemEntry {
                item_id: format!("itm_{rel}"),
                path: path.to_string(),
                rel_path: rel,
                kind: "folder".to_string(),
                recursive: true,
                sync_state: PathSyncState::AvailableOffline,
                display_label: "Available Offline".to_string(),
                size_bytes: 2048,
                marked_at: 1_798_013_100,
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
                    IpcRequest::GetStatus => Ok(serde_json::to_value(self.build_status())?),
                    IpcRequest::CacheStatus => {
                        Ok(serde_json::to_value(self.cache_status_result())?)
                    }
                    IpcRequest::SetCacheLimit(p) => {
                        *self.configured_cap.lock().unwrap() = p.cap;
                        Ok(serde_json::to_value(self.cache_status_result())?)
                    }
                    IpcRequest::ListOffline => {
                        let items = self
                            .offline_paths
                            .lock()
                            .unwrap()
                            .iter()
                            .map(|p| self.to_offline_entry(p))
                            .collect();
                        Ok(serde_json::to_value(ListOfflineResult {
                            mountpoint: self.mountpoint.display().to_string(),
                            items,
                        })?)
                    }
                    IpcRequest::SetAvailableOffline(p) => {
                        let mut set = self.offline_paths.lock().unwrap();
                        let mut items = Vec::new();
                        for path in &p.paths {
                            set.insert(path.clone());
                            items.push(self.to_offline_entry(path));
                        }
                        Ok(serde_json::to_value(SetAvailableOfflineResult { items })?)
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
                            downloaded_count: None,
                            already_fresh_count: None,
                            bytes_downloaded: None,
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
                    IpcRequest::ReloadAccount => {
                        *self.reload_count.lock().unwrap() += 1;
                        Ok(serde_json::to_value(self.build_status())?)
                    }
                    IpcRequest::Logout(p) => Ok(serde_json::to_value(LogoutResult {
                        signed_out: true,
                        unmounted: true,
                        token_revoked: true,
                        exported_dir: p.export_unsaved_dir,
                        exported_files: 2,
                        discarded_pending_changes: usize::from(p.discard),
                        discarded_conflicts: 0,
                    })?),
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
                        self.lease_changed.notify_waiters();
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
            self.lease_changed.notify_waiters();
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
        let deep_dir = mount.join("A/B/C/DeepFolder");
        let outside_dir = tmp.path().join("Outside");
        fs::create_dir_all(&deep_dir).unwrap();
        fs::create_dir_all(&outside_dir).unwrap();
        let sock = tmp.path().join("outpost-drive").join("ipc.sock");

        let handler = Arc::new(MockDaemonHandler::new(mount.clone()));
        let srv =
            IpcServer::start(&sock, Arc::clone(&handler) as _, IpcServerConfig::default()).unwrap();
        *handler.publisher.lock().unwrap() = Some(srv.publisher());

        // 1. Offline folder validation rejects outside-mount and mount root;
        //    ListOffline returns even deeply nested folders strictly via daemon IPC!
        assert!(mark_folder_offline(&sock, &outside_dir).await.is_err());
        assert!(mark_folder_offline(&sock, &mount).await.is_err());
        let added = mark_folder_offline(&sock, &deep_dir).await.unwrap();
        assert_eq!(added.items.len(), 1);

        let offline = fetch_offline_items(&sock).await.unwrap();
        assert_eq!(offline.items.len(), 1);
        assert_eq!(offline.items[0].rel_path, "A/B/C/DeepFolder");

        // 2. SetCacheLimit applies live over IPC
        let updated_cache = set_cache_limit(&sock, CacheCapSpec::Percent { percent: 35 })
            .await
            .unwrap();
        assert_eq!(
            updated_cache.configured_cap,
            Some(CacheCapSpec::Percent { percent: 35 })
        );

        // 3. Per-item Free Up Space unmarks item; global Free Up Space succeeds
        let freed_item = free_up_space(&sock, Some(&deep_dir)).await.unwrap();
        assert_eq!(freed_item.unmarked_offline, 1);
        let freed_global = free_up_space(&sock, None).await.unwrap();
        assert_eq!(freed_global.freed_bytes, 1024);

        // 4. Pause / Resume sync & ReloadAccount
        let paused = control_sync(&sock, SyncControlCommand::Pause)
            .await
            .unwrap();
        assert!(paused.paused);
        let resumed = control_sync(&sock, SyncControlCommand::Resume)
            .await
            .unwrap();
        assert!(!resumed.paused);
        reload_account(&sock).await.unwrap();
        assert_eq!(*handler.reload_count.lock().unwrap(), 1);

        // 5. Conflicts: opens authoritative absolute mine & server paths, rejects relative/missing/unknown
        let opener = CaptureOpener::default();
        open_conflict_version(&sock, "conf_42", ConflictVersionSide::Mine, &opener)
            .await
            .unwrap();
        open_conflict_version(&sock, "conf_42", ConflictVersionSide::Server, &opener)
            .await
            .unwrap();
        assert!(
            open_conflict_version(&sock, "conf_rel_only", ConflictVersionSide::Mine, &opener)
                .await
                .is_err(),
            "non-absolute local_abs_path must be rejected"
        );
        assert!(
            open_conflict_version(&sock, "conf_rel_only", ConflictVersionSide::Server, &opener)
                .await
                .is_err(),
            "missing server_copy_abs_path must be rejected"
        );
        assert!(
            open_conflict_version(&sock, "nonexistent", ConflictVersionSide::Mine, &opener)
                .await
                .is_err()
        );
        let opened = opener.0.lock().unwrap().clone();
        assert_eq!(opened.len(), 2);
        assert!(Path::new(&opened[0]).is_absolute());
        assert!(Path::new(&opened[1]).is_absolute());

        let resolved = resolve_conflicts(
            &sock,
            Some("conf_42".to_string()),
            false,
            UiConflictResolution::KeepBoth,
        )
        .await
        .unwrap();
        assert_eq!(resolved.resolved_count, 1);

        // 6. Share Links: list, reject short password, create, revoke
        assert_eq!(
            fetch_shares(&sock, Some("current".to_string()))
                .await
                .unwrap()
                .shares
                .len(),
            1
        );
        assert!(
            create_share(&sock, &deep_dir, None, None, Some("short".to_string()))
                .await
                .is_err()
        );
        let created = create_share(
            &sock,
            &deep_dir,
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

        // 7. Push subscription + lease + OpenUiRequested tab handoff + clean teardown
        let cancel = CancellationToken::new();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<PushEventEnvelope>();
        let sub_task = tokio::spawn(run_subscription_loop(
            sock.clone(),
            cancel.clone(),
            move |ev| {
                let _ = tx.send(ev);
            },
        ));

        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(15);
        while !handler.leases.is_active(OFFLINE_MANAGER_UI_PLUGIN_ID) {
            let notified = handler.lease_changed.notified();
            if handler.leases.is_active(OFFLINE_MANAGER_UI_PLUGIN_ID) {
                break;
            }
            tokio::time::timeout_at(deadline, notified)
                .await
                .expect("UI subscription loop must acquire plugin lease");
        }

        let mut trigger = AsyncIpcClient::connect(&sock).await.unwrap();
        let open_res: OpenUiResult = trigger
            .request_typed(IpcRequest::OpenUi(outpost_drive_ipc::OpenUiParams {
                tab: UiTab::Shares,
            }))
            .await
            .unwrap();
        assert_eq!(open_res.handled_by, OpenUiTarget::ExistingOfflineManager);

        let received = tokio::time::timeout(std::time::Duration::from_secs(15), rx.recv())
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

        cancel.cancel();
        sub_task.await.unwrap();
        let release_deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(15);
        while handler.leases.is_active(OFFLINE_MANAGER_UI_PLUGIN_ID) {
            let notified = handler.lease_changed.notified();
            if !handler.leases.is_active(OFFLINE_MANAGER_UI_PLUGIN_ID) {
                break;
            }
            tokio::time::timeout_at(release_deadline, notified)
                .await
                .expect("closing UI must release plugin lease so next open-ui spawns cleanly");
        }

        srv.shutdown().await;
    }

    #[tokio::test]
    async fn resolve_conflicts_forwards_trash_impact_strategies_and_rejects_bulk() {
        let tmp = tempfile::tempdir().unwrap();
        let sock = tmp.path().join("trash-impact.sock");

        // Reject bulk or missing conflict_id for Trash-impact confirmations before touching IPC.
        assert!(resolve_conflicts(
            &sock,
            Some("conf_trash_1".to_string()),
            true,
            UiConflictResolution::ConfirmTrashRevokeShares,
        )
        .await
        .is_err());
        assert!(resolve_conflicts(
            &sock,
            None,
            false,
            UiConflictResolution::CancelTrashKeepFile,
        )
        .await
        .is_err());

        // Start a raw NDJSON Unix listener that records the exact wire frames received.
        let listener = std::os::unix::net::UnixListener::bind(&sock).unwrap();
        let captured = Arc::new(Mutex::new(Vec::<serde_json::Value>::new()));
        let captured_srv = Arc::clone(&captured);

        let server_thread = std::thread::spawn(move || {
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let req: serde_json::Value = serde_json::from_str(&line).unwrap();
                let id = req["id"].as_str().unwrap().to_string();
                captured_srv.lock().unwrap().push(req);
                let resp = serde_json::json!({
                    "v": 1,
                    "id": id,
                    "ok": true,
                    "result": { "resolved_count": 1, "failed": [] }
                });
                writeln!(stream, "{resp}").unwrap();
                stream.flush().unwrap();
            }
        });

        let r1 = resolve_conflicts(
            &sock,
            Some("conf_trash_1".to_string()),
            false,
            UiConflictResolution::ConfirmTrashRevokeShares,
        )
        .await
        .unwrap();
        assert_eq!(r1.resolved_count, 1);

        let r2 = resolve_conflicts(
            &sock,
            Some("conf_trash_2".to_string()),
            false,
            UiConflictResolution::CancelTrashKeepFile,
        )
        .await
        .unwrap();
        assert_eq!(r2.resolved_count, 1);

        server_thread.join().unwrap();

        let frames = captured.lock().unwrap().clone();
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0]["method"], "resolve_conflict");
        assert_eq!(frames[0]["params"]["conflict_id"], "conf_trash_1");
        assert_eq!(frames[0]["params"]["all"], false);
        assert_eq!(
            frames[0]["params"]["resolution"],
            "confirm_trash_revoke_shares"
        );
        assert_eq!(frames[1]["method"], "resolve_conflict");
        assert_eq!(frames[1]["params"]["conflict_id"], "conf_trash_2");
        assert_eq!(frames[1]["params"]["all"], false);
        assert_eq!(frames[1]["params"]["resolution"], "cancel_trash_keep_file");
    }
}

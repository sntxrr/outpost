//! CLI arguments, single-instance tab-focus handoff, modal-guarded focus
//! dismissal, and clean lazy-destroy teardown (Ticket #1300 / ADR-0039).

use std::fs::{File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use clap::{Parser, ValueEnum};
use outpost_drive_ipc::{
    default_socket_path, ensure_private_runtime_dir, AsyncIpcClient, IpcRequest, LeasePluginParams,
    OpenUiParams, OpenUiResult, OpenUiTarget, UiTab,
};
use serde::{Deserialize, Serialize};

use crate::error::{Result, UiError};

/// Canonical IPC plugin lease ID shared with `outpost-drive open-ui` (`open_ui.rs`).
pub const OFFLINE_MANAGER_UI_PLUGIN_ID: &str = "com.tumbleweedlabs.outpost-drive.ui";

/// Dedicated lock filename held by the running Offline Manager UI process
/// (distinct from `ui.lock` held transiently by `outpost-drive open-ui`).
pub const OFFLINE_MANAGER_LOCK_FILENAME: &str = "offline-manager.lock";

/// Default IPC lease TTL (seconds); renewed every 25s while the window is open.
pub const UI_LEASE_TTL_SECS: u64 = 60;

/// Lease renewal cadence while the window remains open.
pub const UI_LEASE_RENEW_INTERVAL: Duration = Duration::from_secs(25);

/// Bounded IPC timeout for single-instance handoff and shutdown lease release.
pub const LIFECYCLE_IPC_TIMEOUT: Duration = Duration::from_secs(1);

/// Tab selector accepted by `outpost-drive-ui --tab <tab>`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, ValueEnum, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RequestedTab {
    #[default]
    Status,
    Offline,
    Conflicts,
    Shares,
    Preferences,
}

impl RequestedTab {
    /// Lowercase tab identifier consumed by the frontend UI.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Status => "status",
            Self::Offline => "offline",
            Self::Conflicts => "conflicts",
            Self::Shares => "shares",
            Self::Preferences => "preferences",
        }
    }

    /// Maps to the daemon IPC `UiTab` wire enum.
    pub fn to_ipc_tab(self) -> UiTab {
        match self {
            Self::Status | Self::Preferences => UiTab::Status,
            Self::Offline => UiTab::Offline,
            Self::Conflicts => UiTab::Conflicts,
            Self::Shares => UiTab::Shares,
        }
    }
}

impl From<UiTab> for RequestedTab {
    fn from(value: UiTab) -> Self {
        match value {
            UiTab::Status => Self::Status,
            UiTab::Offline => Self::Offline,
            UiTab::Conflicts => Self::Conflicts,
            UiTab::Shares => Self::Shares,
        }
    }
}

/// Command-line flags passed by `outpost-drive open-ui` or direct invocation.
#[derive(Debug, Clone, Parser)]
#[command(
    name = "outpost-drive-ui",
    version,
    about = "Outpost Drive Offline Manager utility window"
)]
pub struct UiCliArgs {
    /// Initial tab to display or focus.
    #[arg(long, value_enum, default_value_t = RequestedTab::Status)]
    pub tab: RequestedTab,

    /// Override the daemon NDJSON Unix-domain IPC socket path.
    #[arg(long, env = "OUTPOST_DRIVE_SOCKET")]
    pub socket: Option<PathBuf>,

    /// Override the Outpost Drive config.toml path.
    #[arg(long, env = "OUTPOST_DRIVE_CONFIG")]
    pub config: Option<PathBuf>,

    /// Keep the window open when focus leaves (useful for debugging or tiling WMs).
    #[arg(long)]
    pub no_focus_dismiss: bool,
}

impl UiCliArgs {
    /// Resolves the daemon IPC socket path (`--socket` or `$XDG_RUNTIME_DIR/outpost-drive/ipc.sock`).
    pub fn resolved_socket_path(&self) -> Result<PathBuf> {
        match &self.socket {
            Some(p) => Ok(p.clone()),
            None => Ok(default_socket_path()?),
        }
    }

    /// Resolves the single-instance lock file path beside the IPC socket.
    pub fn resolved_lock_path(&self, socket_path: &Path) -> PathBuf {
        socket_path
            .parent()
            .map(|p| p.join(OFFLINE_MANAGER_LOCK_FILENAME))
            .unwrap_or_else(|| PathBuf::from(OFFLINE_MANAGER_LOCK_FILENAME))
    }
}

/// Held by the single live Offline Manager UI process until exit (releases `flock` on drop).
#[derive(Debug)]
pub struct InstanceGuard {
    _file: File,
    lock_path: PathBuf,
}

impl InstanceGuard {
    /// Path of the active single-instance lock file.
    pub fn lock_path(&self) -> &Path {
        &self.lock_path
    }
}

/// Decision returned by [`try_focus_or_acquire_instance`].
#[derive(Debug)]
pub enum InstanceOutcome {
    /// An existing Offline Manager window is already running (or starting up) and has
    /// been notified to focus `tab`; this secondary process should exit 0 immediately.
    FocusedExisting,
    /// This process is the sole Offline Manager instance and may open its WebView window.
    StartPrimary(InstanceGuard),
}

/// Enforces single-instance behavior before any WebView is created:
/// 1. Queries daemon IPC `open_ui { tab }`; if `ExistingOfflineManager` is already leased,
///    the daemon has already emitted `OpenUiRequested` to focus it -> return `FocusedExisting`.
/// 2. Acquires an exclusive non-blocking `flock` on `offline-manager.lock`. If another
///    `outpost-drive-ui` is mid-startup (holding the lock before acquiring its IPC lease),
///    the daemon recorded `pending_open_ui_tab` from step 1 -> return `FocusedExisting`.
/// 3. Otherwise returns `StartPrimary(InstanceGuard)` so the process opens its single window.
pub async fn try_focus_or_acquire_instance(
    socket_path: &Path,
    lock_path: &Path,
    tab: RequestedTab,
) -> Result<InstanceOutcome> {
    if let Some(reply) = try_send_open_ui(socket_path, tab.to_ipc_tab()).await {
        if reply.handled_by == OpenUiTarget::ExistingOfflineManager {
            return Ok(InstanceOutcome::FocusedExisting);
        }
    }

    match try_acquire_nonblocking_lock(lock_path)? {
        Some(guard) => {
            // Re-check daemon under the lock in case an existing window's lease was
            // registered right before we acquired the file lock.
            if let Some(reply) = try_send_open_ui(socket_path, tab.to_ipc_tab()).await {
                if reply.handled_by == OpenUiTarget::ExistingOfflineManager {
                    drop(guard);
                    return Ok(InstanceOutcome::FocusedExisting);
                }
            }
            Ok(InstanceOutcome::StartPrimary(guard))
        }
        None => {
            // Another `outpost-drive-ui` is alive (likely mid-startup). Notify the daemon
            // again so `pending_open_ui_tab` is updated to the latest requested tab.
            let _ = try_send_open_ui(socket_path, tab.to_ipc_tab()).await;
            Ok(InstanceOutcome::FocusedExisting)
        }
    }
}

async fn try_send_open_ui(socket_path: &Path, tab: UiTab) -> Option<OpenUiResult> {
    let mut client = AsyncIpcClient::connect_with_timeout(socket_path, LIFECYCLE_IPC_TIMEOUT)
        .await
        .ok()?;
    client
        .request_typed(IpcRequest::OpenUi(OpenUiParams { tab }))
        .await
        .ok()
}

fn try_acquire_nonblocking_lock(lock_path: &Path) -> Result<Option<InstanceGuard>> {
    if let Some(parent) = lock_path.parent() {
        ensure_private_runtime_dir(parent)?;
    }
    let mut opts = OpenOptions::new();
    opts.create(true).read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let file = opts.open(lock_path)?;

    #[cfg(unix)]
    {
        use rustix::fs::{flock, FlockOperation};
        match flock(&file, FlockOperation::NonBlockingLockExclusive) {
            Ok(()) => Ok(Some(InstanceGuard {
                _file: file,
                lock_path: lock_path.to_path_buf(),
            })),
            Err(err) if err == rustix::io::Errno::WOULDBLOCK => Ok(None),
            Err(err) => Err(UiError::Io(std::io::Error::from_raw_os_error(
                err.raw_os_error(),
            ))),
        }
    }

    #[cfg(not(unix))]
    {
        Ok(Some(InstanceGuard {
            _file: file,
            lock_path: lock_path.to_path_buf(),
        }))
    }
}

/// Releases the `com.tumbleweedlabs.outpost-drive.ui` daemon IPC lease over the
/// SAME connection (`conn_id`) that acquired it, so the daemon immediately clears the
/// lease and transitions back to `OpenUiTarget::SpawnNeeded`.
pub async fn release_ui_lease_on_client(client: &mut AsyncIpcClient) {
    let _ = client
        .request_raw(IpcRequest::LeasePlugin(LeasePluginParams {
            plugin_id: OFFLINE_MANAGER_UI_PLUGIN_ID.to_string(),
            kind: Some("offline_manager_ui".to_string()),
            ttl_secs: None,
            release: true,
        }))
        .await;
}

/// Coordinates focus-dismissal on Linux Wayland/X11 so native portal dialogs
/// (`tauri-plugin-dialog` / `xdg-desktop-portal`) never accidentally close the
/// utility window when they temporarily steal window focus.
#[derive(Debug)]
pub struct FocusDismissController {
    enabled: AtomicBool,
    active_modals: AtomicUsize,
}

impl FocusDismissController {
    /// Creates a new controller with initial focus-dismiss policy.
    pub fn new(enabled: bool) -> Arc<Self> {
        Arc::new(Self {
            enabled: AtomicBool::new(enabled),
            active_modals: AtomicUsize::new(0),
        })
    }

    /// Returns `true` when losing window focus should destroy the utility window.
    pub fn should_dismiss_on_blur(&self) -> bool {
        self.enabled.load(Ordering::SeqCst) && self.active_modals.load(Ordering::SeqCst) == 0
    }

    /// Acquires an RAII guard suppressing focus-dismissal while a native system picker is open.
    pub fn suppress_for_modal(self: &Arc<Self>) -> ModalDialogGuard {
        self.active_modals.fetch_add(1, Ordering::SeqCst);
        ModalDialogGuard {
            controller: Arc::clone(self),
        }
    }

    /// Returns the number of currently active native modal dialogs.
    pub fn active_modal_count(&self) -> usize {
        self.active_modals.load(Ordering::SeqCst)
    }
}

/// RAII guard decrementing [`FocusDismissController::active_modals`] on drop.
#[derive(Debug)]
pub struct ModalDialogGuard {
    controller: Arc<FocusDismissController>,
}

impl Drop for ModalDialogGuard {
    fn drop(&mut self) {
        self.controller.active_modals.fetch_sub(1, Ordering::SeqCst);
    }
}

#[cfg(all(test, unix))]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use std::future::Future;
    use std::pin::Pin;
    use std::sync::Mutex;

    use outpost_drive_ipc::{
        IpcError, IpcHandler, IpcServer, IpcServerConfig, LeasePluginResult, PluginLeaseRegistry,
        RequestContext, SystemLeaseClock, TrayModeSnapshot,
    };

    struct LeaseAndOpenUiHandler {
        leases: PluginLeaseRegistry,
        open_ui_tabs: Mutex<Vec<UiTab>>,
    }

    impl LeaseAndOpenUiHandler {
        fn new() -> Self {
            Self {
                leases: PluginLeaseRegistry::new(Arc::new(SystemLeaseClock::default())),
                open_ui_tabs: Mutex::new(Vec::new()),
            }
        }

        fn recorded_tabs(&self) -> Vec<UiTab> {
            self.open_ui_tabs.lock().unwrap().clone()
        }
    }

    impl IpcHandler for LeaseAndOpenUiHandler {
        fn handle_request<'a>(
            &'a self,
            ctx: RequestContext,
            request: IpcRequest,
        ) -> Pin<
            Box<dyn Future<Output = std::result::Result<serde_json::Value, IpcError>> + Send + 'a>,
        > {
            Box::pin(async move {
                match request {
                    IpcRequest::OpenUi(p) => {
                        self.open_ui_tabs.lock().unwrap().push(p.tab);
                        let target = if self.leases.is_active(OFFLINE_MANAGER_UI_PLUGIN_ID) {
                            OpenUiTarget::ExistingOfflineManager
                        } else {
                            OpenUiTarget::SpawnNeeded
                        };
                        Ok(serde_json::to_value(OpenUiResult {
                            handled_by: target,
                            tab: p.tab,
                            omarchy_active: false,
                            omarchy_leased: false,
                        })?)
                    }
                    IpcRequest::LeasePlugin(p) => {
                        let (active, expires_at_unix) = if p.release {
                            self.leases.release(&p.plugin_id, ctx.conn_id);
                            (false, None)
                        } else {
                            let (exp, _) =
                                self.leases
                                    .acquire(&p.plugin_id, p.kind, ctx.conn_id, p.ttl_secs);
                            (true, Some(exp))
                        };
                        Ok(serde_json::to_value(LeasePluginResult {
                            plugin_id: p.plugin_id,
                            active,
                            expires_at_unix,
                            tray_mode: TrayModeSnapshot::default(),
                        })?)
                    }
                    _ => Err(IpcError::InvalidRequest("unexpected".to_string())),
                }
            })
        }

        fn on_client_disconnected(&self, conn_id: u64) {
            self.leases.release_connection(conn_id);
        }
    }

    #[test]
    fn cli_args_parse_tabs_socket_and_focus_dismiss_flags() {
        let parsed = UiCliArgs::try_parse_from([
            "outpost-drive-ui",
            "--tab",
            "conflicts",
            "--socket",
            "/tmp/test.sock",
            "--no-focus-dismiss",
        ])
        .unwrap();
        assert_eq!(parsed.tab, RequestedTab::Conflicts);
        assert_eq!(parsed.tab.to_ipc_tab(), UiTab::Conflicts);
        assert_eq!(parsed.socket, Some(PathBuf::from("/tmp/test.sock")));
        assert!(parsed.no_focus_dismiss);
    }

    #[test]
    fn focus_dismiss_controller_suppresses_blur_during_native_modal_dialogs() {
        let ctrl = FocusDismissController::new(true);
        assert!(ctrl.should_dismiss_on_blur());

        {
            let _g1 = ctrl.suppress_for_modal();
            assert!(!ctrl.should_dismiss_on_blur());
            assert_eq!(ctrl.active_modal_count(), 1);
            {
                let _g2 = ctrl.suppress_for_modal();
                assert!(!ctrl.should_dismiss_on_blur());
                assert_eq!(ctrl.active_modal_count(), 2);
            }
            assert!(!ctrl.should_dismiss_on_blur());
            assert_eq!(ctrl.active_modal_count(), 1);
        }
        assert!(ctrl.should_dismiss_on_blur());
        assert_eq!(ctrl.active_modal_count(), 0);

        let disabled = FocusDismissController::new(false);
        assert!(!disabled.should_dismiss_on_blur());
    }

    #[tokio::test]
    async fn single_instance_handoff_and_lazy_destroy_lifecycle_over_real_ipc_socket() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("outpost-drive");
        let sock = dir.join("ipc.sock");
        let lock = dir.join(OFFLINE_MANAGER_LOCK_FILENAME);

        let handler = Arc::new(LeaseAndOpenUiHandler::new());
        let srv =
            IpcServer::start(&sock, Arc::clone(&handler) as _, IpcServerConfig::default()).unwrap();

        // 1. First launch acquires single-instance guard cleanly.
        let first = try_focus_or_acquire_instance(&sock, &lock, RequestedTab::Status)
            .await
            .unwrap();
        let guard = match first {
            InstanceOutcome::StartPrimary(g) => g,
            InstanceOutcome::FocusedExisting => panic!("first instance must start primary"),
        };

        // 2. Second launch while first holds lock (even BEFORE IPC lease acquired!) must
        //    NOT start a second window, and forwards requested tab to daemon.
        let second_mid_startup = try_focus_or_acquire_instance(&sock, &lock, RequestedTab::Offline)
            .await
            .unwrap();
        assert!(matches!(
            second_mid_startup,
            InstanceOutcome::FocusedExisting
        ));

        // 3. Simulate first instance acquiring daemon IPC lease, then a third launch arrives.
        let mut lease_client = AsyncIpcClient::connect(&sock).await.unwrap();
        lease_client
            .request_raw(IpcRequest::LeasePlugin(LeasePluginParams {
                plugin_id: OFFLINE_MANAGER_UI_PLUGIN_ID.to_string(),
                kind: Some("offline_manager_ui".to_string()),
                ttl_secs: Some(UI_LEASE_TTL_SECS),
                release: false,
            }))
            .await
            .unwrap();

        let third_while_leased =
            try_focus_or_acquire_instance(&sock, &lock, RequestedTab::Conflicts)
                .await
                .unwrap();
        assert!(matches!(
            third_while_leased,
            InstanceOutcome::FocusedExisting
        ));
        assert!(handler.recorded_tabs().contains(&UiTab::Conflicts));

        // 4. Clean close destroys process: releases IPC lease on the owning connection
        //    and drops lock guard. Verify next open-ui launch starts a fresh window cleanly!
        release_ui_lease_on_client(&mut lease_client).await;
        drop(lease_client);
        drop(guard);

        let relaunched = try_focus_or_acquire_instance(&sock, &lock, RequestedTab::Shares)
            .await
            .unwrap();
        assert!(
            matches!(relaunched, InstanceOutcome::StartPrimary(_)),
            "after clean close + lease release, next launch must spawn a fresh window"
        );

        srv.shutdown().await;
    }
}

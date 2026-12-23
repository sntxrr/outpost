//! Single `outpost-drive open-ui [--tab status|offline|conflicts|shares]`
//! launcher and single-instance focus dispatcher (Ticket #1295 / ADR-0039).
//!
//! Invoked by the single `Outpost Drive` `.desktop` launcher, tray clicks, and
//! file-manager context menus ("Resolve conflicts").
//! - When the Omarchy bar panel plugin (`com.tumbleweedlabs.outpost-drive`) is active,
//!   focuses the running panel via `omarchy-shell com.tumbleweedlabs.outpost-drive`
//!   (and notifies any subscribed Omarchy IPC service).
//! - When an Offline Manager UI window is already open, focuses that existing instance
//!   at the requested tab via daemon IPC without ever spawning a second instance.
//! - Otherwise spawns the single Offline Manager UI window (`outpost-drive-ui`),
//!   guarded by a non-blocking single-instance lock so rapid double-clicks never
//!   spawn duplicate windows.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use outpost_drive_ipc::{
    AsyncIpcClient, IpcRequest, OpenUiParams, OpenUiResult, OpenUiTarget, UiTab,
};

use crate::error::{CliError, Result};
use crate::lock::{InstanceLock, UI_LOCK_FILENAME};
use crate::tray_mode::{
    CommandOmarchyProbe, OmarchyProbe, DEFAULT_OMARCHY_SHELL_BIN, OMARCHY_PLUGIN_ID,
};

/// Default Offline Manager UI binary name spawned lazily on demand (Ticket #1300).
pub const DEFAULT_OFFLINE_MANAGER_UI_BIN: &str = "outpost-drive-ui";

/// Environment variable overriding the Offline Manager UI binary path (useful for tests/AppImage).
pub const ENV_OFFLINE_MANAGER_UI_BIN: &str = "OUTPOST_DRIVE_UI_BIN";

/// Canonical IPC plugin lease ID held by a running Offline Manager UI window.
pub const OFFLINE_MANAGER_UI_PLUGIN_ID: &str = "com.tumbleweedlabs.outpost-drive.ui";

/// Process execution seam so `open-ui` dispatch is verified cleanly in unit tests
/// without invoking real desktop binaries.
pub trait UiProcessLauncher: Send + Sync {
    /// Focuses the running Omarchy bar panel at `tab` using argv-only `omarchy-shell`.
    fn focus_omarchy_panel(&self, omarchy_shell_bin: &Path, tab: UiTab) -> Result<()>;

    /// Spawns the Offline Manager UI binary lazily with `--tab <tab>` and `--socket <socket>`.
    fn spawn_offline_manager(&self, ui_bin: &Path, socket_path: &Path, tab: UiTab) -> Result<()>;
}

/// Real OS process launcher using argv arrays (`std::process::Command`, never shell interpolation).
#[derive(Debug, Default, Clone, Copy)]
pub struct OsUiProcessLauncher;

impl UiProcessLauncher for OsUiProcessLauncher {
    fn focus_omarchy_panel(&self, omarchy_shell_bin: &Path, tab: UiTab) -> Result<()> {
        let status = Command::new(omarchy_shell_bin)
            .arg(OMARCHY_PLUGIN_ID)
            .arg("open")
            .arg(tab.as_str())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|e| {
                CliError::UiLaunchFailed(format!(
                    "failed to invoke {} {}: {e}",
                    omarchy_shell_bin.display(),
                    OMARCHY_PLUGIN_ID
                ))
            })?;
        if !status.success() {
            return Err(CliError::UiLaunchFailed(format!(
                "{} {} exited with status {}",
                omarchy_shell_bin.display(),
                OMARCHY_PLUGIN_ID,
                status
            )));
        }
        Ok(())
    }

    fn spawn_offline_manager(&self, ui_bin: &Path, socket_path: &Path, tab: UiTab) -> Result<()> {
        Command::new(ui_bin)
            .arg("--tab")
            .arg(tab.as_str())
            .arg("--socket")
            .arg(socket_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::NotFound {
                    CliError::UiLaunchFailed(format!(
                        "Offline Manager UI binary '{}' is not installed (install outpost-drive-tray or use `outpost-drive status`)",
                        ui_bin.display()
                    ))
                } else {
                    CliError::UiLaunchFailed(format!(
                        "failed to spawn {}: {e}",
                        ui_bin.display()
                    ))
                }
            })?;
        Ok(())
    }
}

/// Options controlling `outpost-drive open-ui`.
#[derive(Debug, Clone)]
pub struct OpenUiOptions {
    pub tab: UiTab,
    pub socket_path: PathBuf,
    pub omarchy_shell_bin: PathBuf,
    pub ui_bin: PathBuf,
    pub ui_lock_path: PathBuf,
}

impl OpenUiOptions {
    /// Builds default options from resolved socket path and optional overrides.
    pub fn new(
        tab: UiTab,
        socket_path: PathBuf,
        omarchy_shell_bin: Option<PathBuf>,
        ui_bin: Option<PathBuf>,
    ) -> Self {
        let ui_lock_path = socket_path
            .parent()
            .map(|p| p.join(UI_LOCK_FILENAME))
            .unwrap_or_else(|| PathBuf::from(UI_LOCK_FILENAME));
        let resolved_ui_bin = ui_bin
            .or_else(|| {
                std::env::var_os(ENV_OFFLINE_MANAGER_UI_BIN)
                    .filter(|v| !v.is_empty())
                    .map(PathBuf::from)
            })
            .unwrap_or_else(|| PathBuf::from(DEFAULT_OFFLINE_MANAGER_UI_BIN));
        Self {
            tab,
            socket_path,
            omarchy_shell_bin: omarchy_shell_bin
                .unwrap_or_else(|| PathBuf::from(DEFAULT_OMARCHY_SHELL_BIN)),
            ui_bin: resolved_ui_bin,
            ui_lock_path,
        }
    }
}

/// Outcome returned by [`execute_open_ui`].
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct OpenUiOutcome {
    pub tab: UiTab,
    pub action: OpenUiAction,
}

/// Concrete action taken by `open-ui`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum OpenUiAction {
    FocusedOmarchyPanel,
    FocusedExistingOfflineManager,
    SpawnedOfflineManager,
}

/// Executes `outpost-drive open-ui`:
/// 1. Sends `open_ui { tab }` to the running daemon over IPC (if reachable).
/// 2. If an Offline Manager window is already leased, returns immediately (`FocusedExistingOfflineManager`).
/// 3. If the Omarchy bar panel plugin is active (per daemon or direct `omarchy-shell` probe),
///    invokes `omarchy-shell com.tumbleweedlabs.outpost-drive open <tab>`.
/// 4. Otherwise acquires the non-blocking UI single-instance lock (`ui.lock`) before spawning
///    `outpost-drive-ui` (never launching a second instance if `ui.lock` is already held).
pub async fn execute_open_ui(
    opts: &OpenUiOptions,
    launcher: &dyn UiProcessLauncher,
    fallback_probe: &dyn OmarchyProbe,
) -> Result<OpenUiOutcome> {
    let daemon_reply: Option<OpenUiResult> = match AsyncIpcClient::connect(&opts.socket_path).await
    {
        Ok(mut client) => client
            .request_typed(IpcRequest::OpenUi(OpenUiParams { tab: opts.tab }))
            .await
            .ok(),
        Err(_) => None,
    };

    if let Some(reply) = daemon_reply {
        match reply.handled_by {
            OpenUiTarget::ExistingOfflineManager => {
                return Ok(OpenUiOutcome {
                    tab: opts.tab,
                    action: OpenUiAction::FocusedExistingOfflineManager,
                });
            }
            OpenUiTarget::OmarchyPanel => {
                // Best-effort shell IPC focus in addition to daemon IPC event so both
                // ShellIpc and Service.qml bar panels focus reliably.
                let _ = launcher.focus_omarchy_panel(&opts.omarchy_shell_bin, opts.tab);
                return Ok(OpenUiOutcome {
                    tab: opts.tab,
                    action: OpenUiAction::FocusedOmarchyPanel,
                });
            }
            OpenUiTarget::SpawnNeeded => {}
        }
    } else {
        // Daemon unreachable: check Omarchy directly before falling back to UI spawn.
        let probe = fallback_probe.probe();
        if probe.shell_alive && probe.plugin_enabled == Some(true) {
            launcher.focus_omarchy_panel(&opts.omarchy_shell_bin, opts.tab)?;
            return Ok(OpenUiOutcome {
                tab: opts.tab,
                action: OpenUiAction::FocusedOmarchyPanel,
            });
        }
    }

    // Never launch a second Offline Manager instance if another UI process already holds ui.lock.
    let _spawn_guard = match InstanceLock::acquire(&opts.ui_lock_path) {
        Ok(lock) => lock,
        Err(CliError::AlreadyRunning { .. }) => {
            return Ok(OpenUiOutcome {
                tab: opts.tab,
                action: OpenUiAction::FocusedExistingOfflineManager,
            });
        }
        Err(err) => return Err(err),
    };

    launcher.spawn_offline_manager(&opts.ui_bin, &opts.socket_path, opts.tab)?;
    Ok(OpenUiOutcome {
        tab: opts.tab,
        action: OpenUiAction::SpawnedOfflineManager,
    })
}

/// Convenience entry point using real OS process launcher and `CommandOmarchyProbe`.
pub async fn run_open_ui(opts: &OpenUiOptions) -> Result<OpenUiOutcome> {
    let probe = CommandOmarchyProbe::new(&opts.omarchy_shell_bin);
    execute_open_ui(opts, &OsUiProcessLauncher, &probe).await
}

#[cfg(all(test, unix))]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use std::future::Future;
    use std::pin::Pin;
    use std::sync::{Arc, Mutex};

    use outpost_drive_ipc::{IpcError, IpcHandler, IpcServer, IpcServerConfig, RequestContext};

    use crate::tray_mode::OmarchyProbeResult;

    #[derive(Default)]
    struct RecordingLauncher {
        calls: Mutex<Vec<String>>,
    }

    impl RecordingLauncher {
        fn calls(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
        }
    }

    impl UiProcessLauncher for RecordingLauncher {
        fn focus_omarchy_panel(&self, _bin: &Path, tab: UiTab) -> Result<()> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("omarchy:{}", tab.as_str()));
            Ok(())
        }

        fn spawn_offline_manager(&self, _bin: &Path, _sock: &Path, tab: UiTab) -> Result<()> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("spawn:{}", tab.as_str()));
            Ok(())
        }
    }

    struct StubProbe(OmarchyProbeResult);
    impl OmarchyProbe for StubProbe {
        fn probe(&self) -> OmarchyProbeResult {
            self.0
        }
    }

    struct FixedOpenUiHandler(OpenUiTarget);
    impl IpcHandler for FixedOpenUiHandler {
        fn handle_request<'a>(
            &'a self,
            _ctx: RequestContext,
            request: IpcRequest,
        ) -> Pin<
            Box<dyn Future<Output = std::result::Result<serde_json::Value, IpcError>> + Send + 'a>,
        > {
            let target = self.0;
            Box::pin(async move {
                match request {
                    IpcRequest::OpenUi(p) => Ok(serde_json::to_value(OpenUiResult {
                        handled_by: target,
                        tab: p.tab,
                        omarchy_active: target == OpenUiTarget::OmarchyPanel,
                    })?),
                    _ => Err(IpcError::InvalidRequest("unexpected".to_string())),
                }
            })
        }
    }

    #[tokio::test]
    async fn open_ui_focuses_omarchy_when_active_and_never_spawns_second_ui_instance() {
        let tmp = tempfile::tempdir().unwrap();
        let sock = tmp.path().join("run").join("ipc.sock");
        let launcher = RecordingLauncher::default();
        let probe = StubProbe(OmarchyProbeResult::default());

        // 1. Daemon reports OmarchyPanel active -> focuses Omarchy, does not spawn UI.
        let srv = IpcServer::start(
            &sock,
            Arc::new(FixedOpenUiHandler(OpenUiTarget::OmarchyPanel)),
            IpcServerConfig::default(),
        )
        .unwrap();
        let opts = OpenUiOptions::new(UiTab::Conflicts, sock.clone(), None, None);
        let out = execute_open_ui(&opts, &launcher, &probe).await.unwrap();
        assert_eq!(out.action, OpenUiAction::FocusedOmarchyPanel);
        assert_eq!(launcher.calls(), vec!["omarchy:conflicts"]);
        srv.shutdown().await;

        // 2. Daemon reports ExistingOfflineManager -> focuses existing, never spawns.
        let srv2 = IpcServer::start(
            &sock,
            Arc::new(FixedOpenUiHandler(OpenUiTarget::ExistingOfflineManager)),
            IpcServerConfig::default(),
        )
        .unwrap();
        let out2 = execute_open_ui(&opts, &launcher, &probe).await.unwrap();
        assert_eq!(out2.action, OpenUiAction::FocusedExistingOfflineManager);
        assert_eq!(launcher.calls(), vec!["omarchy:conflicts"]);
        srv2.shutdown().await;

        // 3. Daemon reports SpawnNeeded -> spawns once, but refuses second spawn while ui.lock is held.
        let srv3 = IpcServer::start(
            &sock,
            Arc::new(FixedOpenUiHandler(OpenUiTarget::SpawnNeeded)),
            IpcServerConfig::default(),
        )
        .unwrap();
        let out3 = execute_open_ui(&opts, &launcher, &probe).await.unwrap();
        assert_eq!(out3.action, OpenUiAction::SpawnedOfflineManager);
        assert_eq!(
            launcher.calls(),
            vec!["omarchy:conflicts", "spawn:conflicts"]
        );

        // Hold ui.lock to simulate already-running UI process -> MUST NOT spawn a second copy.
        let _held = InstanceLock::acquire(&opts.ui_lock_path).unwrap();
        let out4 = execute_open_ui(&opts, &launcher, &probe).await.unwrap();
        assert_eq!(out4.action, OpenUiAction::FocusedExistingOfflineManager);
        assert_eq!(
            launcher.calls(),
            vec!["omarchy:conflicts", "spawn:conflicts"]
        );
        srv3.shutdown().await;
    }
}

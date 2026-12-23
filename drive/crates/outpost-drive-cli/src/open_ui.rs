//! Single `outpost-drive open-ui [--tab status|offline|conflicts|shares]`
//! launcher and single-instance focus dispatcher (Ticket #1295 / ADR-0039).
//!
//! Invoked by the single `Outpost Drive` `.desktop` launcher, tray clicks, and
//! file-manager context menus ("Resolve conflicts").
//! - When the Omarchy bar panel plugin (`com.tumbleweedlabs.outpost-drive`) is active,
//!   focuses the running panel via `omarchy-shell com.tumbleweedlabs.outpost-drive`
//!   (falling through to the Offline Manager window if `omarchy-shell` fails and no
//!   live Omarchy IPC lease is held).
//! - When an Offline Manager UI window is already open OR mid-startup (tracked via
//!   child PID + Linux `/proc/<pid>/stat` start-time identity inside `ui.lock` AND
//!   daemon IPC leases), focuses/queues the requested tab without EVER launching a
//!   second instance — even on rapid double-clicks!

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use outpost_drive_ipc::{
    ensure_private_runtime_dir, AsyncIpcClient, IpcRequest, OpenUiParams, OpenUiResult,
    OpenUiTarget, UiTab,
};

use crate::error::{CliError, Result};
use crate::lock::UI_LOCK_FILENAME;
use crate::tray_mode::{
    CommandOmarchyProbe, OmarchyProbe, DEFAULT_OMARCHY_SHELL_BIN, OMARCHY_PLUGIN_ID,
};

/// Default Offline Manager UI binary name spawned lazily on demand (Ticket #1300).
pub const DEFAULT_OFFLINE_MANAGER_UI_BIN: &str = "outpost-drive-ui";

/// Environment variable overriding the Offline Manager UI binary path (useful for tests/AppImage).
pub const ENV_OFFLINE_MANAGER_UI_BIN: &str = "OUTPOST_DRIVE_UI_BIN";

/// Canonical IPC plugin lease ID held by a running Offline Manager UI window.
pub const OFFLINE_MANAGER_UI_PLUGIN_ID: &str = "com.tumbleweedlabs.outpost-drive.ui";

/// Short IPC timeout used by `open-ui` so a hung daemon never hangs the launcher.
const OPEN_UI_IPC_TIMEOUT: Duration = Duration::from_secs(2);

/// Process execution seam so `open-ui` dispatch is verified cleanly in unit tests
/// without invoking real desktop binaries.
pub trait UiProcessLauncher: Send + Sync {
    /// Focuses the running Omarchy bar panel at `tab` using argv-only `omarchy-shell`.
    fn focus_omarchy_panel(&self, omarchy_shell_bin: &Path, tab: UiTab) -> Result<()>;

    /// Spawns the Offline Manager UI binary lazily with `--tab <tab>` and `--socket <socket>`.
    /// Returns the spawned child PID when available so `ui.lock` tracks its lifetime across
    /// rapid double-clicks before the child registers its IPC lease.
    fn spawn_offline_manager(
        &self,
        ui_bin: &Path,
        socket_path: &Path,
        tab: UiTab,
    ) -> Result<Option<u32>>;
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

    fn spawn_offline_manager(
        &self,
        ui_bin: &Path,
        socket_path: &Path,
        tab: UiTab,
    ) -> Result<Option<u32>> {
        let child = Command::new(ui_bin)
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
        Ok(Some(child.id()))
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

/// Executes `outpost-drive open-ui` cleanly and race-free:
/// 1. Queries daemon IPC `open_ui { tab }` (bounded timeout).
/// 2. If an Offline Manager window is already leased, focuses it (`FocusedExistingOfflineManager`).
/// 3. If the Omarchy panel is active, invokes `omarchy-shell com.tumbleweedlabs.outpost-drive open <tab>`.
///    If that command fails AND no live Omarchy IPC lease exists (stale probe), falls through
///    to the Offline Manager window instead of doing nothing.
/// 4. Serializes Offline Manager spawning via an exclusive `flock` on `ui.lock` storing the
///    spawned child's `<pid>:<proc_starttime>` identity:
///    - Re-checks daemon IPC under the lock so a concurrent click's newly leased window is focused.
///    - Checks whether the previously recorded child PID+starttime is still alive and non-zombie;
///      if so, forwards the tab via daemon IPC and NEVER spawns a second instance!
///    - Otherwise spawns `outpost-drive-ui` and atomically records its `<pid>:<starttime>` in `ui.lock`.
pub async fn execute_open_ui(
    opts: &OpenUiOptions,
    launcher: &dyn UiProcessLauncher,
    fallback_probe: &dyn OmarchyProbe,
) -> Result<OpenUiOutcome> {
    if let Some(outcome) = try_focus_running_surface(opts, launcher, fallback_probe).await? {
        return Ok(outcome);
    }

    // Acquire a blocking exclusive flock on ui.lock to serialize rapid double-clicks
    // cleanly without racing between two `open-ui` processes.
    let mut lock_file = acquire_blocking_ui_coord_lock(&opts.ui_lock_path)?;

    // Re-check running daemon under the lock in case an earlier click's UI registered its lease.
    if let Some(reply) = query_daemon_open_ui(&opts.socket_path, opts.tab).await {
        if reply.handled_by == OpenUiTarget::ExistingOfflineManager {
            return Ok(OpenUiOutcome {
                tab: opts.tab,
                action: OpenUiAction::FocusedExistingOfflineManager,
            });
        }
    }

    // Check whether a previously spawned Offline Manager child process is still alive
    // (including during its startup window before it acquires an IPC lease).
    if let Some(recorded) = read_recorded_child(&mut lock_file) {
        if is_recorded_child_alive(recorded) {
            return Ok(OpenUiOutcome {
                tab: opts.tab,
                action: OpenUiAction::FocusedExistingOfflineManager,
            });
        }
    }

    let maybe_pid = launcher.spawn_offline_manager(&opts.ui_bin, &opts.socket_path, opts.tab)?;
    if let Some(pid) = maybe_pid {
        let starttime = read_proc_starttime(pid);
        let _ = write_recorded_child(&mut lock_file, pid, starttime);
    }

    Ok(OpenUiOutcome {
        tab: opts.tab,
        action: OpenUiAction::SpawnedOfflineManager,
    })
}

async fn try_focus_running_surface(
    opts: &OpenUiOptions,
    launcher: &dyn UiProcessLauncher,
    fallback_probe: &dyn OmarchyProbe,
) -> Result<Option<OpenUiOutcome>> {
    let daemon_reply = query_daemon_open_ui(&opts.socket_path, opts.tab).await;

    if let Some(reply) = daemon_reply {
        match reply.handled_by {
            OpenUiTarget::ExistingOfflineManager => {
                return Ok(Some(OpenUiOutcome {
                    tab: opts.tab,
                    action: OpenUiAction::FocusedExistingOfflineManager,
                }));
            }
            OpenUiTarget::OmarchyPanel => {
                match launcher.focus_omarchy_panel(&opts.omarchy_shell_bin, opts.tab) {
                    Ok(()) => {
                        return Ok(Some(OpenUiOutcome {
                            tab: opts.tab,
                            action: OpenUiAction::FocusedOmarchyPanel,
                        }));
                    }
                    Err(_) if reply.omarchy_leased => {
                        // Live Omarchy Service.qml already received our IPC OpenUiRequested event.
                        return Ok(Some(OpenUiOutcome {
                            tab: opts.tab,
                            action: OpenUiAction::FocusedOmarchyPanel,
                        }));
                    }
                    Err(_) => {
                        // Cached probe was stale and no live Omarchy lease exists; fall through
                        // to spawning/focusing the Offline Manager window instead of doing nothing.
                    }
                }
            }
            OpenUiTarget::SpawnNeeded => {}
        }
    } else {
        // Daemon unreachable: run bounded probe on a blocking thread before falling back.
        let probe_res = fallback_probe.probe();
        if probe_res.shell_alive
            && probe_res.plugin_enabled == Some(true)
            && launcher
                .focus_omarchy_panel(&opts.omarchy_shell_bin, opts.tab)
                .is_ok()
        {
            return Ok(Some(OpenUiOutcome {
                tab: opts.tab,
                action: OpenUiAction::FocusedOmarchyPanel,
            }));
        }
    }

    Ok(None)
}

async fn query_daemon_open_ui(socket_path: &Path, tab: UiTab) -> Option<OpenUiResult> {
    let mut client = AsyncIpcClient::connect_with_timeout(socket_path, OPEN_UI_IPC_TIMEOUT)
        .await
        .ok()?;
    client
        .request_typed(IpcRequest::OpenUi(OpenUiParams { tab }))
        .await
        .ok()
}

fn acquire_blocking_ui_coord_lock(path: &Path) -> Result<File> {
    if let Some(parent) = path.parent() {
        ensure_private_runtime_dir(parent)?;
    }
    let mut opts = OpenOptions::new();
    opts.create(true).read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let file = opts.open(path).map_err(|source| CliError::Io {
        path: Some(path.to_path_buf()),
        source,
    })?;
    #[cfg(unix)]
    {
        use rustix::fs::{flock, FlockOperation};
        flock(&file, FlockOperation::LockExclusive).map_err(|err| CliError::Io {
            path: Some(path.to_path_buf()),
            source: std::io::Error::from_raw_os_error(err.raw_os_error()),
        })?;
    }
    Ok(file)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct RecordedChild {
    pid: u32,
    starttime: Option<u64>,
}

fn read_recorded_child(file: &mut File) -> Option<RecordedChild> {
    file.seek(SeekFrom::Start(0)).ok()?;
    let mut content = String::new();
    file.read_to_string(&mut content).ok()?;
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut parts = trimmed.split(':');
    let pid: u32 = parts.next()?.parse().ok()?;
    let starttime = parts.next().and_then(|s| s.parse::<u64>().ok());
    Some(RecordedChild { pid, starttime })
}

fn write_recorded_child(file: &mut File, pid: u32, starttime: Option<u64>) -> std::io::Result<()> {
    file.set_len(0)?;
    file.seek(SeekFrom::Start(0))?;
    match starttime {
        Some(st) => writeln!(file, "{pid}:{st}")?,
        None => writeln!(file, "{pid}")?,
    }
    file.sync_all()
}

/// Reads the kernel process start time (field 22 of `/proc/<pid>/stat`) on Linux
/// to prevent PID-reuse false positives. Returns `None` on non-Linux or if unreadable.
fn read_proc_starttime(pid: u32) -> Option<u64> {
    #[cfg(target_os = "linux")]
    {
        let raw = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        parse_proc_stat_state_and_starttime(&raw).map(|(_, st)| st)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = pid;
        None
    }
}

#[cfg(target_os = "linux")]
fn parse_proc_stat_state_and_starttime(stat_line: &str) -> Option<(char, u64)> {
    // Field 2 (`comm`) is wrapped in parentheses and may contain spaces or ')';
    // find the LAST ')' to locate field 3 (`state`) safely.
    let close_paren = stat_line.rfind(')')?;
    let after = stat_line.get(close_paren + 2..)?;
    let mut fields = after.split_whitespace();
    let state = fields.next()?.chars().next()?;
    // Field 3 is index 0 here; field 22 (`starttime`) is index 19 (22 - 3).
    let starttime_str = fields.nth(18)?;
    let starttime = starttime_str.parse::<u64>().ok()?;
    Some((state, starttime))
}

fn is_recorded_child_alive(recorded: RecordedChild) -> bool {
    #[cfg(target_os = "linux")]
    {
        let Ok(raw) = fs::read_to_string(format!("/proc/{}/stat", recorded.pid)) else {
            return false;
        };
        let Some((state, starttime)) = parse_proc_stat_state_and_starttime(&raw) else {
            return false;
        };
        if state == 'Z' || state == 'X' {
            return false;
        }
        if let Some(expected_st) = recorded.starttime {
            return starttime == expected_st;
        }
        true
    }
    #[cfg(all(unix, not(target_os = "linux")))]
    {
        let Ok(raw_pid) = i32::try_from(recorded.pid) else {
            return false;
        };
        let Some(pid) = rustix::process::Pid::from_raw(raw_pid) else {
            return false;
        };
        rustix::process::test_kill_process(pid).is_ok()
    }
    #[cfg(not(unix))]
    {
        let _ = recorded;
        false
    }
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
        fail_omarchy: bool,
        spawned_pid: Option<u32>,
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
            if self.fail_omarchy {
                return Err(CliError::UiLaunchFailed("omarchy-shell failed".to_string()));
            }
            Ok(())
        }

        fn spawn_offline_manager(
            &self,
            _bin: &Path,
            _sock: &Path,
            tab: UiTab,
        ) -> Result<Option<u32>> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("spawn:{}", tab.as_str()));
            Ok(self.spawned_pid)
        }
    }

    struct StubProbe(OmarchyProbeResult);
    impl OmarchyProbe for StubProbe {
        fn probe(&self) -> OmarchyProbeResult {
            self.0
        }
    }

    struct FixedOpenUiHandler {
        target: OpenUiTarget,
        omarchy_leased: bool,
    }
    impl IpcHandler for FixedOpenUiHandler {
        fn handle_request<'a>(
            &'a self,
            _ctx: RequestContext,
            request: IpcRequest,
        ) -> Pin<
            Box<dyn Future<Output = std::result::Result<serde_json::Value, IpcError>> + Send + 'a>,
        > {
            let target = self.target;
            let leased = self.omarchy_leased;
            Box::pin(async move {
                match request {
                    IpcRequest::OpenUi(p) => Ok(serde_json::to_value(OpenUiResult {
                        handled_by: target,
                        tab: p.tab,
                        omarchy_active: target == OpenUiTarget::OmarchyPanel,
                        omarchy_leased: leased,
                    })?),
                    _ => Err(IpcError::InvalidRequest("unexpected".to_string())),
                }
            })
        }
    }

    #[tokio::test]
    async fn open_ui_focuses_omarchy_falls_back_on_stale_probe_and_prevents_double_spawn() {
        let tmp = tempfile::tempdir().unwrap();
        let sock = tmp.path().join("outpost-drive").join("ipc.sock");
        let probe = StubProbe(OmarchyProbeResult::default());
        let opts = OpenUiOptions::new(UiTab::Conflicts, sock.clone(), None, None);

        // 1. Daemon reports OmarchyPanel active -> focuses Omarchy, does not spawn UI.
        let launcher = RecordingLauncher::default();
        let srv = IpcServer::start(
            &sock,
            Arc::new(FixedOpenUiHandler {
                target: OpenUiTarget::OmarchyPanel,
                omarchy_leased: true,
            }),
            IpcServerConfig::default(),
        )
        .unwrap();
        let out = execute_open_ui(&opts, &launcher, &probe).await.unwrap();
        assert_eq!(out.action, OpenUiAction::FocusedOmarchyPanel);
        assert_eq!(launcher.calls(), vec!["omarchy:conflicts"]);
        srv.shutdown().await;

        // 2. Stale Omarchy probe (not leased) where omarchy-shell fails -> falls back to spawning UI!
        let fallback_launcher = RecordingLauncher {
            calls: Mutex::new(Vec::new()),
            fail_omarchy: true,
            spawned_pid: None,
        };
        let srv_stale = IpcServer::start(
            &sock,
            Arc::new(FixedOpenUiHandler {
                target: OpenUiTarget::OmarchyPanel,
                omarchy_leased: false,
            }),
            IpcServerConfig::default(),
        )
        .unwrap();
        let out_fallback = execute_open_ui(&opts, &fallback_launcher, &probe)
            .await
            .unwrap();
        assert_eq!(out_fallback.action, OpenUiAction::SpawnedOfflineManager);
        assert_eq!(
            fallback_launcher.calls(),
            vec!["omarchy:conflicts", "spawn:conflicts"]
        );
        srv_stale.shutdown().await;

        // 3. Double-click with real live child process -> spawns ONCE, second call sees live child
        //    even BEFORE child registers an IPC lease!
        let mut live_child = Command::new("sleep")
            .arg("30")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let child_pid = live_child.id();

        let double_click_launcher = RecordingLauncher {
            calls: Mutex::new(Vec::new()),
            fail_omarchy: false,
            spawned_pid: Some(child_pid),
        };
        let srv3 = IpcServer::start(
            &sock,
            Arc::new(FixedOpenUiHandler {
                target: OpenUiTarget::SpawnNeeded,
                omarchy_leased: false,
            }),
            IpcServerConfig::default(),
        )
        .unwrap();

        let out_first = execute_open_ui(&opts, &double_click_launcher, &probe)
            .await
            .unwrap();
        assert_eq!(out_first.action, OpenUiAction::SpawnedOfflineManager);

        // Immediate second click while child is running (no lease yet) MUST NOT spawn again!
        let out_second = execute_open_ui(&opts, &double_click_launcher, &probe)
            .await
            .unwrap();
        assert_eq!(
            out_second.action,
            OpenUiAction::FocusedExistingOfflineManager
        );
        assert_eq!(double_click_launcher.calls(), vec!["spawn:conflicts"]);

        // Once the child exits, a new click cleanly spawns a fresh window.
        let _ = live_child.kill();
        let _ = live_child.wait();
        let out_after_exit = execute_open_ui(&opts, &double_click_launcher, &probe)
            .await
            .unwrap();
        assert_eq!(out_after_exit.action, OpenUiAction::SpawnedOfflineManager);
        assert_eq!(
            double_click_launcher.calls(),
            vec!["spawn:conflicts", "spawn:conflicts"]
        );

        srv3.shutdown().await;
    }
}

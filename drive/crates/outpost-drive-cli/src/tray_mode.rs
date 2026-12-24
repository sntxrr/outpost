//! Live Omarchy tray suppression (`tray_mode.rs`, Ticket #1295 / ADR-0039).
//!
//! Honors `tray.mode = auto | always | never` and `OUTPOST_DRIVE_TRAY` env override.
//! In `auto` mode, evaluates four live signals:
//! 1. `omarchy-shell` liveness (bounded subprocess timeout; never blocks mount/READY or IPC)
//! 2. `omarchy-shell listPlugins` showing `com.tumbleweedlabs.outpost-drive` `enabled: true`
//! 3. Live kernel `inotify` watch of `~/.config/omarchy/shell.json` (inode-aware, EINTR-safe)
//! 4. Active IPC plugin liveness lease (`lease_plugin` with monotonic TTL + disconnect revocation)
//!
//! Automatically keeps the generic SNI tray off whenever the Omarchy plugin is active
//! and re-enables it immediately if the plugin is disabled, unloaded, or its lease expires.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use outpost_drive_ipc::{PluginLeaseRegistry, TrayModeName, TrayModeSnapshot};
use tokio::sync::{watch, Notify};
use tokio_util::sync::CancellationToken;

/// Canonical Omarchy plugin ID for Outpost Drive.
pub const OMARCHY_PLUGIN_ID: &str = "com.tumbleweedlabs.outpost-drive";

/// Environment variable overriding `config.toml` `[tray].mode`.
pub const ENV_TRAY_MODE: &str = "OUTPOST_DRIVE_TRAY";

/// Default binary name for Omarchy's Quickshell controller.
pub const DEFAULT_OMARCHY_SHELL_BIN: &str = "omarchy-shell";

/// Maximum time allowed for `omarchy-shell listPlugins` before killing the child.
pub const DEFAULT_OMARCHY_PROBE_TIMEOUT: Duration = Duration::from_secs(2);

/// Follow-up re-probe delay when `shell.json` flips to disabled while `listPlugins`
/// has not yet finished unloading the plugin.
const DISABLING_REPROBE_DELAY: Duration = Duration::from_millis(500);

/// Parses a `tray.mode` string (`auto` | `always` | `never`, case-insensitive).
pub fn parse_tray_mode(raw: &str) -> Option<TrayModeName> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "auto" => Some(TrayModeName::Auto),
        "always" => Some(TrayModeName::Always),
        "never" => Some(TrayModeName::Never),
        _ => None,
    }
}

/// Resolves effective configured tray mode with precedence:
/// CLI flag > `OUTPOST_DRIVE_TRAY` env var > `config.toml` `[tray].mode` > `Auto`.
pub fn resolve_configured_tray_mode(
    cli_override: Option<TrayModeName>,
    env_value: Option<&str>,
    config_mode: TrayModeName,
) -> TrayModeName {
    if let Some(cli) = cli_override {
        return cli;
    }
    if let Some(raw) = env_value.filter(|s| !s.trim().is_empty()) {
        if let Some(parsed) = parse_tray_mode(raw) {
            return parsed;
        }
    }
    config_mode
}

/// Result of probing `omarchy-shell` liveness and `listPlugins`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct OmarchyProbeResult {
    /// `true` when `omarchy-shell` is currently running and responsive.
    pub shell_alive: bool,
    /// `Some(true)` if `listPlugins` reports `com.tumbleweedlabs.outpost-drive` enabled,
    /// `Some(false)` if reported disabled/absent in a live listing, `None` if unavailable.
    pub plugin_enabled: Option<bool>,
}

/// Injectable probe seam for querying `omarchy-shell` liveness and `listPlugins`.
pub trait OmarchyProbe: Send + Sync {
    fn probe(&self) -> OmarchyProbeResult;
}

/// Default probe executing `omarchy-shell listPlugins` with argv arrays (never a shell)
/// and a strict timeout that kills a hung child process.
#[derive(Debug, Clone)]
pub struct CommandOmarchyProbe {
    bin: PathBuf,
    plugin_id: String,
    timeout: Duration,
}

impl CommandOmarchyProbe {
    /// Creates a probe invoking `bin` (defaults to `"omarchy-shell"` on `PATH`).
    pub fn new(bin: impl Into<PathBuf>) -> Self {
        Self {
            bin: bin.into(),
            plugin_id: OMARCHY_PLUGIN_ID.to_string(),
            timeout: DEFAULT_OMARCHY_PROBE_TIMEOUT,
        }
    }

    /// Overrides the subprocess timeout (useful for tests).
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }
}

impl Default for CommandOmarchyProbe {
    fn default() -> Self {
        Self::new(DEFAULT_OMARCHY_SHELL_BIN)
    }
}

impl OmarchyProbe for CommandOmarchyProbe {
    fn probe(&self) -> OmarchyProbeResult {
        let mut child = match Command::new(&self.bin)
            .arg("listPlugins")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
        {
            Ok(c) => c,
            Err(_) => return OmarchyProbeResult::default(),
        };

        // Drain stdout in a tiny bounded helper thread so the child cannot deadlock on a
        // full pipe buffer while we enforce the timeout.
        let stdout_pipe = child.stdout.take();
        let reader_handle = std::thread::spawn(move || {
            use std::io::Read;
            let mut buf = Vec::new();
            if let Some(mut pipe) = stdout_pipe {
                let mut limited = pipe.by_ref().take(512 * 1024);
                let _ = limited.read_to_end(&mut buf);
            }
            buf
        });

        let deadline = Instant::now() + self.timeout;
        let status = loop {
            match child.try_wait() {
                Ok(Some(st)) => break Some(st),
                Ok(None) => {
                    let now = Instant::now();
                    if now >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        break None;
                    }
                    let step = deadline
                        .saturating_duration_since(now)
                        .min(Duration::from_millis(20));
                    std::thread::sleep(step);
                }
                Err(_) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
            }
        };

        let Some(status) = status else {
            // Do NOT join `reader_handle` on timeout: a grandchild process spawned by
            // `omarchy-shell` may still hold the stdout pipe open after `child.kill()`.
            drop(reader_handle);
            return OmarchyProbeResult::default();
        };
        if !status.success() {
            drop(reader_handle);
            return OmarchyProbeResult::default();
        }
        let raw_bytes = reader_handle.join().unwrap_or_default();
        let stdout = String::from_utf8_lossy(&raw_bytes);
        let enabled = parse_list_plugins_output(&stdout, &self.plugin_id);
        OmarchyProbeResult {
            shell_alive: true,
            plugin_enabled: enabled,
        }
    }
}

/// Parses `omarchy-shell listPlugins` output (JSON array, JSON object with `plugins`
/// array/map, or plain text lines) to determine whether `plugin_id` is enabled.
pub fn parse_list_plugins_output(raw: &str, plugin_id: &str) -> Option<bool> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Some(false);
    }
    if let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) {
        return extract_plugin_enabled_from_json(&val, plugin_id).or(Some(false));
    }
    for line in trimmed.lines() {
        if line.contains(plugin_id) {
            let lower = line.to_ascii_lowercase();
            if lower.contains("disabled")
                || lower.contains("enabled=false")
                || lower.contains("enabled: false")
            {
                return Some(false);
            }
            if lower.contains("enabled") || lower.contains("active") {
                return Some(true);
            }
        }
    }
    Some(false)
}

/// Reads and parses `~/.config/omarchy/shell.json` to see whether `plugin_id` is
/// explicitly enabled (`Some(true)`) or disabled (`Some(false)`).
/// Returns `None` if the file does not exist, cannot be parsed, or does not mention `plugin_id`.
pub fn read_shell_json_plugin_enabled(path: &Path, plugin_id: &str) -> Option<bool> {
    let raw = fs::read_to_string(path).ok()?;
    let val: serde_json::Value = serde_json::from_str(&raw).ok()?;
    extract_plugin_enabled_from_json(&val, plugin_id)
}

fn extract_plugin_enabled_from_json(val: &serde_json::Value, plugin_id: &str) -> Option<bool> {
    if let Some(arr) = val.as_array() {
        for item in arr {
            if let Some(enabled) = match_plugin_entry(item, plugin_id) {
                return Some(enabled);
            }
        }
        return None;
    }

    let obj = val.as_object()?;

    if let Some(plugins) = obj.get("plugins") {
        if let Some(arr) = plugins.as_array() {
            for item in arr {
                if let Some(enabled) = match_plugin_entry(item, plugin_id) {
                    return Some(enabled);
                }
            }
        } else if let Some(map) = plugins.as_object() {
            if let Some(entry) = map.get(plugin_id) {
                if let Some(b) = entry.as_bool() {
                    return Some(b);
                }
                if let Some(b) = entry.get("enabled").and_then(|v| v.as_bool()) {
                    return Some(b);
                }
            }
            if let Some(enabled_list) = map.get("enabled").and_then(|v| v.as_array()) {
                if enabled_list.iter().any(|v| v.as_str() == Some(plugin_id)) {
                    return Some(true);
                }
            }
            if let Some(disabled_list) = map.get("disabled").and_then(|v| v.as_array()) {
                if disabled_list.iter().any(|v| v.as_str() == Some(plugin_id)) {
                    return Some(false);
                }
            }
        }
    }

    if let Some(disabled) = obj.get("disabledPlugins").and_then(|v| v.as_array()) {
        if disabled.iter().any(|v| v.as_str() == Some(plugin_id)) {
            return Some(false);
        }
    }
    if let Some(enabled) = obj.get("enabledPlugins").and_then(|v| v.as_array()) {
        if enabled.iter().any(|v| v.as_str() == Some(plugin_id)) {
            return Some(true);
        }
    }

    None
}

fn match_plugin_entry(item: &serde_json::Value, plugin_id: &str) -> Option<bool> {
    if let Some(s) = item.as_str() {
        return (s == plugin_id).then_some(true);
    }
    let obj = item.as_object()?;
    let id = obj
        .get("id")
        .or_else(|| obj.get("pluginId"))
        .and_then(|v| v.as_str())?;
    if id != plugin_id {
        return None;
    }
    Some(obj.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true))
}

/// Pure decision function computing [`TrayModeSnapshot`] from all four signals.
pub fn evaluate_tray_mode(
    configured_mode: TrayModeName,
    probe: OmarchyProbeResult,
    shell_json_enabled: Option<bool>,
    leased_plugins: Vec<String>,
) -> TrayModeSnapshot {
    let has_active_omarchy_lease = leased_plugins.iter().any(|id| id == OMARCHY_PLUGIN_ID);

    // When ~/.config/omarchy/shell.json explicitly disables our plugin:
    // - If no active IPC lease exists, treat Omarchy as inactive immediately even if
    //   `listPlugins` has not yet reflected the unload.
    // - If a lease still exists but `listPlugins` confirms disabled/unloaded, also
    //   re-enable the generic tray immediately without waiting for TTL expiry.
    let explicitly_disabled = shell_json_enabled == Some(false)
        && (!has_active_omarchy_lease || probe.plugin_enabled != Some(true));

    let omarchy_active = if explicitly_disabled {
        false
    } else {
        has_active_omarchy_lease || (probe.shell_alive && probe.plugin_enabled == Some(true))
    };

    let effective_show_generic_tray = match configured_mode {
        TrayModeName::Always => true,
        TrayModeName::Never => false,
        TrayModeName::Auto => !omarchy_active,
    };

    TrayModeSnapshot {
        configured_mode,
        effective_show_generic_tray,
        omarchy_active,
        omarchy_shell_alive: probe.shell_alive,
        omarchy_list_plugins_enabled: probe.plugin_enabled,
        omarchy_shell_json_enabled: shell_json_enabled,
        leased_plugins,
    }
}

struct TrayModeMutableState {
    configured_mode: TrayModeName,
    last_probe: OmarchyProbeResult,
    probe_generation: u64,
}

/// Live reactive controller tracking `tray.mode`, `omarchy-shell` probes,
/// `inotify` updates on `~/.config/omarchy/shell.json`, and IPC plugin leases.
pub struct TrayModeController {
    state: Mutex<TrayModeMutableState>,
    shell_json_path: Option<PathBuf>,
    probe: Arc<dyn OmarchyProbe>,
    leases: PluginLeaseRegistry,
    snapshot_tx: watch::Sender<TrayModeSnapshot>,
    initial_probe_done_tx: watch::Sender<bool>,
    refresh_notify: Arc<Notify>,
}

impl TrayModeController {
    /// Creates a controller WITHOUT executing any blocking subprocess probe on the
    /// calling thread (so daemon startup/mount/`READY=1` can never be stalled by a
    /// hung `omarchy-shell`). Call [`Self::spawn_watcher`] to perform the initial
    /// async probe and react to live changes, or [`Self::refresh_with_probe`] in tests.
    pub fn new(
        configured_mode: TrayModeName,
        shell_json_path: Option<PathBuf>,
        probe: Arc<dyn OmarchyProbe>,
        leases: PluginLeaseRegistry,
    ) -> Arc<Self> {
        let shell_json_enabled = shell_json_path
            .as_deref()
            .and_then(|p| read_shell_json_plugin_enabled(p, OMARCHY_PLUGIN_ID));
        let initial = evaluate_tray_mode(
            configured_mode,
            OmarchyProbeResult::default(),
            shell_json_enabled,
            leases.active_plugin_ids(),
        );
        let (snapshot_tx, _) = watch::channel(initial);
        let (initial_probe_done_tx, _) = watch::channel(configured_mode != TrayModeName::Auto);
        Arc::new(Self {
            state: Mutex::new(TrayModeMutableState {
                configured_mode,
                last_probe: OmarchyProbeResult::default(),
                probe_generation: 0,
            }),
            shell_json_path,
            probe,
            leases,
            snapshot_tx,
            initial_probe_done_tx,
            refresh_notify: Arc::new(Notify::new()),
        })
    }

    /// Returns the latest computed [`TrayModeSnapshot`].
    pub fn snapshot(&self) -> TrayModeSnapshot {
        self.snapshot_tx.borrow().clone()
    }

    /// Subscribes to live [`TrayModeSnapshot`] changes.
    pub fn subscribe(&self) -> watch::Receiver<TrayModeSnapshot> {
        self.snapshot_tx.subscribe()
    }

    /// Subscribes to completion of the initial asynchronous `omarchy-shell` probe
    /// (already `true` when `tray.mode != auto`). Consumed by `outpost-drive-tray`
    /// so the generic SNI tray never flashes briefly on Omarchy before probe settlement.
    pub fn subscribe_initial_probe(&self) -> watch::Receiver<bool> {
        self.initial_probe_done_tx.subscribe()
    }

    /// Fast, non-blocking refresh using fresh IPC leases + `shell.json` + the last
    /// cached `omarchy-shell` probe (NEVER spawns a subprocess). Safe to invoke on
    /// async IPC handlers and `Drop`.
    pub fn refresh_fast(&self) -> (TrayModeSnapshot, bool) {
        let (configured, last_probe) = {
            let guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
            (guard.configured_mode, guard.last_probe)
        };
        let next = evaluate_with_cached_probe(
            configured,
            last_probe,
            self.shell_json_path.as_deref(),
            &self.leases,
        );
        let changed = self.publish_snapshot(next.clone());
        (next, changed)
    }

    /// Blocking refresh that runs `OmarchyProbe::probe()` (MUST only be called from
    /// a blocking worker thread, never on an async executor thread). Serialized via
    /// monotonic generation so a slower earlier probe never overwrites a newer result.
    pub fn refresh_with_probe(&self) -> (TrayModeSnapshot, bool) {
        let (configured, gen) = {
            let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
            guard.probe_generation = guard.probe_generation.saturating_add(1);
            (guard.configured_mode, guard.probe_generation)
        };

        let probe_res = if configured == TrayModeName::Auto {
            self.probe.probe()
        } else {
            OmarchyProbeResult::default()
        };

        let (effective_configured, effective_probe) = {
            let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
            if gen >= guard.probe_generation {
                guard.last_probe = probe_res;
            }
            (guard.configured_mode, guard.last_probe)
        };

        let next = evaluate_with_cached_probe(
            effective_configured,
            effective_probe,
            self.shell_json_path.as_deref(),
            &self.leases,
        );
        let changed = self.publish_snapshot(next.clone());
        self.initial_probe_done_tx.send_if_modified(|done| {
            if !*done {
                *done = true;
                true
            } else {
                false
            }
        });
        (next, changed)
    }

    fn publish_snapshot(&self, next: TrayModeSnapshot) -> bool {
        self.snapshot_tx.send_if_modified(|cur| {
            if *cur != next {
                *cur = next.clone();
                true
            } else {
                false
            }
        })
    }

    /// Wakes the background watcher loop to re-evaluate asynchronously.
    pub fn notify_change(&self) {
        self.refresh_notify.notify_one();
    }

    /// Updates the configured mode dynamically (non-blocking) and wakes the watcher.
    pub fn set_configured_mode(&self, mode: TrayModeName) -> (TrayModeSnapshot, bool) {
        {
            let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
            guard.configured_mode = mode;
        }
        let res = self.refresh_fast();
        if mode != TrayModeName::Auto {
            self.initial_probe_done_tx.send_if_modified(|done| {
                if !*done {
                    *done = true;
                    true
                } else {
                    false
                }
            });
        }
        self.notify_change();
        res
    }

    /// Spawns the live background watcher monitoring:
    /// - Initial asynchronous `omarchy-shell` probe right after startup
    /// - Kernel `inotify` events on `shell_json_path` and its parent directory (Linux,
    ///   armed synchronously BEFORE `spawn_watcher` returns)
    /// - Monotonic lease expiration deadlines
    /// - Bounded follow-up re-probes when `shell.json` disables our plugin while
    ///   `listPlugins` has not yet finished unloading
    /// - Explicit `notify_change()` signals from IPC lease/disconnect events
    pub fn spawn_watcher(
        self: &Arc<Self>,
        shutdown: CancellationToken,
        on_change: Arc<dyn Fn(TrayModeSnapshot) + Send + Sync>,
    ) -> tokio::task::JoinHandle<()> {
        let ctrl = Arc::clone(self);
        #[cfg(target_os = "linux")]
        let mut inotify_watcher = ctrl
            .shell_json_path
            .as_deref()
            .and_then(LinuxShellJsonWatcher::start);

        tokio::spawn(async move {
            // Perform initial async probe immediately without blocking startup/mount/READY.
            let mut reprobe_retries_left: u8 = 0;
            let mut first_pass = true;

            loop {
                if !first_pass {
                    let lease_wait = ctrl.leases.next_expiry_wait();
                    let reprobe_wait =
                        (reprobe_retries_left > 0).then_some(DISABLING_REPROBE_DELAY);
                    let next_wait = match (lease_wait, reprobe_wait) {
                        (Some(a), Some(b)) => Some(a.min(b)),
                        (Some(a), None) => Some(a),
                        (None, Some(b)) => Some(b),
                        (None, None) => None,
                    };

                    #[cfg(target_os = "linux")]
                    let triggered = wait_for_next_trigger_linux(
                        &shutdown,
                        &ctrl.refresh_notify,
                        &mut inotify_watcher,
                        next_wait,
                    )
                    .await;

                    #[cfg(not(target_os = "linux"))]
                    let triggered =
                        wait_for_next_trigger_generic(&shutdown, &ctrl.refresh_notify, next_wait)
                            .await;

                    if !triggered {
                        break;
                    }
                }
                first_pass = false;

                if shutdown.is_cancelled() {
                    break;
                }

                // Prune expired leases before computing snapshot; run probe on blocking pool
                // raced against shutdown so SIGTERM never waits on a hung omarchy-shell.
                let ctrl_for_blocking = Arc::clone(&ctrl);
                let mut probe_handle =
                    tokio::task::spawn_blocking(move || ctrl_for_blocking.refresh_with_probe());

                let refresh_res = tokio::select! {
                    _ = shutdown.cancelled() => {
                        probe_handle.abort();
                        break;
                    }
                    res = &mut probe_handle => res,
                };

                if let Ok((snap, changed)) = refresh_res {
                    if changed {
                        on_change(snap.clone());
                    }
                    // If shell.json explicitly disabled our plugin while listPlugins still
                    // transiently reports enabled, schedule up to 4 follow-up re-probes.
                    if snap.omarchy_shell_json_enabled == Some(false)
                        && snap.omarchy_list_plugins_enabled == Some(true)
                    {
                        if reprobe_retries_left == 0 {
                            reprobe_retries_left = 4;
                        } else {
                            reprobe_retries_left = reprobe_retries_left.saturating_sub(1);
                        }
                    } else {
                        reprobe_retries_left = 0;
                    }
                }
            }
        })
    }
}

fn evaluate_with_cached_probe(
    configured_mode: TrayModeName,
    last_probe: OmarchyProbeResult,
    shell_json_path: Option<&Path>,
    leases: &PluginLeaseRegistry,
) -> TrayModeSnapshot {
    let leased_plugins = leases.active_plugin_ids();
    let shell_json_enabled =
        shell_json_path.and_then(|p| read_shell_json_plugin_enabled(p, OMARCHY_PLUGIN_ID));
    evaluate_tray_mode(
        configured_mode,
        last_probe,
        shell_json_enabled,
        leased_plugins,
    )
}

#[cfg(not(target_os = "linux"))]
async fn wait_for_next_trigger_generic(
    shutdown: &CancellationToken,
    refresh_notify: &Notify,
    next_wait: Option<Duration>,
) -> bool {
    match next_wait {
        Some(wait) => {
            tokio::select! {
                _ = shutdown.cancelled() => false,
                _ = refresh_notify.notified() => true,
                _ = tokio::time::sleep(wait) => true,
            }
        }
        None => {
            tokio::select! {
                _ = shutdown.cancelled() => false,
                _ = refresh_notify.notified() => true,
            }
        }
    }
}

#[cfg(target_os = "linux")]
async fn wait_for_next_trigger_linux(
    shutdown: &CancellationToken,
    refresh_notify: &Notify,
    watcher: &mut Option<LinuxShellJsonWatcher>,
    next_wait: Option<Duration>,
) -> bool {
    match (watcher.as_mut(), next_wait) {
        (Some(w), Some(wait)) => {
            let alive = tokio::select! {
                _ = shutdown.cancelled() => return false,
                _ = refresh_notify.notified() => return true,
                ok = w.wait_event() => ok,
                _ = tokio::time::sleep(wait) => return true,
            };
            if !alive {
                *watcher = None;
            }
            true
        }
        (Some(w), None) => {
            let alive = tokio::select! {
                _ = shutdown.cancelled() => return false,
                _ = refresh_notify.notified() => return true,
                ok = w.wait_event() => ok,
            };
            if !alive {
                *watcher = None;
            }
            true
        }
        (None, Some(wait)) => {
            tokio::select! {
                _ = shutdown.cancelled() => false,
                _ = refresh_notify.notified() => true,
                _ = tokio::time::sleep(wait) => true,
            }
        }
        (None, None) => {
            tokio::select! {
                _ = shutdown.cancelled() => false,
                _ = refresh_notify.notified() => true,
            }
        }
    }
}

/// Safe Linux `inotify` watcher using `rustix::fs::inotify`, `rustix::pipe::pipe_with`,
/// and `rustix::event::poll` (zero `unsafe`, zero deprecated APIs, zero polling).
///
/// Tracks watched targets by `(dev, ino)` so atomically replaced or symlinked
/// `shell.json` files are always re-watched, retries on `EINTR`, and signals
/// channel closure cleanly so the async loop never busy-spins.
#[cfg(target_os = "linux")]
struct LinuxShellJsonWatcher {
    event_rx: tokio::sync::mpsc::Receiver<()>,
    wake_tx: rustix::fd::OwnedFd,
    _thread: std::thread::JoinHandle<()>,
}

#[cfg(target_os = "linux")]
impl LinuxShellJsonWatcher {
    fn start(shell_json_path: &Path) -> Option<Self> {
        use rustix::event::{poll, PollFd, PollFlags};
        use rustix::fs::inotify::{init, CreateFlags, WatchFlags};
        use rustix::io::read;
        use rustix::pipe::{pipe_with, PipeFlags};

        let inotify_fd = init(CreateFlags::NONBLOCK | CreateFlags::CLOEXEC).ok()?;
        let (wake_rx, wake_tx) = pipe_with(PipeFlags::NONBLOCK | PipeFlags::CLOEXEC).ok()?;
        let (event_tx, event_rx) = tokio::sync::mpsc::channel(4);
        let target_path = shell_json_path.to_path_buf();

        let mask = WatchFlags::CLOSE_WRITE
            | WatchFlags::MODIFY
            | WatchFlags::MOVED_TO
            | WatchFlags::MOVED_FROM
            | WatchFlags::CREATE
            | WatchFlags::DELETE
            | WatchFlags::DELETE_SELF
            | WatchFlags::MOVE_SELF;

        // Arm initial watches synchronously BEFORE spawning the thread so the kernel
        // is guaranteed to observe any filesystem write occurring after start() returns.
        let mut watched_inodes: HashSet<(u64, u64)> = HashSet::new();
        arm_shell_json_watches(&inotify_fd, &target_path, mask, &mut watched_inodes);

        let thread = std::thread::Builder::new()
            .name("outpost-tray-inotify".to_string())
            .spawn(move || {
                let mut buf = [0u8; 4096];
                loop {
                    let mut fds = [
                        PollFd::new(&inotify_fd, PollFlags::IN),
                        PollFd::new(&wake_rx, PollFlags::IN),
                    ];
                    match poll(&mut fds, None) {
                        Ok(_) => {}
                        Err(err) if err == rustix::io::Errno::INTR => continue,
                        Err(_) => break,
                    }
                    if !fds[1].revents().is_empty() {
                        break;
                    }
                    if !fds[0].revents().is_empty() {
                        while read(&inotify_fd, &mut buf).is_ok_and(|n| n > 0) {}
                        arm_shell_json_watches(
                            &inotify_fd,
                            &target_path,
                            mask,
                            &mut watched_inodes,
                        );
                        if event_tx.try_send(()).is_err() && event_tx.is_closed() {
                            break;
                        }
                    }
                }
            })
            .ok()?;

        Some(Self {
            event_rx,
            wake_tx,
            _thread: thread,
        })
    }

    async fn wait_event(&mut self) -> bool {
        self.event_rx.recv().await.is_some()
    }
}

#[cfg(target_os = "linux")]
fn arm_shell_json_watches(
    inotify_fd: &rustix::fd::OwnedFd,
    target_path: &Path,
    mask: rustix::fs::inotify::WatchFlags,
    watched_inodes: &mut HashSet<(u64, u64)>,
) {
    use rustix::fs::inotify::add_watch;
    use std::os::unix::fs::MetadataExt;

    let mut targets = Vec::new();
    if target_path.exists() {
        targets.push(target_path.to_path_buf());
    }
    if let Some(parent) = target_path.parent() {
        if parent.exists() {
            targets.push(parent.to_path_buf());
        } else if let Some(grandparent) = parent.parent() {
            if grandparent.exists() {
                targets.push(grandparent.to_path_buf());
            }
        }
    }
    for target in targets {
        // Follow symlinks via fs::metadata so a replaced/symlinked shell.json gets
        // re-watched whenever its underlying (dev, ino) changes.
        if let Ok(meta) = fs::metadata(&target) {
            let key = (meta.dev(), meta.ino());
            if !watched_inodes.contains(&key) && add_watch(inotify_fd, &target, mask).is_ok() {
                watched_inodes.insert(key);
            }
        }
    }
}

#[cfg(target_os = "linux")]
impl Drop for LinuxShellJsonWatcher {
    fn drop(&mut self) {
        let _ = rustix::io::write(&self.wake_tx, &[1u8]);
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

    use outpost_drive_ipc::LeaseClock;

    struct StaticProbe {
        alive: AtomicBool,
        enabled: Mutex<Option<bool>>,
    }

    impl StaticProbe {
        fn new(alive: bool, enabled: Option<bool>) -> Self {
            Self {
                alive: AtomicBool::new(alive),
                enabled: Mutex::new(enabled),
            }
        }

        fn set(&self, alive: bool, enabled: Option<bool>) {
            self.alive.store(alive, Ordering::SeqCst);
            *self.enabled.lock().unwrap() = enabled;
        }
    }

    impl OmarchyProbe for StaticProbe {
        fn probe(&self) -> OmarchyProbeResult {
            OmarchyProbeResult {
                shell_alive: self.alive.load(Ordering::SeqCst),
                plugin_enabled: *self.enabled.lock().unwrap(),
            }
        }
    }

    struct FakeClock(AtomicU64);
    impl LeaseClock for FakeClock {
        fn now_monotonic(&self) -> Duration {
            Duration::from_secs(self.0.load(Ordering::SeqCst))
        }
        fn now_unix_secs(&self) -> i64 {
            1_700_000_000 + self.0.load(Ordering::SeqCst) as i64
        }
    }

    #[test]
    fn tray_mode_precedence_and_always_never_overrides() {
        assert_eq!(
            resolve_configured_tray_mode(None, Some("always"), TrayModeName::Auto),
            TrayModeName::Always
        );
        assert_eq!(
            resolve_configured_tray_mode(
                Some(TrayModeName::Never),
                Some("always"),
                TrayModeName::Auto
            ),
            TrayModeName::Never
        );
        assert_eq!(
            resolve_configured_tray_mode(None, None, TrayModeName::Never),
            TrayModeName::Never
        );

        let active_probe = OmarchyProbeResult {
            shell_alive: true,
            plugin_enabled: Some(true),
        };
        let always = evaluate_tray_mode(
            TrayModeName::Always,
            active_probe,
            Some(true),
            vec![OMARCHY_PLUGIN_ID.to_string()],
        );
        assert!(always.effective_show_generic_tray);

        let never = evaluate_tray_mode(
            TrayModeName::Never,
            OmarchyProbeResult::default(),
            None,
            Vec::new(),
        );
        assert!(!never.effective_show_generic_tray);
    }

    #[test]
    fn auto_mode_suppresses_when_omarchy_active_and_reappears_when_disabled_or_unloaded() {
        let probe_on = OmarchyProbeResult {
            shell_alive: true,
            plugin_enabled: Some(true),
        };
        let suppressed = evaluate_tray_mode(TrayModeName::Auto, probe_on, Some(true), Vec::new());
        assert!(suppressed.omarchy_active);
        assert!(!suppressed.effective_show_generic_tray);

        // Stale shell.json on GNOME/KDE (omarchy-shell dead, no lease) must NOT hide tray.
        let stale_file = evaluate_tray_mode(
            TrayModeName::Auto,
            OmarchyProbeResult::default(),
            Some(true),
            Vec::new(),
        );
        assert!(!stale_file.omarchy_active);
        assert!(stale_file.effective_show_generic_tray);

        // Active lease suppresses generic tray.
        let leased = evaluate_tray_mode(
            TrayModeName::Auto,
            OmarchyProbeResult::default(),
            None,
            vec![OMARCHY_PLUGIN_ID.to_string()],
        );
        assert!(leased.omarchy_active);
        assert!(!leased.effective_show_generic_tray);

        // shell.json disabled with no active lease IMMEDIATELY re-enables generic tray
        // even if a lagging listPlugins still transiently reports enabled=true.
        let disabled_lagging_probe =
            evaluate_tray_mode(TrayModeName::Auto, probe_on, Some(false), Vec::new());
        assert!(!disabled_lagging_probe.omarchy_active);
        assert!(disabled_lagging_probe.effective_show_generic_tray);

        // Explicitly disabled in shell.json + listPlugins false re-enables immediately
        // even if a stale lease has not timed out yet.
        let disabled = evaluate_tray_mode(
            TrayModeName::Auto,
            OmarchyProbeResult {
                shell_alive: true,
                plugin_enabled: Some(false),
            },
            Some(false),
            vec![OMARCHY_PLUGIN_ID.to_string()],
        );
        assert!(!disabled.omarchy_active);
        assert!(disabled.effective_show_generic_tray);
    }

    #[test]
    fn parses_multiple_omarchy_list_plugins_and_shell_json_shapes() {
        let arr = r#"[{"id":"com.tumbleweedlabs.outpost-drive","enabled":true}]"#;
        assert_eq!(
            parse_list_plugins_output(arr, OMARCHY_PLUGIN_ID),
            Some(true)
        );

        let map = r#"{"plugins":{"com.tumbleweedlabs.outpost-drive":{"enabled":false}}}"#;
        assert_eq!(
            parse_list_plugins_output(map, OMARCHY_PLUGIN_ID),
            Some(false)
        );

        let list = r#"{"enabledPlugins":["com.tumbleweedlabs.outpost-drive"]}"#;
        assert_eq!(
            parse_list_plugins_output(list, OMARCHY_PLUGIN_ID),
            Some(true)
        );

        let absent = r#"[{"id":"org.other.plugin","enabled":true}]"#;
        assert_eq!(
            parse_list_plugins_output(absent, OMARCHY_PLUGIN_ID),
            Some(false)
        );
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn live_inotify_watch_detects_atomic_shell_json_toggle_even_when_list_plugins_lags() {
        let tmp = tempfile::tempdir().unwrap();
        let omarchy_dir = tmp.path().join("omarchy");
        fs::create_dir_all(&omarchy_dir).unwrap();
        let shell_json = omarchy_dir.join("shell.json");
        fs::write(
            &shell_json,
            r#"{"plugins":{"com.tumbleweedlabs.outpost-drive":{"enabled":true}}}"#,
        )
        .unwrap();

        let probe = Arc::new(StaticProbe::new(true, Some(true)));
        let clock = Arc::new(FakeClock(AtomicU64::new(1_000)));
        let leases = PluginLeaseRegistry::new(clock);
        let ctrl = TrayModeController::new(
            TrayModeName::Auto,
            Some(shell_json.clone()),
            probe.clone(),
            leases,
        );
        // Perform initial probe synchronously for test baseline.
        ctrl.refresh_with_probe();
        assert!(!ctrl.snapshot().effective_show_generic_tray);

        let shutdown = CancellationToken::new();
        let mut rx = ctrl.subscribe();
        let watcher_task = ctrl.spawn_watcher(shutdown.clone(), Arc::new(|_| {}));

        // Simulate user disabling plugin in shell.json BEFORE listPlugins catches up!
        // Note: probe STILL reports enabled=true here (M12 regression test).
        let tmp_file = omarchy_dir.join("shell.json.tmp");
        fs::write(
            &tmp_file,
            r#"{"plugins":{"com.tumbleweedlabs.outpost-drive":{"enabled":false}}}"#,
        )
        .unwrap();
        fs::rename(&tmp_file, &shell_json).unwrap();

        tokio::time::timeout(Duration::from_secs(3), rx.changed())
            .await
            .expect("inotify watcher must wake immediately on shell.json rename")
            .unwrap();

        let updated = rx.borrow().clone();
        assert!(!updated.omarchy_active);
        assert!(updated.effective_show_generic_tray);
        assert_eq!(updated.omarchy_shell_json_enabled, Some(false));

        // Also verify re-enabling after inode replacement still triggers inotify!
        probe.set(true, Some(true));
        let tmp_file2 = omarchy_dir.join("shell.json.tmp2");
        fs::write(
            &tmp_file2,
            r#"{"plugins":{"com.tumbleweedlabs.outpost-drive":{"enabled":true}}}"#,
        )
        .unwrap();
        fs::rename(&tmp_file2, &shell_json).unwrap();

        tokio::time::timeout(Duration::from_secs(3), rx.changed())
            .await
            .expect("inotify watcher must continue watching after inode replacement")
            .unwrap();
        assert!(rx.borrow().omarchy_active);
        assert!(!rx.borrow().effective_show_generic_tray);

        shutdown.cancel();
        let _ = watcher_task.await;
    }

    #[cfg(unix)]
    #[test]
    fn command_probe_kills_hung_omarchy_shell_within_timeout() {
        let probe = CommandOmarchyProbe::new("sleep").with_timeout(Duration::from_millis(80));
        // Passing "listPlugins" to `sleep` exits quickly with error; use a real hung script.
        let tmp = tempfile::tempdir().unwrap();
        let script = tmp.path().join("fake-omarchy-shell");
        fs::write(&script, "#!/bin/sh\nsleep 30\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        let _ = probe;
        let hung_probe = CommandOmarchyProbe::new(&script).with_timeout(Duration::from_millis(120));
        let start = Instant::now();
        let res = hung_probe.probe();
        assert!(!res.shell_alive);
        assert!(
            start.elapsed() < Duration::from_secs(2),
            "hung omarchy-shell must be killed quickly"
        );
    }
}

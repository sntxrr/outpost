//! Live Omarchy tray suppression (`tray_mode.rs`, Ticket #1295 / ADR-0039).
//!
//! Honors `tray.mode = auto | always | never` and `OUTPOST_DRIVE_TRAY` env override.
//! In `auto` mode, evaluates four live signals:
//! 1. `omarchy-shell` liveness
//! 2. `omarchy-shell listPlugins` showing `com.tumbleweedlabs.outpost-drive` `enabled: true`
//! 3. Live kernel `inotify` watch of `~/.config/omarchy/shell.json` (injectable path)
//! 4. Active IPC plugin liveness lease (`lease_plugin` with TTL + disconnect revocation)
//!
//! Automatically keeps the generic SNI tray off whenever the Omarchy plugin is active
//! and re-enables it immediately if the plugin is disabled, unloaded, or its lease expires.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use outpost_drive_ipc::{PluginLeaseRegistry, TrayModeName, TrayModeSnapshot};
use tokio::sync::{watch, Notify};
use tokio_util::sync::CancellationToken;

/// Canonical Omarchy plugin ID for Outpost Drive.
pub const OMARCHY_PLUGIN_ID: &str = "com.tumbleweedlabs.outpost-drive";

/// Environment variable overriding `config.toml` `[tray].mode`.
pub const ENV_TRAY_MODE: &str = "OUTPOST_DRIVE_TRAY";

/// Default binary name for Omarchy's Quickshell controller.
pub const DEFAULT_OMARCHY_SHELL_BIN: &str = "omarchy-shell";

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

/// Default probe executing the `omarchy-shell` binary with argv arrays (never a shell).
#[derive(Debug, Clone)]
pub struct CommandOmarchyProbe {
    bin: PathBuf,
    plugin_id: String,
}

impl CommandOmarchyProbe {
    /// Creates a probe invoking `bin` (defaults to `"omarchy-shell"` on `PATH`).
    pub fn new(bin: impl Into<PathBuf>) -> Self {
        Self {
            bin: bin.into(),
            plugin_id: OMARCHY_PLUGIN_ID.to_string(),
        }
    }
}

impl Default for CommandOmarchyProbe {
    fn default() -> Self {
        Self::new(DEFAULT_OMARCHY_SHELL_BIN)
    }
}

impl OmarchyProbe for CommandOmarchyProbe {
    fn probe(&self) -> OmarchyProbeResult {
        let output = match Command::new(&self.bin).arg("listPlugins").output() {
            Ok(out) => out,
            Err(_) => return OmarchyProbeResult::default(),
        };
        if !output.status.success() {
            return OmarchyProbeResult::default();
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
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
    // Fallback for human-readable line output such as:
    // "com.tumbleweedlabs.outpost-drive  enabled" or "com.tumbleweedlabs.outpost-drive: disabled"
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
    // 1. Direct array of plugin descriptors: [{ "id": "...", "enabled": true }]
    if let Some(arr) = val.as_array() {
        for item in arr {
            if let Some(enabled) = match_plugin_entry(item, plugin_id) {
                return Some(enabled);
            }
        }
        return None;
    }

    let obj = val.as_object()?;

    // 2. `plugins` field (either map { "<id>": { "enabled": bool } | bool } or array)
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

    // 3. Explicit `disabledPlugins` / `enabledPlugins` string arrays.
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

    // If shell.json explicitly disabled the plugin and listPlugins does not report
    // it enabled, immediately treat Omarchy as inactive even before a lease TTL expires.
    let explicitly_disabled_in_config =
        shell_json_enabled == Some(false) && probe.plugin_enabled != Some(true);

    let omarchy_active = if explicitly_disabled_in_config {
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

/// Live reactive controller tracking `tray.mode`, `omarchy-shell` probes,
/// `inotify` updates on `~/.config/omarchy/shell.json`, and IPC plugin leases.
pub struct TrayModeController {
    configured_mode: Mutex<TrayModeName>,
    shell_json_path: Option<PathBuf>,
    probe: Arc<dyn OmarchyProbe>,
    leases: PluginLeaseRegistry,
    snapshot_tx: watch::Sender<TrayModeSnapshot>,
    refresh_notify: Arc<Notify>,
}

impl TrayModeController {
    /// Creates a controller and computes the initial [`TrayModeSnapshot`].
    pub fn new(
        configured_mode: TrayModeName,
        shell_json_path: Option<PathBuf>,
        probe: Arc<dyn OmarchyProbe>,
        leases: PluginLeaseRegistry,
    ) -> Arc<Self> {
        let initial = compute_snapshot(
            configured_mode,
            shell_json_path.as_deref(),
            probe.as_ref(),
            &leases,
        );
        let (snapshot_tx, _) = watch::channel(initial);
        Arc::new(Self {
            configured_mode: Mutex::new(configured_mode),
            shell_json_path,
            probe,
            leases,
            snapshot_tx,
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

    /// Re-evaluates all signals immediately, updating the watch channel if changed.
    /// Returns `(new_snapshot, changed)`.
    pub fn refresh_now(&self) -> (TrayModeSnapshot, bool) {
        let configured = *self
            .configured_mode
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let next = compute_snapshot(
            configured,
            self.shell_json_path.as_deref(),
            self.probe.as_ref(),
            &self.leases,
        );
        let changed = self.snapshot_tx.send_if_modified(|cur| {
            if *cur != next {
                *cur = next.clone();
                true
            } else {
                false
            }
        });
        (next, changed)
    }

    /// Wakes the background watcher loop to re-evaluate (e.g. after lease change).
    pub fn notify_change(&self) {
        self.refresh_notify.notify_one();
    }

    /// Updates the configured mode dynamically (e.g. preferences update).
    pub fn set_configured_mode(&self, mode: TrayModeName) -> (TrayModeSnapshot, bool) {
        {
            let mut guard = self
                .configured_mode
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            *guard = mode;
        }
        self.refresh_now()
    }

    /// Spawns the live background watcher monitoring:
    /// - Kernel `inotify` events on `shell_json_path` and its parent directory (Linux)
    /// - Lease expiration deadlines (waking strictly at the soonest lease expiry)
    /// - Explicit `notify_change()` signals from IPC lease/disconnect events
    pub fn spawn_watcher(
        self: &Arc<Self>,
        shutdown: CancellationToken,
        on_change: Arc<dyn Fn(TrayModeSnapshot) + Send + Sync>,
    ) -> tokio::task::JoinHandle<()> {
        let ctrl = Arc::clone(self);
        // Arm inotify watches synchronously BEFORE returning so no filesystem edits
        // happening right after spawn_watcher() returns can ever be missed.
        #[cfg(target_os = "linux")]
        let mut inotify_watcher = ctrl
            .shell_json_path
            .as_deref()
            .and_then(LinuxShellJsonWatcher::start);

        tokio::spawn(async move {
            loop {
                // Compute next lease expiry sleep duration (only if a lease exists).
                let next_expiry_wait = ctrl.leases.next_expiry_unix().map(|exp| {
                    let now = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_secs() as i64)
                        .unwrap_or(0);
                    let delta = (exp - now).max(0) as u64;
                    Duration::from_secs(delta.saturating_add(1))
                });

                #[cfg(target_os = "linux")]
                let triggered = wait_for_next_trigger_linux(
                    &shutdown,
                    &ctrl.refresh_notify,
                    inotify_watcher.as_mut(),
                    next_expiry_wait,
                )
                .await;

                #[cfg(not(target_os = "linux"))]
                let triggered = wait_for_next_trigger_generic(
                    &shutdown,
                    &ctrl.refresh_notify,
                    next_expiry_wait,
                )
                .await;

                if !triggered {
                    break;
                }

                // Re-arm inotify watches if the parent directory was created/recreated.
                #[cfg(target_os = "linux")]
                if let Some(ref path) = ctrl.shell_json_path {
                    if let Some(ref mut w) = inotify_watcher {
                        w.refresh_watches(path);
                    } else {
                        inotify_watcher = LinuxShellJsonWatcher::start(path);
                    }
                }

                let ctrl_for_blocking = Arc::clone(&ctrl);
                if let Ok((snap, changed)) =
                    tokio::task::spawn_blocking(move || ctrl_for_blocking.refresh_now()).await
                {
                    if changed {
                        on_change(snap);
                    }
                }
            }
        })
    }
}

fn compute_snapshot(
    configured_mode: TrayModeName,
    shell_json_path: Option<&Path>,
    probe: &dyn OmarchyProbe,
    leases: &PluginLeaseRegistry,
) -> TrayModeSnapshot {
    let leased_plugins = leases.active_plugin_ids();
    let shell_json_enabled =
        shell_json_path.and_then(|p| read_shell_json_plugin_enabled(p, OMARCHY_PLUGIN_ID));
    let probe_res = if configured_mode == TrayModeName::Auto {
        probe.probe()
    } else {
        OmarchyProbeResult::default()
    };
    evaluate_tray_mode(
        configured_mode,
        probe_res,
        shell_json_enabled,
        leased_plugins,
    )
}

#[cfg(not(target_os = "linux"))]
async fn wait_for_next_trigger_generic(
    shutdown: &CancellationToken,
    refresh_notify: &Notify,
    next_expiry_wait: Option<Duration>,
) -> bool {
    match next_expiry_wait {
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
    watcher: Option<&mut LinuxShellJsonWatcher>,
    next_expiry_wait: Option<Duration>,
) -> bool {
    match (watcher, next_expiry_wait) {
        (Some(w), Some(wait)) => {
            tokio::select! {
                _ = shutdown.cancelled() => false,
                _ = refresh_notify.notified() => true,
                _ = w.wait_event() => true,
                _ = tokio::time::sleep(wait) => true,
            }
        }
        (Some(w), None) => {
            tokio::select! {
                _ = shutdown.cancelled() => false,
                _ = refresh_notify.notified() => true,
                _ = w.wait_event() => true,
            }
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
/// Watches `shell.json`, its immediate parent (`~/.config/omarchy`), and grandparent
/// (`~/.config`) so atomic writes (`rename` over `shell.json`) or delayed directory
/// creation trigger immediate wakeups, and dropping cleanly wakes `poll(2)` via pipe.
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
        let mut watched_paths: Vec<PathBuf> = Vec::new();
        arm_shell_json_watches(&inotify_fd, &target_path, mask, &mut watched_paths);

        let thread = std::thread::Builder::new()
            .name("outpost-tray-inotify".to_string())
            .spawn(move || {
                let mut buf = [0u8; 4096];
                loop {
                    let mut fds = [
                        PollFd::new(&inotify_fd, PollFlags::IN),
                        PollFd::new(&wake_rx, PollFlags::IN),
                    ];
                    if poll(&mut fds, None).is_err() {
                        break;
                    }
                    if !fds[1].revents().is_empty() {
                        break;
                    }
                    if !fds[0].revents().is_empty() {
                        while read(&inotify_fd, &mut buf).is_ok_and(|n| n > 0) {}
                        watched_paths.retain(|p| p.exists());
                        arm_shell_json_watches(&inotify_fd, &target_path, mask, &mut watched_paths);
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

    fn refresh_watches(&mut self, _shell_json_path: &Path) {}

    async fn wait_event(&mut self) {
        let _ = self.event_rx.recv().await;
    }
}

#[cfg(target_os = "linux")]
fn arm_shell_json_watches(
    inotify_fd: &rustix::fd::OwnedFd,
    target_path: &Path,
    mask: rustix::fs::inotify::WatchFlags,
    watched: &mut Vec<PathBuf>,
) {
    use rustix::fs::inotify::add_watch;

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
        if !watched.contains(&target) && add_watch(inotify_fd, &target, mask).is_ok() {
            watched.push(target);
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
    use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};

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

    struct FakeClock(AtomicI64);
    impl LeaseClock for FakeClock {
        fn now_unix_secs(&self) -> i64 {
            self.0.load(Ordering::SeqCst)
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

        // Active lease suppresses generic tray; dropping lease re-enables immediately.
        let leased = evaluate_tray_mode(
            TrayModeName::Auto,
            OmarchyProbeResult::default(),
            None,
            vec![OMARCHY_PLUGIN_ID.to_string()],
        );
        assert!(leased.omarchy_active);
        assert!(!leased.effective_show_generic_tray);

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
    async fn live_inotify_watch_detects_atomic_shell_json_toggle_without_sleeps() {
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
        let clock = Arc::new(FakeClock(AtomicI64::new(1_000)));
        let leases = PluginLeaseRegistry::new(clock);
        let ctrl = TrayModeController::new(
            TrayModeName::Auto,
            Some(shell_json.clone()),
            probe.clone(),
            leases,
        );
        assert!(!ctrl.snapshot().effective_show_generic_tray);

        let shutdown = CancellationToken::new();
        let mut rx = ctrl.subscribe();
        let watcher_task = ctrl.spawn_watcher(shutdown.clone(), Arc::new(|_| {}));

        // Simulate user disabling plugin in Omarchy: listPlugins now reports false and
        // shell.json is atomically rewritten via temp file + rename.
        probe.set(true, Some(false));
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

        shutdown.cancel();
        let _ = watcher_task.await;
    }
}

//! Pure-Rust `ksni` StatusNotifierItem + `dbusmenu` tray host and live reactive
//! lifecycle controller wired to `tray_mode.rs` (Ticket #1298 / ADR-0039).
//!
//! - Uses `ksni` (`zbus` over Tokio) with `MENU_ON_ACTIVATE = false` so KDE Plasma
//!   left-click invokes `Activate` (`open-ui`) while GNOME AppIndicator single-click
//!   opens the full `/MenuBar` `com.canonical.dbusmenu`.
//! - Watches live `TrayModeSnapshot` updates so the SNI item unregisters cleanly
//!   whenever the Omarchy plugin is active (or `tray.mode = never`) and re-registers
//!   live without daemon restart if Omarchy is disabled/unloaded or `tray.mode = always`.
//! - Resilient on headless hosts without a session D-Bus or `StatusNotifierWatcher`:
//!   never crashes the daemon and avoids busy-spinning.

use std::path::PathBuf;
use std::time::Duration;

use outpost_drive_ipc::{TrayModeName, TrayModeSnapshot};
use tokio::sync::{mpsc, watch};
use tokio_util::sync::CancellationToken;

#[cfg(target_os = "linux")]
use crate::model::{
    escape_dbusmenu_label, MenuDisposition, TrayMenuSpecItem, TrayPresentation, TrayStatusLevel,
    TRAY_TITLE,
};
use crate::model::{TrayCommand, TraySnapshot};

/// Default SNI application identifier exposed on `org.kde.StatusNotifierItem.Id`.
pub const DEFAULT_TRAY_ID: &str = "outpost-drive";

/// Optional environment variable specifying an extra icon theme search path
/// (e.g. AppImage or local development checkout).
pub const ENV_ICON_THEME_PATH: &str = "OUTPOST_DRIVE_ICON_THEME_PATH";

const DEFAULT_INITIAL_RETRY_BACKOFF: Duration = Duration::from_secs(2);
const DEFAULT_MAX_RETRY_BACKOFF: Duration = Duration::from_secs(30);
const DEFAULT_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);

/// Configuration for [`spawn_tray_host`].
#[derive(Debug, Clone)]
pub struct TrayHostConfig {
    pub tray_id: String,
    pub icon_theme_path: Option<PathBuf>,
    pub initial_retry_backoff: Duration,
    pub max_retry_backoff: Duration,
    pub shutdown_timeout: Duration,
}

impl Default for TrayHostConfig {
    fn default() -> Self {
        let env_icon_path = std::env::var_os(ENV_ICON_THEME_PATH)
            .filter(|v| !v.is_empty())
            .map(PathBuf::from);
        Self {
            tray_id: DEFAULT_TRAY_ID.to_string(),
            icon_theme_path: env_icon_path,
            initial_retry_backoff: DEFAULT_INITIAL_RETRY_BACKOFF,
            max_retry_backoff: DEFAULT_MAX_RETRY_BACKOFF,
            shutdown_timeout: DEFAULT_SHUTDOWN_TIMEOUT,
        }
    }
}

/// Observable lifecycle state of the daemon-owned `ksni` SNI tray host.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayHostStatus {
    /// Waiting for the initial asynchronous `omarchy-shell` probe in `auto` mode
    /// so the generic tray never flashes briefly on Omarchy desktops.
    AwaitingInitialProbe,
    /// Unregistered / hidden because `tray.mode = never` or the Omarchy plugin is active.
    Suppressed,
    /// No session D-Bus is available (headless server, SSH session, or minimal container).
    HeadlessUnavailable,
    /// Actively registered on session D-Bus (`org.kde.StatusNotifierItem` + `com.canonical.dbusmenu`).
    Active,
    /// Cleanly unregistered and stopped on daemon shutdown.
    Stopped,
}

/// Handle returned by [`spawn_tray_host`] for observing status, receiving user
/// menu/activate commands, and awaiting clean teardown.
pub struct TrayHostHandle {
    pub status_rx: watch::Receiver<TrayHostStatus>,
    pub command_rx: mpsc::UnboundedReceiver<TrayCommand>,
    pub join_handle: tokio::task::JoinHandle<()>,
}

/// Spawns the live `ksni` tray host task wired to `tray_mode` transitions and
/// daemon state snapshots.
///
/// - `tray_mode_rx`: live `TrayModeSnapshot` stream from `TrayModeController::subscribe()`.
/// - `initial_probe_done_rx`: `true` once the first async `omarchy-shell` probe finishes
///   (pass a channel already initialized to `true` when no async probe is pending).
/// - `state_rx`: live [`TraySnapshot`] updates from the daemon.
/// - `shutdown`: daemon cancellation token triggering clean `ksni` unregistration.
pub fn spawn_tray_host(
    config: TrayHostConfig,
    tray_mode_rx: watch::Receiver<TrayModeSnapshot>,
    initial_probe_done_rx: watch::Receiver<bool>,
    state_rx: watch::Receiver<TraySnapshot>,
    shutdown: CancellationToken,
) -> TrayHostHandle {
    let (status_tx, status_rx) = watch::channel(TrayHostStatus::AwaitingInitialProbe);
    let (command_tx, command_rx) = mpsc::unbounded_channel();

    let join_handle = tokio::spawn(async move {
        run_tray_host_loop(
            config,
            tray_mode_rx,
            initial_probe_done_rx,
            state_rx,
            shutdown,
            status_tx,
            command_tx,
        )
        .await;
    });

    TrayHostHandle {
        status_rx,
        command_rx,
        join_handle,
    }
}

fn publish_status(tx: &watch::Sender<TrayHostStatus>, next: TrayHostStatus) {
    tx.send_if_modified(|cur| {
        if *cur != next {
            *cur = next;
            true
        } else {
            false
        }
    });
}

fn should_wait_for_initial_probe(mode: &TrayModeSnapshot, probe_done: bool) -> bool {
    !probe_done
        && mode.configured_mode == TrayModeName::Auto
        && mode.omarchy_shell_json_enabled != Some(false)
        && !mode.omarchy_active
}

#[cfg(target_os = "linux")]
struct OutpostKsniTray {
    tray_id: String,
    icon_theme_path: String,
    home_dir: Option<PathBuf>,
    snapshot: TraySnapshot,
    command_tx: mpsc::UnboundedSender<TrayCommand>,
}

#[cfg(target_os = "linux")]
impl OutpostKsniTray {
    fn presentation(&self) -> TrayPresentation {
        TrayPresentation::from_snapshot(&self.snapshot, self.home_dir.as_deref())
    }
}

#[cfg(target_os = "linux")]
impl ksni::Tray for OutpostKsniTray {
    // Keep `false` so KDE Plasma left-click invokes `activate()` (`open-ui`), while
    // GNOME AppIndicator single-click opens the full `/MenuBar` `dbusmenu`.
    const MENU_ON_ACTIVATE: bool = false;

    fn id(&self) -> String {
        self.tray_id.clone()
    }

    fn category(&self) -> ksni::Category {
        ksni::Category::ApplicationStatus
    }

    fn title(&self) -> String {
        TRAY_TITLE.to_string()
    }

    fn status(&self) -> ksni::Status {
        match self.presentation().status_level {
            TrayStatusLevel::Active => ksni::Status::Active,
            TrayStatusLevel::NeedsAttention => ksni::Status::NeedsAttention,
        }
    }

    fn icon_name(&self) -> String {
        self.presentation().icon_name.to_string()
    }

    fn attention_icon_name(&self) -> String {
        // GNOME AppIndicator reads ONLY `AttentionIconName` when Status == NeedsAttention
        // and does not fall back to `IconName`; mirror the active warning icon here.
        self.icon_name()
    }

    fn icon_theme_path(&self) -> String {
        self.icon_theme_path.clone()
    }

    fn tool_tip(&self) -> ksni::ToolTip {
        let pres = self.presentation();
        ksni::ToolTip {
            icon_name: pres.icon_name.to_string(),
            icon_pixmap: Vec::new(),
            title: pres.tooltip_title,
            description: pres.tooltip_description,
        }
    }

    fn activate(&mut self, _x: i32, _y: i32) {
        let _ = self.command_tx.send(TrayCommand::OpenUi {
            tab: outpost_drive_ipc::UiTab::Status,
        });
    }

    fn menu(&self) -> Vec<ksni::MenuItem<Self>> {
        let pres = self.presentation();
        pres.menu
            .into_iter()
            .map(|item| match item {
                TrayMenuSpecItem::Separator => ksni::MenuItem::Separator,
                TrayMenuSpecItem::Action {
                    label,
                    enabled,
                    icon_name,
                    disposition,
                    command,
                } => {
                    let ksni_disp = match disposition {
                        MenuDisposition::Normal => ksni::menu::Disposition::Normal,
                        MenuDisposition::Alert => ksni::menu::Disposition::Alert,
                    };
                    let activate: Box<dyn Fn(&mut Self) + Send> = match command {
                        Some(cmd) => Box::new(move |tray: &mut Self| {
                            let _ = tray.command_tx.send(cmd.clone());
                        }),
                        None => Box::new(|_tray: &mut Self| {}),
                    };
                    ksni::menu::StandardItem {
                        label: escape_dbusmenu_label(&label),
                        enabled,
                        visible: true,
                        icon_name: icon_name.unwrap_or_default().to_string(),
                        disposition: ksni_disp,
                        activate,
                        ..Default::default()
                    }
                    .into()
                }
            })
            .collect()
    }

    fn watcher_offline(&self, _reason: ksni::OfflineReason) -> bool {
        // Stay alive and automatically re-register when `org.kde.StatusNotifierWatcher`
        // appears or restarts (e.g. desktop shell startup or Plasma/GNOME restart).
        true
    }
}

#[cfg(target_os = "linux")]
fn has_session_dbus_address() -> bool {
    std::env::var_os("DBUS_SESSION_BUS_ADDRESS").is_some_and(|v| !v.is_empty())
}

#[cfg(target_os = "linux")]
async fn shutdown_ksni_handle(handle: ksni::Handle<OutpostKsniTray>, timeout: Duration) {
    let _ = tokio::time::timeout(timeout, handle.shutdown()).await;
}

#[cfg(target_os = "linux")]
async fn run_tray_host_loop(
    config: TrayHostConfig,
    mut tray_mode_rx: watch::Receiver<TrayModeSnapshot>,
    mut initial_probe_done_rx: watch::Receiver<bool>,
    mut state_rx: watch::Receiver<TraySnapshot>,
    shutdown: CancellationToken,
    status_tx: watch::Sender<TrayHostStatus>,
    command_tx: mpsc::UnboundedSender<TrayCommand>,
) {
    use ksni::TrayMethods;

    // Wait briefly for the first async `omarchy-shell` probe in `Auto` mode so we
    // never flash a generic tray icon before discovering Omarchy is already active.
    loop {
        let mode = tray_mode_rx.borrow_and_update().clone();
        let probe_done = *initial_probe_done_rx.borrow_and_update();
        if !should_wait_for_initial_probe(&mode, probe_done) {
            break;
        }
        publish_status(&status_tx, TrayHostStatus::AwaitingInitialProbe);
        tokio::select! {
            _ = shutdown.cancelled() => {
                publish_status(&status_tx, TrayHostStatus::Stopped);
                return;
            }
            res = initial_probe_done_rx.changed() => {
                if res.is_err() {
                    break;
                }
            }
            res = tray_mode_rx.changed() => {
                if res.is_err() {
                    break;
                }
            }
        }
    }

    let home_dir = std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    let icon_theme_path = config
        .icon_theme_path
        .as_ref()
        .map(|p| p.display().to_string())
        .unwrap_or_default();

    let mut active_handle: Option<ksni::Handle<OutpostKsniTray>> = None;
    let mut backoff = config.initial_retry_backoff;
    let mut retry_deadline: Option<tokio::time::Instant> = None;
    let mut logged_headless_once = false;

    loop {
        if shutdown.is_cancelled() {
            break;
        }

        let desired_visible = tray_mode_rx.borrow_and_update().effective_show_generic_tray;

        if !desired_visible {
            if let Some(handle) = active_handle.take() {
                shutdown_ksni_handle(handle, config.shutdown_timeout).await;
            }
            backoff = config.initial_retry_backoff;
            retry_deadline = None;
            logged_headless_once = false;
            publish_status(&status_tx, TrayHostStatus::Suppressed);
        } else {
            if active_handle.as_ref().is_some_and(ksni::Handle::is_closed) {
                active_handle = None;
            }

            let can_attempt_spawn = active_handle.is_none()
                && retry_deadline.is_none_or(|d| tokio::time::Instant::now() >= d);

            if can_attempt_spawn {
                retry_deadline = None;
                if !has_session_dbus_address() {
                    if !logged_headless_once {
                        eprintln!(
                            "outpost-drive: no DBUS_SESSION_BUS_ADDRESS; SNI tray disabled (headless mode)"
                        );
                        logged_headless_once = true;
                    }
                    publish_status(&status_tx, TrayHostStatus::HeadlessUnavailable);
                } else {
                    let initial_snapshot = state_rx.borrow_and_update().clone();
                    let tray = OutpostKsniTray {
                        tray_id: config.tray_id.clone(),
                        icon_theme_path: icon_theme_path.clone(),
                        home_dir: home_dir.clone(),
                        snapshot: initial_snapshot,
                        command_tx: command_tx.clone(),
                    };
                    let spawn_res = tokio::select! {
                        _ = shutdown.cancelled() => break,
                        res = tray.assume_sni_available(true).spawn() => res,
                    };
                    match spawn_res {
                        Ok(handle) => {
                            backoff = config.initial_retry_backoff;
                            logged_headless_once = false;
                            // Flush any snapshot update that arrived concurrently during spawn.
                            if state_rx.has_changed().unwrap_or(false) {
                                let latest = state_rx.borrow_and_update().clone();
                                let _ = handle.update(move |t| t.snapshot = latest).await;
                            }
                            active_handle = Some(handle);
                            publish_status(&status_tx, TrayHostStatus::Active);
                        }
                        Err(err) => {
                            if !logged_headless_once {
                                eprintln!(
                                    "outpost-drive: SNI tray registration unavailable ({err}); will retry"
                                );
                                logged_headless_once = true;
                            }
                            publish_status(&status_tx, TrayHostStatus::HeadlessUnavailable);
                            retry_deadline = Some(tokio::time::Instant::now() + backoff);
                            backoff = (backoff * 2).min(config.max_retry_backoff);
                        }
                    }
                }
            }
        }

        // Wait reactively for tray_mode change, state snapshot update, retry deadline, or shutdown.
        let retry_sleep = async {
            match retry_deadline {
                Some(deadline) => tokio::time::sleep_until(deadline).await,
                None => std::future::pending::<()>().await,
            }
        };

        tokio::select! {
            _ = shutdown.cancelled() => break,
            res = tray_mode_rx.changed() => {
                if res.is_err() {
                    break;
                }
            }
            res = state_rx.changed() => {
                if res.is_err() {
                    break;
                }
                let latest = state_rx.borrow_and_update().clone();
                if let Some(ref handle) = active_handle {
                    let updated = handle.update(move |t| t.snapshot = latest).await;
                    if updated.is_none() {
                        active_handle = None;
                    }
                }
            }
            () = retry_sleep => {}
        }
    }

    if let Some(handle) = active_handle.take() {
        shutdown_ksni_handle(handle, config.shutdown_timeout).await;
    }
    publish_status(&status_tx, TrayHostStatus::Stopped);
}

#[cfg(not(target_os = "linux"))]
async fn run_tray_host_loop(
    _config: TrayHostConfig,
    mut tray_mode_rx: watch::Receiver<TrayModeSnapshot>,
    mut _initial_probe_done_rx: watch::Receiver<bool>,
    mut state_rx: watch::Receiver<TraySnapshot>,
    shutdown: CancellationToken,
    status_tx: watch::Sender<TrayHostStatus>,
    _command_tx: mpsc::UnboundedSender<TrayCommand>,
) {
    loop {
        let visible = tray_mode_rx.borrow_and_update().effective_show_generic_tray;
        publish_status(
            &status_tx,
            if visible {
                TrayHostStatus::HeadlessUnavailable
            } else {
                TrayHostStatus::Suppressed
            },
        );
        tokio::select! {
            _ = shutdown.cancelled() => break,
            res = tray_mode_rx.changed() => {
                if res.is_err() {
                    break;
                }
            }
            res = state_rx.changed() => {
                if res.is_err() {
                    break;
                }
            }
        }
    }
    publish_status(&status_tx, TrayHostStatus::Stopped);
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn initial_probe_wait_only_applies_to_unresolved_auto_mode() {
        let auto_unknown = TrayModeSnapshot::default();
        assert!(should_wait_for_initial_probe(&auto_unknown, false));
        assert!(!should_wait_for_initial_probe(&auto_unknown, true));

        let auto_disabled_in_json = TrayModeSnapshot {
            omarchy_shell_json_enabled: Some(false),
            ..TrayModeSnapshot::default()
        };
        assert!(!should_wait_for_initial_probe(
            &auto_disabled_in_json,
            false
        ));

        let always = TrayModeSnapshot {
            configured_mode: TrayModeName::Always,
            effective_show_generic_tray: true,
            ..TrayModeSnapshot::default()
        };
        assert!(!should_wait_for_initial_probe(&always, false));

        let never = TrayModeSnapshot {
            configured_mode: TrayModeName::Never,
            effective_show_generic_tray: false,
            ..TrayModeSnapshot::default()
        };
        assert!(!should_wait_for_initial_probe(&never, false));
    }

    #[tokio::test]
    async fn suppressed_mode_never_attempts_dbus_and_shuts_down_cleanly() {
        let suppressed = TrayModeSnapshot {
            configured_mode: TrayModeName::Never,
            effective_show_generic_tray: false,
            ..TrayModeSnapshot::default()
        };
        let (_mode_tx, mode_rx) = watch::channel(suppressed);
        let (_probe_tx, probe_rx) = watch::channel(true);
        let (_state_tx, state_rx) = watch::channel(TraySnapshot::default());
        let shutdown = CancellationToken::new();

        let mut host = spawn_tray_host(
            TrayHostConfig::default(),
            mode_rx,
            probe_rx,
            state_rx,
            shutdown.clone(),
        );

        let st = *host
            .status_rx
            .wait_for(|s| *s == TrayHostStatus::Suppressed)
            .await
            .unwrap();
        assert_eq!(st, TrayHostStatus::Suppressed);

        shutdown.cancel();
        host.join_handle.await.unwrap();
        assert_eq!(*host.status_rx.borrow(), TrayHostStatus::Stopped);
    }

    #[tokio::test]
    async fn awaiting_initial_probe_blocks_registration_until_probe_completes() {
        let initial_auto = TrayModeSnapshot::default();
        let (mode_tx, mode_rx) = watch::channel(initial_auto);
        let (probe_tx, probe_rx) = watch::channel(false);
        let (_state_tx, state_rx) = watch::channel(TraySnapshot::default());
        let shutdown = CancellationToken::new();

        let mut host = spawn_tray_host(
            TrayHostConfig::default(),
            mode_rx,
            probe_rx,
            state_rx,
            shutdown.clone(),
        );

        assert_eq!(
            *host.status_rx.borrow(),
            TrayHostStatus::AwaitingInitialProbe
        );

        // Simulate initial Omarchy probe discovering Omarchy is active -> goes straight
        // to Suppressed without ever registering a flashing SNI tray!
        mode_tx
            .send(TrayModeSnapshot {
                configured_mode: TrayModeName::Auto,
                effective_show_generic_tray: false,
                omarchy_active: true,
                omarchy_shell_alive: true,
                omarchy_list_plugins_enabled: Some(true),
                ..TrayModeSnapshot::default()
            })
            .unwrap();
        probe_tx.send(true).unwrap();

        let st = *host
            .status_rx
            .wait_for(|s| *s == TrayHostStatus::Suppressed)
            .await
            .unwrap();
        assert_eq!(st, TrayHostStatus::Suppressed);

        shutdown.cancel();
        host.join_handle.await.unwrap();
    }
}

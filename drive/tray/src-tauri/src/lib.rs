//! Outpost Drive lazy-spawned Tauri v2 Offline Manager UI library (Ticket #1300 / ADR-0039).

pub mod error;
pub mod ipc_bridge;
pub mod lifecycle;
pub mod preferences;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use outpost_drive_ipc::{
    ConflictResolutionChoice, CreateShareResult, DaemonStatus, FreeUpSpaceResult, IpcEvent,
    ListConflictsResult, ListSharesResult, OpenUiTarget, PerformActionResult,
    ResolveConflictResult, RevokeShareResult, SyncControlCommand, SyncControlResult,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::{DialogExt, FilePath};
use tokio_util::sync::CancellationToken;

use crate::ipc_bridge::{
    control_sync, fetch_conflicts, fetch_offline_items, fetch_shares, fetch_status,
    mark_folder_offline, resolve_conflicts, run_subscription_loop, ConflictVersionSide,
    OfflineItemsResponse,
};
use crate::lifecycle::{
    try_focus_or_acquire_instance, FocusDismissController, InstanceGuard, InstanceOutcome,
    RequestedTab, UiCliArgs, LIFECYCLE_IPC_TIMEOUT,
};
use crate::preferences::{
    default_config_path, default_unsaved_backup_dir, execute_sign_out, load_preferences,
    save_auto_cache_cap, save_ca_cert_path, save_update_check_enabled, start_browser_sign_in,
    ActionMessage, AutoCacheCapPref, OsCliRunner, OsProcessOpener, OsSystemdController,
    PreferencesSnapshot, ProcessOpener, SignOutMode, SignOutOutcome, SystemdController,
};

/// Shared runtime state owned by the single live Offline Manager UI process.
struct UiRuntimeState {
    initial_tab: RequestedTab,
    socket_path: PathBuf,
    config_path: PathBuf,
    home_dir: Option<String>,
    focus_dismiss: Arc<FocusDismissController>,
    tracked_offline_paths: Mutex<Vec<PathBuf>>,
    cancel: CancellationToken,
    subscription_task: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    shutting_down: AtomicBool,
    instance_guard: Mutex<Option<InstanceGuard>>,
    systemd: OsSystemdController,
    opener: OsProcessOpener,
    cli: OsCliRunner,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct InitialStatePayload {
    initial_tab: String,
    home_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PickedPathPayload {
    path: Option<String>,
}

fn initiate_clean_shutdown(app: &AppHandle, state: &Arc<UiRuntimeState>) {
    if state.shutting_down.swap(true, Ordering::SeqCst) {
        return;
    }
    state.cancel.cancel();

    let sub_handle = state
        .subscription_task
        .lock()
        .ok()
        .and_then(|mut g| g.take());
    let guard_holder = Arc::clone(state);
    let app_handle = app.clone();

    tauri::async_runtime::spawn(async move {
        // Wait briefly for the subscription loop to send LeasePlugin(release=true) on the
        // exact subscribed connection and close it before tearing down the process.
        if let Some(handle) = sub_handle {
            let _ = tokio::time::timeout(LIFECYCLE_IPC_TIMEOUT, handle).await;
        }
        if let Ok(mut guard) = guard_holder.instance_guard.lock() {
            *guard = None;
        }
        // Destroy the WebView and exit the process completely -> 0 MB idle UI RAM.
        app_handle.exit(0);
    });
}

#[tauri::command]
fn get_initial_state(state: State<'_, Arc<UiRuntimeState>>) -> InitialStatePayload {
    InitialStatePayload {
        initial_tab: state.initial_tab.as_str().to_string(),
        home_dir: state.home_dir.clone(),
    }
}

#[tauri::command]
async fn get_status(state: State<'_, Arc<UiRuntimeState>>) -> Result<DaemonStatus, String> {
    fetch_status(&state.socket_path)
        .await
        .map_err(|e| e.into_command_error())
}

#[tauri::command]
async fn sync_control(
    state: State<'_, Arc<UiRuntimeState>>,
    action: String,
    path: Option<String>,
) -> Result<SyncControlResult, String> {
    let command = match action.as_str() {
        "pause" => SyncControlCommand::Pause,
        "resume" => SyncControlCommand::Resume,
        "sync_now" => SyncControlCommand::SyncNow { path },
        other => return Err(format!("unsupported sync action: {other}")),
    };
    control_sync(&state.socket_path, command)
        .await
        .map_err(|e| e.into_command_error())
}

#[tauri::command]
async fn list_offline_items(
    state: State<'_, Arc<UiRuntimeState>>,
) -> Result<OfflineItemsResponse, String> {
    let tracked = state
        .tracked_offline_paths
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    fetch_offline_items(&state.socket_path, &tracked)
        .await
        .map_err(|e| e.into_command_error())
}

#[tauri::command]
async fn add_offline_folder(
    state: State<'_, Arc<UiRuntimeState>>,
    path: String,
) -> Result<PerformActionResult, String> {
    let path_buf = PathBuf::from(&path);
    let res = mark_folder_offline(&state.socket_path, &path_buf)
        .await
        .map_err(|e| e.into_command_error())?;
    if let Ok(mut tracked) = state.tracked_offline_paths.lock() {
        if !tracked.contains(&path_buf) {
            tracked.push(path_buf);
        }
    }
    Ok(res)
}

#[tauri::command]
async fn free_up_space(
    state: State<'_, Arc<UiRuntimeState>>,
    path: Option<String>,
) -> Result<FreeUpSpaceResult, String> {
    let path_buf = path.as_deref().map(PathBuf::from);
    let res = ipc_bridge::free_up_space(&state.socket_path, path_buf.as_deref())
        .await
        .map_err(|e| e.into_command_error())?;
    if let (Some(p), Ok(mut tracked)) = (path_buf, state.tracked_offline_paths.lock()) {
        tracked.retain(|item| item != &p);
    }
    Ok(res)
}

#[tauri::command]
async fn list_conflicts(
    state: State<'_, Arc<UiRuntimeState>>,
) -> Result<ListConflictsResult, String> {
    fetch_conflicts(&state.socket_path)
        .await
        .map_err(|e| e.into_command_error())
}

#[tauri::command]
async fn open_conflict_version(
    state: State<'_, Arc<UiRuntimeState>>,
    conflict_id: String,
    side: ConflictVersionSide,
) -> Result<(), String> {
    ipc_bridge::open_conflict_version(&state.socket_path, &conflict_id, side, &state.opener)
        .await
        .map_err(|e| e.into_command_error())
}

#[tauri::command]
async fn resolve_conflict(
    state: State<'_, Arc<UiRuntimeState>>,
    conflict_id: Option<String>,
    all: bool,
    resolution: ConflictResolutionChoice,
) -> Result<ResolveConflictResult, String> {
    resolve_conflicts(&state.socket_path, conflict_id, all, resolution)
        .await
        .map_err(|e| e.into_command_error())
}

#[tauri::command]
async fn list_shares(
    state: State<'_, Arc<UiRuntimeState>>,
    lifecycle: Option<String>,
) -> Result<ListSharesResult, String> {
    fetch_shares(&state.socket_path, lifecycle)
        .await
        .map_err(|e| e.into_command_error())
}

#[tauri::command]
async fn create_share(
    state: State<'_, Arc<UiRuntimeState>>,
    path: String,
    label: Option<String>,
    expires_at: Option<String>,
    password: Option<String>,
) -> Result<CreateShareResult, String> {
    ipc_bridge::create_share(
        &state.socket_path,
        Path::new(&path),
        label,
        expires_at,
        password,
    )
    .await
    .map_err(|e| e.into_command_error())
}

#[tauri::command]
async fn revoke_share(
    state: State<'_, Arc<UiRuntimeState>>,
    share_id: String,
) -> Result<RevokeShareResult, String> {
    ipc_bridge::revoke_share(&state.socket_path, share_id)
        .await
        .map_err(|e| e.into_command_error())
}

fn file_path_to_string(fp: FilePath) -> Option<String> {
    fp.into_path().ok().map(|p| p.display().to_string())
}

async fn resolve_initial_mount_dir(socket_path: &Path) -> Option<PathBuf> {
    let status = fetch_status(socket_path).await.ok()?;
    let mp = PathBuf::from(status.mountpoint);
    mp.is_dir().then_some(mp)
}

#[tauri::command]
async fn pick_offline_folder(
    app: AppHandle,
    state: State<'_, Arc<UiRuntimeState>>,
) -> Result<PickedPathPayload, String> {
    let _modal_guard = state.focus_dismiss.suppress_for_modal();
    let start_dir = resolve_initial_mount_dir(&state.socket_path).await;

    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut builder = app
        .dialog()
        .file()
        .set_title("Make folder Available Offline");
    if let Some(dir) = start_dir {
        builder = builder.set_directory(dir);
    }
    builder.pick_folder(move |picked| {
        let _ = tx.send(picked.and_then(file_path_to_string));
    });
    let path = rx.await.ok().flatten();
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_focus();
    }
    Ok(PickedPathPayload { path })
}

#[tauri::command]
async fn pick_share_target(
    app: AppHandle,
    state: State<'_, Arc<UiRuntimeState>>,
) -> Result<PickedPathPayload, String> {
    let _modal_guard = state.focus_dismiss.suppress_for_modal();
    let start_dir = resolve_initial_mount_dir(&state.socket_path).await;

    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut builder = app
        .dialog()
        .file()
        .set_title("Choose file in Outpost Drive to share");
    if let Some(dir) = start_dir {
        builder = builder.set_directory(dir);
    }
    builder.pick_file(move |picked| {
        let _ = tx.send(picked.and_then(file_path_to_string));
    });
    let path = rx.await.ok().flatten();
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_focus();
    }
    Ok(PickedPathPayload { path })
}

#[tauri::command]
async fn pick_share_folder(
    app: AppHandle,
    state: State<'_, Arc<UiRuntimeState>>,
) -> Result<PickedPathPayload, String> {
    let _modal_guard = state.focus_dismiss.suppress_for_modal();
    let start_dir = resolve_initial_mount_dir(&state.socket_path).await;

    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut builder = app
        .dialog()
        .file()
        .set_title("Choose folder in Outpost Drive to share");
    if let Some(dir) = start_dir {
        builder = builder.set_directory(dir);
    }
    builder.pick_folder(move |picked| {
        let _ = tx.send(picked.and_then(file_path_to_string));
    });
    let path = rx.await.ok().flatten();
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_focus();
    }
    Ok(PickedPathPayload { path })
}

#[tauri::command]
async fn pick_ca_cert(
    app: AppHandle,
    state: State<'_, Arc<UiRuntimeState>>,
) -> Result<PickedPathPayload, String> {
    let _modal_guard = state.focus_dismiss.suppress_for_modal();

    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Choose custom CA certificate (PEM)")
        .add_filter("PEM Certificates", &["pem", "crt", "cer"])
        .pick_file(move |picked| {
            let _ = tx.send(picked.and_then(file_path_to_string));
        });
    let path = rx.await.ok().flatten();
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_focus();
    }
    Ok(PickedPathPayload { path })
}

#[tauri::command]
fn get_preferences(state: State<'_, Arc<UiRuntimeState>>) -> Result<PreferencesSnapshot, String> {
    load_preferences(&state.config_path, &state.systemd).map_err(|e| e.into_command_error())
}

#[tauri::command]
fn set_launch_at_login(state: State<'_, Arc<UiRuntimeState>>, enabled: bool) -> Result<(), String> {
    state
        .systemd
        .set_enabled(enabled)
        .map_err(|e| e.into_command_error())
}

#[tauri::command]
fn set_auto_cache_cap(
    state: State<'_, Arc<UiRuntimeState>>,
    cap: AutoCacheCapPref,
) -> Result<(), String> {
    save_auto_cache_cap(&state.config_path, &cap).map_err(|e| e.into_command_error())
}

#[tauri::command]
fn set_ca_cert_path(
    state: State<'_, Arc<UiRuntimeState>>,
    path: Option<String>,
) -> Result<(), String> {
    let p = path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    save_ca_cert_path(&state.config_path, p.as_deref()).map_err(|e| e.into_command_error())
}

#[tauri::command]
fn set_update_check_enabled(
    state: State<'_, Arc<UiRuntimeState>>,
    enabled: bool,
) -> Result<(), String> {
    save_update_check_enabled(&state.config_path, enabled).map_err(|e| e.into_command_error())
}

#[tauri::command]
async fn open_mount_folder(state: State<'_, Arc<UiRuntimeState>>) -> Result<(), String> {
    let status = fetch_status(&state.socket_path)
        .await
        .map_err(|e| e.into_command_error())?;
    let mp = Path::new(&status.mountpoint);
    if !mp.is_dir() {
        return Err(format!(
            "Outpost Drive mount folder {} is not currently mounted",
            mp.display()
        ));
    }
    state
        .opener
        .open_target(&status.mountpoint)
        .map_err(|e| e.into_command_error())
}

#[tauri::command]
async fn open_drive_in_browser(state: State<'_, Arc<UiRuntimeState>>) -> Result<(), String> {
    let prefs = load_preferences(&state.config_path, &state.systemd).ok();
    let instance_url = match fetch_status(&state.socket_path).await {
        Ok(s) => s
            .account
            .instance_url
            .or_else(|| prefs.and_then(|p| p.instance_url)),
        Err(_) => prefs.and_then(|p| p.instance_url),
    }
    .ok_or_else(|| "Not signed in to an Outpost Instance".to_string())?;

    preferences::open_drive_in_browser(&instance_url, &state.opener)
        .map_err(|e| e.into_command_error())
}

#[tauri::command]
fn open_release_url(state: State<'_, Arc<UiRuntimeState>>, url: String) -> Result<(), String> {
    preferences::open_release_url(&url, &state.opener).map_err(|e| e.into_command_error())
}

#[tauri::command]
fn sign_in_with_browser(
    state: State<'_, Arc<UiRuntimeState>>,
    instance_url: Option<String>,
) -> Result<ActionMessage, String> {
    start_browser_sign_in(&state.config_path, instance_url.as_deref(), &state.cli)
        .map_err(|e| e.into_command_error())
}

#[tauri::command]
async fn sign_out(
    state: State<'_, Arc<UiRuntimeState>>,
    mode: SignOutMode,
) -> Result<SignOutOutcome, String> {
    let export_dir = default_unsaved_backup_dir();
    execute_sign_out(&state.socket_path, mode, &export_dir, &state.cli)
        .await
        .map_err(|e| e.into_command_error())
}

#[tauri::command]
fn copy_text(app: AppHandle, text: String) -> Result<(), String> {
    app.clipboard()
        .write_text(text)
        .map_err(|e| format!("failed to copy to clipboard: {e}"))
}

#[tauri::command]
fn close_window(app: AppHandle, state: State<'_, Arc<UiRuntimeState>>) {
    initiate_clean_shutdown(&app, state.inner());
}

/// Entry point for the `outpost-drive-ui` binary.
pub fn run(args: UiCliArgs) -> error::Result<()> {
    let socket_path = args.resolved_socket_path()?;
    let lock_path = args.resolved_lock_path(&socket_path);
    let config_path = match args.config {
        Some(p) => p,
        None => default_config_path()?,
    };

    // Enforce single-instance handoff BEFORE initializing GTK / WebKitGTK so a
    // second launch focuses the running window and exits immediately (0 MB overhead).
    let preflight_rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let instance_guard = match preflight_rt.block_on(try_focus_or_acquire_instance(
        &socket_path,
        &lock_path,
        args.tab,
    ))? {
        InstanceOutcome::FocusedExisting => return Ok(()),
        InstanceOutcome::StartPrimary(guard) => guard,
    };
    drop(preflight_rt);

    let home_dir = std::env::var("HOME").ok().filter(|s| !s.is_empty());
    let state = Arc::new(UiRuntimeState {
        initial_tab: args.tab,
        socket_path: socket_path.clone(),
        config_path,
        home_dir,
        focus_dismiss: FocusDismissController::new(!args.no_focus_dismiss),
        tracked_offline_paths: Mutex::new(Vec::new()),
        cancel: CancellationToken::new(),
        subscription_task: Mutex::new(None),
        shutting_down: AtomicBool::new(false),
        instance_guard: Mutex::new(Some(instance_guard)),
        systemd: OsSystemdController::default(),
        opener: OsProcessOpener::default(),
        cli: OsCliRunner::default(),
    });

    let setup_state = Arc::clone(&state);
    let window_state = Arc::clone(&state);

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(state)
        .setup(move |app| {
            let handle = app.handle().clone();
            let cancel = setup_state.cancel.clone();
            let sock = setup_state.socket_path.clone();

            let sub_task =
                tauri::async_runtime::spawn(run_subscription_loop(sock, cancel, move |env| {
                    let _ = handle.emit("drive://event", &env);
                    if let IpcEvent::OpenUiRequested {
                        tab,
                        target: OpenUiTarget::ExistingOfflineManager,
                    } = env.event
                    {
                        if let Some(win) = handle.get_webview_window("main") {
                            let _ = win.unminimize();
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                        let _ = handle.emit("drive://focus-tab", tab.as_str());
                    }
                }));
            if let Ok(mut slot) = setup_state.subscription_task.lock() {
                *slot = Some(sub_task);
            }
            Ok(())
        })
        .on_window_event(move |window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                initiate_clean_shutdown(window.app_handle(), &window_state);
            }
            WindowEvent::Focused(false) if window_state.focus_dismiss.should_dismiss_on_blur() => {
                initiate_clean_shutdown(window.app_handle(), &window_state);
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            get_initial_state,
            get_status,
            sync_control,
            list_offline_items,
            add_offline_folder,
            free_up_space,
            list_conflicts,
            open_conflict_version,
            resolve_conflict,
            list_shares,
            create_share,
            revoke_share,
            pick_offline_folder,
            pick_share_target,
            pick_share_folder,
            pick_ca_cert,
            get_preferences,
            set_launch_at_login,
            set_auto_cache_cap,
            set_ca_cert_path,
            set_update_check_enabled,
            open_mount_folder,
            open_drive_in_browser,
            open_release_url,
            sign_in_with_browser,
            sign_out,
            copy_text,
            close_window,
        ])
        .run(tauri::generate_context!())
        .map_err(|e| error::UiError::CommandFailed(format!("Tauri runtime error: {e}")))
}

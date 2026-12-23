//! Implementation of all `outpost-drive` CLI verbs (Ticket #1296 / ADR-0039):
//! `login`, `logout`, `status [--watch]`, `offline`, `free-up-space`, `cache`,
//! `conflicts`, `share`, and `sync`.

use std::io::{self, IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use outpost_drive_core::auth::{
    LoginMode, LoginOptions, LoopbackFamily, PendingLogin, SystemBrowserOpener,
};
use outpost_drive_core::config::{AccountKey, DeviceMetadata, DriveClientConfig, InstanceUrl};
use outpost_drive_core::content::{CacheConfig, ContentCache};
use outpost_drive_core::http::DriveHttpClient;
use outpost_drive_core::protocol::DRIVE_PROTOCOL_REVISION;
use outpost_drive_core::revocation::reconcile_accounts_on_sign_in;
use outpost_drive_core::storage::{AccountStorage, StorageRoots};
use outpost_drive_core::updates::{
    CompatibilityState, CompatibilityStatus, FileUpdateStateStore, SystemUpdateClock,
    UpdateAndCompatibilityStatus, UpdateCheckContext, UpdateChecker, UpdateCheckerConfig,
    UpdateStatusKind,
};
use outpost_drive_ipc::{
    AsyncIpcClient, CacheCapSpec, CacheStatusResult, ConflictResolutionChoice, ConflictSummary,
    CreateShareParams, CreateShareResult, DaemonStatus, FreeUpSpaceParams, FreeUpSpaceResult,
    IpcEventKind, IpcRequest, ListConflictsResult, ListOfflineResult, ListSharesParams,
    ListSharesResult, LogoutParams, LogoutResult, OfflineItemEntry, ResolveConflictParams,
    ResolveConflictResult, RevokeShareParams, RevokeShareResult, SetAvailableOfflineParams,
    SetAvailableOfflineResult, SetCacheLimitParams, SubscribeParams, SyncControlCommand,
    SyncControlParams, SyncControlResult, DEFAULT_IPC_REQUEST_TIMEOUT,
};
use serde::Serialize;

use crate::cli::{
    CacheCommand, ConflictsCommand, FreeUpSpaceArgs, LoginArgs, LogoutArgs, OfflineArgs,
    OfflineSubcommand, ShareCommand, StatusArgs, SyncCommand,
};
use crate::config::{
    auto_cache_cap_to_ipc, default_unsaved_backup_dir, ipc_cap_to_auto_cache, DriveAppConfig,
};
use crate::daemon::{open_configured_keystore_with_passphrase, resolve_active_account_key};
use crate::error::{CliError, Result};
use crate::logout::{count_unsaved_work, export_unsaved_copies, revoke_and_wipe_account};
use crate::parse::{format_bytes, parse_cache_limit, parse_share_expires, resolve_cli_drive_path};
use crate::prompt::{
    copy_to_clipboard, open_local_path, prompt_logout_choice, read_secret,
    read_secret_line_from_reader, LogoutPromptChoice,
};

const SYNC_NOW_IPC_TIMEOUT: Duration = Duration::from_secs(120);
const LOGOUT_IPC_TIMEOUT: Duration = Duration::from_secs(30);
const RESOLVE_CONFLICT_IPC_TIMEOUT: Duration = Duration::from_secs(60);

/// Machine-readable JSON output for `outpost-drive login --json`.
/// Deliberately omits all OAuth tokens and keystore secrets.
#[derive(Debug, Serialize)]
pub struct LoginJsonOutput {
    pub signed_in: bool,
    pub instance_url: String,
    pub user_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub family_id: Option<String>,
    pub scope: String,
    pub keystore_backend: String,
    pub mountpoint: String,
    pub unlocked_previous_account: bool,
    pub compatibility: CompatibilityStatus,
}

/// NDJSON frame emitted by `outpost-drive status --watch --json`.
#[derive(Debug, Serialize)]
pub struct StatusWatchFrame {
    pub seq: u64,
    pub event: String,
    #[serde(flatten)]
    pub status: DaemonStatus,
}

/// Machine-readable JSON output for `outpost-drive free-up-space --json`.
#[derive(Debug, Serialize)]
pub struct FreeUpSpaceJsonOutput {
    pub scope: &'static str,
    pub paths: Vec<String>,
    pub freed_bytes: u64,
    pub unmarked_offline: usize,
    pub evicted_blocks: usize,
}

/// Machine-readable JSON output for `outpost-drive conflicts open --json`.
#[derive(Debug, Serialize)]
pub struct ConflictOpenJsonOutput {
    pub id: String,
    pub side: &'static str,
    pub path: String,
    pub opened: bool,
}

/// Machine-readable JSON output for `outpost-drive share create --json`.
#[derive(Debug, Serialize)]
pub struct ShareCreateJsonOutput {
    pub share: outpost_drive_core::shares::ShareLink,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub copyable_url: Option<String>,
    pub copied: bool,
}

async fn connect_daemon(socket_path: &Path, timeout: Duration) -> Result<AsyncIpcClient> {
    AsyncIpcClient::connect_with_timeout(socket_path, timeout)
        .await
        .map_err(|e| CliError::DaemonUnreachable {
            socket_path: socket_path.to_path_buf(),
            message: e.to_string(),
        })
}

fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Executes `outpost-drive login`.
pub async fn run_login(args: LoginArgs, config_path: &Path, json: bool) -> Result<()> {
    let mut cfg = DriveAppConfig::load_or_default(config_path)?;

    let server_raw = if let Some(ref s) = args.server {
        s.clone()
    } else if let Some(ref existing) = cfg.instance_url {
        existing.clone()
    } else if !json && io::stdin().is_terminal() {
        let mut stderr = io::stderr();
        write!(
            stderr,
            "Outpost Instance URL (e.g. https://cloud.example.com): "
        )
        .map_err(|source| CliError::Io { path: None, source })?;
        stderr
            .flush()
            .map_err(|source| CliError::Io { path: None, source })?;
        let mut line = String::new();
        io::stdin()
            .read_line(&mut line)
            .map_err(|source| CliError::Io { path: None, source })?;
        let trimmed = line.trim().to_string();
        if trimmed.is_empty() {
            return Err(CliError::InvalidArgument(
                "Instance URL is required (--server <url>)".to_string(),
            ));
        }
        trimmed
    } else {
        return Err(CliError::InvalidArgument(
            "--server <url> is required to sign in".to_string(),
        ));
    };

    let instance_url = InstanceUrl::parse(&server_raw)?;

    let ca_cert_path = args.ca_cert.clone().or_else(|| cfg.ca_cert_path.clone());
    if let Some(ref ca) = ca_cert_path {
        if !ca.is_file() {
            return Err(CliError::InvalidArgument(format!(
                "CA certificate file not found: {}",
                ca.display()
            )));
        }
    }

    let allow_file_keystore = args.allow_file_keystore || cfg.allow_file_keystore;
    cfg.allow_file_keystore = allow_file_keystore;
    if let Some(ref kp) = args.keystore_path {
        cfg.keystore_path = Some(kp.clone());
    }
    if let Some(ref cred) = args.systemd_credential {
        cfg.systemd_credential_name = Some(cred.clone());
    }
    if let Some(ref mp) = args.mountpoint {
        cfg.mountpoint = Some(mp.clone());
    }

    let roots = StorageRoots::from_xdg_env()?;

    // Obtain passphrase securely (never from argv) when using file keystore without systemd-creds.
    let passphrase_override = if args.passphrase_stdin {
        Some(read_secret("File keystore passphrase: ", true)?)
    } else if allow_file_keystore
        && args.passphrase_env.is_none()
        && std::env::var_os("CREDENTIALS_DIRECTORY").is_none()
        && io::stdin().is_terminal()
    {
        Some(read_secret("File keystore passphrase: ", false)?)
    } else {
        None
    };

    // Open and validate keystore BEFORE launching browser login so missing Secret Service
    // fails closed immediately rather than after an OAuth round-trip.
    let keystore = open_configured_keystore_with_passphrase(
        &cfg,
        &roots,
        args.passphrase_env.as_deref(),
        passphrase_override,
    )?;

    let device_name = args
        .device_name
        .clone()
        .unwrap_or_else(DeviceMetadata::default_device_name);
    let mut client_cfg = DriveClientConfig::new(instance_url.clone()).with_device(
        DeviceMetadata::current(device_name, env!("CARGO_PKG_VERSION")),
    );
    if let Some(ref ca) = ca_cert_path {
        client_cfg = client_cfg.with_ca_cert(ca);
    }
    let client = DriveHttpClient::new(client_cfg)?;

    // Check Instance metadata and protocol compatibility before starting PKCE.
    let meta = client.get_meta().await?;
    let compat = CompatibilityStatus::from_meta(&meta, DRIVE_PROTOCOL_REVISION);
    match compat.state {
        CompatibilityState::ClientTooOld | CompatibilityState::ServerTooOld => {
            let detail = compat
                .detail
                .clone()
                .or_else(|| compat.headline.clone())
                .unwrap_or_else(|| {
                    "Outpost Drive and this Instance are not protocol-compatible".to_string()
                });
            return Err(CliError::ProtocolIncompatible(detail));
        }
        CompatibilityState::UpdateRecommended => {
            if let Some(ref detail) = compat.detail {
                eprintln!("Warning: {detail}");
            }
        }
        _ => {}
    }

    let login_opts = LoginOptions {
        loopback: if args.ipv6 {
            LoopbackFamily::Ipv6
        } else {
            LoopbackFamily::Ipv4
        },
        mode: if args.no_browser {
            LoginMode::NoBrowser
        } else {
            LoginMode::Browser
        },
        ..LoginOptions::default()
    };

    // Keep stdout purely JSON when `--json` is passed by printing the sign-in URL to stderr.
    let pending = if json {
        PendingLogin::start(
            client.clone(),
            login_opts,
            &SystemBrowserOpener,
            io::stderr(),
        )
        .await?
    } else {
        PendingLogin::start(
            client.clone(),
            login_opts,
            &SystemBrowserOpener,
            io::stdout(),
        )
        .await?
    };

    let timeout = Duration::from_secs(args.timeout_secs.max(5));
    let token_resp = if args.callback_url_stdin {
        let cb = read_secret_line_from_reader(io::stdin().lock())?;
        pending.complete_from_callback_url(cb.as_str()).await?
    } else if args.no_browser && io::stdin().is_terminal() {
        // Race loopback callback listener against optional pasted redirect URL over SSH.
        let (paste_tx, mut paste_rx) = tokio::sync::mpsc::channel::<String>(1);
        std::thread::spawn(move || {
            let mut line = String::new();
            if io::stdin().read_line(&mut line).is_ok() {
                let trimmed = line.trim().to_string();
                if !trimmed.is_empty() {
                    let _ = paste_tx.blocking_send(trimmed);
                }
            }
        });

        tokio::select! {
            res = pending.wait_and_exchange(timeout) => res?,
            maybe_url = paste_rx.recv() => {
                match maybe_url {
                    Some(url) => pending.complete_from_callback_url(&url).await?,
                    None => pending.wait_and_exchange(timeout).await?,
                }
            }
        }
    } else {
        pending.wait_and_exchange(timeout).await?
    };

    // Determine stable user_id for (instance_url, user_id) keying.
    let user_id = resolve_login_user_id(&args, &cfg, &roots, &instance_url)?;
    let account_key = AccountKey::new(instance_url.clone(), &user_id)?;

    // Reconcile local accounts (unlock same locked User; wipe different User's local state).
    let recon = reconcile_accounts_on_sign_in(&roots, keystore.as_ref(), &account_key)?;

    let scope = token_resp.scope.clone();
    let family_id = token_resp.family_id.clone();
    let creds = token_resp.into_stored_credentials(instance_url.clone(), &user_id);

    // Confirm Drive access works via /api/v1/me/capabilities before persisting.
    let _caps = client
        .get_capabilities(creds.access_token.expose_secret())
        .await?;

    keystore.save(&account_key, &creds)?;

    // Ensure durable account metadata exists on disk immediately.
    let _storage = AccountStorage::open(&roots, &account_key)?;

    cfg.instance_url = Some(instance_url.to_string());
    cfg.user_id = Some(user_id.clone());
    cfg.ca_cert_path = ca_cert_path;
    cfg.save(config_path)?;

    let mountpoint = cfg.resolved_mountpoint()?;
    let keystore_backend = if allow_file_keystore {
        "encrypted_file".to_string()
    } else {
        "os_keyring".to_string()
    };

    if json {
        let out = LoginJsonOutput {
            signed_in: true,
            instance_url: instance_url.to_string(),
            user_id,
            family_id,
            scope,
            keystore_backend,
            mountpoint: mountpoint.display().to_string(),
            unlocked_previous_account: recon.unlocked_same_user,
            compatibility: compat,
        };
        println!("{}", serde_json::to_string(&out)?);
    } else {
        println!("Signed in to Outpost Drive at {instance_url}");
        println!("  Account:    {user_id}");
        if let Some(ref fid) = family_id {
            println!("  Device ID:  {fid}");
        }
        println!("  Keystore:   {keystore_backend}");
        println!("  Mountpoint: {}", mountpoint.display());
        if recon.unlocked_same_user {
            println!("  Unlocked previous account state (Pending Changes and Available Offline marks preserved).");
        }
    }

    Ok(())
}

fn resolve_login_user_id(
    args: &LoginArgs,
    cfg: &DriveAppConfig,
    roots: &StorageRoots,
    instance_url: &InstanceUrl,
) -> Result<String> {
    if let Some(ref uid) = args.user_id {
        let trimmed = uid.trim();
        if trimmed.is_empty() {
            return Err(CliError::InvalidArgument(
                "--user-id must not be empty".to_string(),
            ));
        }
        return Ok(trimmed.to_string());
    }

    if let (Some(ref cfg_url), Some(ref cfg_uid)) = (&cfg.instance_url, &cfg.user_id) {
        if let Ok(parsed) = InstanceUrl::parse(cfg_url) {
            if parsed == *instance_url && !cfg_uid.trim().is_empty() {
                return Ok(cfg_uid.clone());
            }
        }
    }

    if let Ok(stored) = roots.list_stored_accounts() {
        let matching: Vec<_> = stored
            .into_iter()
            .filter(|a| a.account_key.instance_url == *instance_url)
            .collect();
        if matching.len() == 1 {
            return Ok(matching[0].account_key.user_id.clone());
        }
    }

    Ok("default".to_string())
}

/// Executes `outpost-drive logout [--export-unsaved [dir] | --discard]`.
pub async fn run_logout(
    args: LogoutArgs,
    config_path: &Path,
    socket_path: &Path,
    json: bool,
) -> Result<()> {
    let explicit_export_dir: Option<PathBuf> = match args.export_unsaved.as_deref() {
        Some(raw) if raw.trim().is_empty() => Some(default_unsaved_backup_dir()?),
        Some(raw) => Some(PathBuf::from(raw)),
        None => None,
    };

    // Prefer coordinating cleanly through the running daemon so it stops syncing,
    // unmounts FUSE3, revokes the token, and wipes storage atomically.
    if let Ok(mut client) =
        AsyncIpcClient::connect_with_timeout(socket_path, LOGOUT_IPC_TIMEOUT).await
    {
        let status: DaemonStatus = client.request_typed(IpcRequest::GetStatus).await?;
        if !status.account.signed_in && !status.account.locked {
            return Err(CliError::NotSignedIn(
                "not currently signed in to Outpost Drive".to_string(),
            ));
        }

        let (export_dir, discard) = resolve_logout_disposition(
            status.sync.pending_changes_count,
            status.sync.conflicts_count,
            explicit_export_dir,
            args.discard,
            json,
        )?;

        let result: LogoutResult = client
            .request_typed(IpcRequest::Logout(LogoutParams {
                export_unsaved_dir: export_dir.map(|p| p.display().to_string()),
                discard,
            }))
            .await?;

        print_logout_result(&result, json)?;
        return Ok(());
    }

    // Fallback when daemon is not running: operate directly on local config/storage/keystore.
    let cfg = DriveAppConfig::load_or_default(config_path)?;
    let roots = StorageRoots::from_xdg_env()?;
    let Some(account_key) = resolve_active_account_key(&cfg, &roots)? else {
        return Err(CliError::NotSignedIn(
            "not currently signed in to Outpost Drive".to_string(),
        ));
    };

    let storage = AccountStorage::open(&roots, &account_key)?;
    let counts = count_unsaved_work(&storage)?;
    let (export_dir, _discard) = resolve_logout_disposition(
        counts.pending_changes,
        counts.conflicts,
        explicit_export_dir,
        args.discard,
        json,
    )?;

    let mountpoint = cfg.resolved_mountpoint().ok();
    let mut exported_files = 0usize;
    let exported_dir_str = if let Some(ref dir) = export_dir {
        exported_files = export_unsaved_copies(&storage, mountpoint.as_deref(), dir)?;
        Some(dir.display().to_string())
    } else {
        None
    };

    // Unmount any orphaned FUSE mount if present.
    let mut unmounted = true;
    #[cfg(target_os = "linux")]
    if let Some(ref mp) = mountpoint {
        let entries = outpost_drive_fuse::read_proc_mountinfo().unwrap_or_default();
        if outpost_drive_fuse::find_mountinfo_entry(&entries, mp)
            .is_some_and(|e| e.is_outpost_fuse())
        {
            if let Err(err) = outpost_drive_fuse::unmount_with_fusermount(mp) {
                eprintln!(
                    "outpost-drive: warning: could not unmount {}: {err}",
                    mp.display()
                );
                unmounted = false;
            }
        }
    }

    drop(storage);

    let passphrase_override = if args.passphrase_stdin {
        Some(read_secret("File keystore passphrase: ", true)?)
    } else {
        None
    };
    let keystore = open_configured_keystore_with_passphrase(
        &cfg,
        &roots,
        args.passphrase_env.as_deref(),
        passphrase_override,
    )?;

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

    let token_revoked = revoke_and_wipe_account(
        &client,
        keystore.as_ref(),
        &roots,
        &account_key,
        config_path,
    )
    .await?;

    let result = LogoutResult {
        signed_out: true,
        unmounted,
        token_revoked,
        exported_dir: exported_dir_str,
        exported_files,
        discarded_pending_changes: counts.pending_changes,
        discarded_conflicts: counts.conflicts,
    };
    print_logout_result(&result, json)
}

fn resolve_logout_disposition(
    pending_changes: usize,
    conflicts: usize,
    explicit_export_dir: Option<PathBuf>,
    explicit_discard: bool,
    json: bool,
) -> Result<(Option<PathBuf>, bool)> {
    if explicit_export_dir.is_some() || explicit_discard {
        return Ok((explicit_export_dir, explicit_discard));
    }

    if pending_changes == 0 && conflicts == 0 {
        return Ok((None, false));
    }

    if !json && io::stdin().is_terminal() {
        let default_dir = default_unsaved_backup_dir()?;
        match prompt_logout_choice(pending_changes, conflicts, &default_dir)? {
            LogoutPromptChoice::WaitToSync => {
                return Err(CliError::BlockedByGuard(format!(
                    "sign-out cancelled to wait for {pending_changes} Pending Changes and {conflicts} unresolved conflicts to sync"
                )));
            }
            LogoutPromptChoice::ExportAndSignOut => {
                return Ok((Some(default_dir), false));
            }
            LogoutPromptChoice::DiscardAndSignOut => {
                return Ok((None, true));
            }
        }
    }

    Err(CliError::BlockedByGuard(format!(
        "cannot sign out: {pending_changes} Pending Changes and {conflicts} unresolved conflicts exist; wait to sync, pass --export-unsaved <dir>, or pass --discard"
    )))
}

fn print_logout_result(result: &LogoutResult, json: bool) -> Result<()> {
    if json {
        println!("{}", serde_json::to_string(result)?);
    } else {
        println!("Signed out of Outpost Drive.");
        if let Some(ref dir) = result.exported_dir {
            println!(
                "  Exported {} unsaved file(s) to {dir}",
                result.exported_files
            );
        } else if result.discarded_pending_changes > 0 || result.discarded_conflicts > 0 {
            println!(
                "  Discarded {} Pending Changes and {} conflicts.",
                result.discarded_pending_changes, result.discarded_conflicts
            );
        }
        if result.token_revoked {
            println!("  OAuth token revoked on Instance.");
        } else {
            println!(
                "  Warning: could not confirm remote OAuth token revocation (local data wiped)."
            );
        }
    }
    Ok(())
}

/// Executes `outpost-drive status [--watch] [--json]`.
pub async fn run_status(
    args: StatusArgs,
    config_path: &Path,
    socket_path: &Path,
    json: bool,
) -> Result<()> {
    if args.watch {
        return run_status_watch(socket_path, json).await;
    }

    match AsyncIpcClient::connect(socket_path).await {
        Ok(mut client) => {
            let status: DaemonStatus = client.request_typed(IpcRequest::GetStatus).await?;
            print_daemon_status(&status, json)?;
            Ok(())
        }
        Err(_) => {
            let offline_status = build_offline_daemon_status(config_path)?;
            print_daemon_status(&offline_status, json)?;
            Ok(())
        }
    }
}

async fn run_status_watch(socket_path: &Path, json: bool) -> Result<()> {
    let shutdown = tokio_util::sync::CancellationToken::new();
    let _sig_task = spawn_watch_shutdown_listener(shutdown.clone());

    let mut query_client = connect_daemon(socket_path, DEFAULT_IPC_REQUEST_TIMEOUT).await?;
    let sub_client = connect_daemon(socket_path, DEFAULT_IPC_REQUEST_TIMEOUT).await?;

    let mut sub = sub_client
        .into_subscription(SubscribeParams {
            events: vec![
                IpcEventKind::StatusChanged,
                IpcEventKind::ConflictsChanged,
                IpcEventKind::Revocation,
                IpcEventKind::UpdateChanged,
                IpcEventKind::TrayModeChanged,
                IpcEventKind::ResyncRequired,
            ],
            roots: Vec::new(),
        })
        .await?;

    let initial: DaemonStatus = query_client.request_typed(IpcRequest::GetStatus).await?;
    emit_watch_frame(sub.info().current_seq, "initial", &initial, json)?;

    loop {
        let next = tokio::select! {
            biased;
            _ = shutdown.cancelled() => return Ok(()),
            ev = sub.next_event() => ev,
        };
        match next {
            Ok(env) => {
                let ev_name = format!("{:?}", env.event.kind()).to_ascii_lowercase();
                let status: DaemonStatus = tokio::select! {
                    biased;
                    _ = shutdown.cancelled() => return Ok(()),
                    res = query_client.request_typed(IpcRequest::GetStatus) => res?,
                };
                emit_watch_frame(env.seq, &ev_name, &status, json)?;
            }
            Err(outpost_drive_ipc::IpcError::Disconnected) => return Ok(()),
            Err(err) => return Err(err.into()),
        }
    }
}

fn spawn_watch_shutdown_listener(
    shutdown: tokio_util::sync::CancellationToken,
) -> tokio::task::JoinHandle<()> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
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

fn emit_watch_frame(seq: u64, event: &str, status: &DaemonStatus, json: bool) -> Result<()> {
    let mut stdout = io::stdout().lock();
    if json {
        let frame = StatusWatchFrame {
            seq,
            event: event.to_string(),
            status: status.clone(),
        };
        writeln!(stdout, "{}", serde_json::to_string(&frame)?)
            .map_err(|source| CliError::Io { path: None, source })?;
    } else {
        writeln!(
            stdout,
            "[seq={seq} {event}] state={} mounted={} pending={} conflicts={} transfers={}",
            status.sync.state,
            status.mounted,
            status.sync.pending_changes_count,
            status.sync.conflicts_count,
            status.sync.active_transfers
        )
        .map_err(|source| CliError::Io { path: None, source })?;
    }
    stdout
        .flush()
        .map_err(|source| CliError::Io { path: None, source })
}

fn build_offline_daemon_status(config_path: &Path) -> Result<DaemonStatus> {
    let cfg = DriveAppConfig::load_or_default(config_path)?;
    let mountpoint = cfg
        .resolved_mountpoint()
        .map(|p| p.display().to_string())
        .unwrap_or_default();
    let roots = StorageRoots::from_xdg_env()?;
    let maybe_key = resolve_active_account_key(&cfg, &roots)?;

    let mut signed_in = false;
    let mut locked = false;
    let mut lock_reason = None;
    let mut instance_url = None;
    let mut user_id = None;
    let mut state = "signed_out".to_string();
    let mut cursor_seq = 0i64;
    let mut pending_changes_count = 0usize;
    let mut conflicts_count = 0usize;
    let mut cache_summary = None;
    let mut updates_summary = None;

    if let Some(key) = maybe_key {
        instance_url = Some(key.instance_url.to_string());
        user_id = Some(key.user_id.clone());
        if let Ok(storage) = AccountStorage::open(&roots, &key) {
            let lock = storage.lock_status().unwrap_or_default();
            locked = lock.locked;
            lock_reason = lock.reason;
            signed_in = !locked;
            state = if locked {
                "locked".to_string()
            } else {
                "stopped".to_string()
            };
            cursor_seq = storage.sync_state().map(|s| s.cursor_seq).unwrap_or(0);
            pending_changes_count = storage.list_pending_changes().map(|v| v.len()).unwrap_or(0);
            conflicts_count = storage.list_conflicts().map(|v| v.len()).unwrap_or(0);

            if let Ok(cache) = build_local_cache_status(&cfg, &key, &storage) {
                cache_summary = Some(cache);
            }
        }

        // Read cached update check state without making network calls.
        let store = std::sync::Arc::new(FileUpdateStateStore::new(roots.update_check_state_path()));
        if let Ok(checker) = UpdateChecker::new(
            UpdateCheckerConfig::default(),
            std::sync::Arc::new(SystemUpdateClock),
            store,
        ) {
            let update_status = checker.current_status(&UpdateCheckContext {
                signed_in,
                capabilities: None,
                local_config: &cfg.updates,
            });
            updates_summary = Some(UpdateAndCompatibilityStatus::from_parts(
                CompatibilityStatus::unknown(DRIVE_PROTOCOL_REVISION),
                update_status,
            ));
        }
    }

    Ok(DaemonStatus {
        daemon_pid: 0,
        version: env!("CARGO_PKG_VERSION").to_string(),
        mountpoint,
        mounted: false,
        account: outpost_drive_ipc::protocol::AccountStatusSummary {
            signed_in,
            instance_url,
            user_id,
            locked,
            lock_reason,
        },
        sync: outpost_drive_ipc::protocol::SyncStatusSummary {
            state,
            online: false,
            paused: false,
            cursor_seq,
            pending_changes_count,
            active_transfers: 0,
            conflicts_count,
            state_token: 0,
            last_error: None,
        },
        tray_mode: outpost_drive_ipc::TrayModeSnapshot::default(),
        cache: cache_summary,
        updates: updates_summary,
    })
}

fn build_local_cache_status(
    cfg: &DriveAppConfig,
    key: &AccountKey,
    storage: &AccountStorage,
) -> Result<CacheStatusResult> {
    let mut client_cfg = DriveClientConfig::new(key.instance_url.clone());
    if let Some(ref ca) = cfg.ca_cert_path {
        client_cfg = client_cfg.with_ca_cert(ca);
    }
    let client = DriveHttpClient::new(client_cfg)?;
    let storage_arc =
        std::sync::Arc::new(AccountStorage::open(&StorageRoots::from_xdg_env()?, key)?);
    let cache = ContentCache::new(
        client,
        storage_arc,
        CacheConfig {
            cap: cfg.cache.cap,
            ..CacheConfig::default()
        },
    )?;
    let snap = cache.recalculate_cap()?;
    let available_offline_bytes = storage
        .list_offline_files()?
        .iter()
        .fold(0u64, |acc, f| acc.saturating_add(f.size_bytes));
    let offline_items_count = storage.list_available_offline_marks()?.len();
    Ok(CacheStatusResult {
        auto_cache_bytes: snap.current_auto_cache_bytes,
        available_offline_bytes,
        effective_cap_bytes: snap.effective_cap_bytes,
        raw_cap_bytes: snap.raw_cap_bytes,
        filesystem_free_bytes: snap.filesystem_free_bytes,
        auto_cache_paused: snap.auto_cache_paused,
        offline_items_count,
        configured_cap: Some(auto_cache_cap_to_ipc(cfg.cache.cap)),
    })
}

fn print_daemon_status(status: &DaemonStatus, json: bool) -> Result<()> {
    if json {
        println!("{}", serde_json::to_string(status)?);
        return Ok(());
    }

    println!("Outpost Drive {}", status.version);
    let daemon_label = if status.daemon_pid > 0 {
        format!("running (pid {})", status.daemon_pid)
    } else {
        "stopped".to_string()
    };
    println!("  Daemon:           {daemon_label}");
    println!(
        "  Mount:            {} ({})",
        status.mountpoint,
        if status.mounted {
            "mounted"
        } else {
            "not mounted"
        }
    );
    if status.account.signed_in {
        println!(
            "  Account:          {} ({})",
            status.account.instance_url.as_deref().unwrap_or("unknown"),
            status.account.user_id.as_deref().unwrap_or("unknown")
        );
    } else if status.account.locked {
        println!(
            "  Account:          locked{}",
            status
                .account
                .lock_reason
                .as_deref()
                .map(|r| format!(" ({r})"))
                .unwrap_or_default()
        );
    } else {
        println!("  Account:          signed out");
    }

    println!(
        "  Sync:             {} (online: {}, paused: {}, active transfers: {})",
        status.sync.state, status.sync.online, status.sync.paused, status.sync.active_transfers
    );
    println!("  Pending Changes:  {}", status.sync.pending_changes_count);
    println!("  Conflicts:        {}", status.sync.conflicts_count);

    if let Some(ref err) = status.sync.last_error {
        println!("  Last error:       {err}");
    }

    if let Some(ref cache) = status.cache {
        let cap_label = match cache.configured_cap {
            Some(CacheCapSpec::Percent { percent }) => format!("{percent}% dynamic"),
            Some(CacheCapSpec::FixedBytes { bytes }) => format!("{} fixed", format_bytes(bytes)),
            None => "dynamic".to_string(),
        };
        println!(
            "  Auto-cache:       {} / {} cap ({cap_label}){}",
            format_bytes(cache.auto_cache_bytes),
            format_bytes(cache.effective_cap_bytes),
            if cache.auto_cache_paused {
                " [paused: low disk space]"
            } else {
                ""
            }
        );
        println!(
            "  Available Offline: {} ({} item{})",
            format_bytes(cache.available_offline_bytes),
            cache.offline_items_count,
            if cache.offline_items_count == 1 {
                ""
            } else {
                "s"
            }
        );
    }

    if let Some(ref upd) = status.updates {
        match upd.compatibility.state {
            CompatibilityState::UpdateRecommended
            | CompatibilityState::ClientTooOld
            | CompatibilityState::ServerTooOld => {
                if let Some(ref headline) = upd.compatibility.headline {
                    println!("  Compatibility:    {headline}");
                }
                if let Some(ref detail) = upd.compatibility.detail {
                    println!("                    {detail}");
                }
            }
            _ => {}
        }
        for missing in &upd.compatibility.missing_capabilities {
            println!(
                "  Missing feature:  {} — {}",
                missing.capability, missing.message
            );
        }
        if upd.update.state == UpdateStatusKind::UpdateAvailable {
            let headline = upd
                .update
                .notice_headline
                .as_deref()
                .unwrap_or("Update available");
            println!("  Update:           {headline}");
            if let Some(ref detail) = upd.update.notice_detail {
                println!("                    {detail}");
            }
            if let Some(ref url) = upd.update.release_url {
                println!("                    {url}");
            }
        }
    }

    Ok(())
}

/// Executes `outpost-drive offline <path>...` or `outpost-drive offline list`.
pub async fn run_offline(args: OfflineArgs, socket_path: &Path, json: bool) -> Result<()> {
    let mut client = connect_daemon(socket_path, DEFAULT_IPC_REQUEST_TIMEOUT).await?;

    if matches!(args.command, Some(OfflineSubcommand::List)) {
        let res: ListOfflineResult = client.request_typed(IpcRequest::ListOffline).await?;
        if json {
            println!("{}", serde_json::to_string(&res)?);
        } else if res.items.is_empty() {
            println!("No items are marked Available Offline.");
        } else {
            for item in &res.items {
                print_offline_item(item);
            }
        }
        return Ok(());
    }

    if args.paths.is_empty() {
        return Err(CliError::InvalidArgument(
            "specify one or more paths (`outpost-drive offline <path>...`) or `outpost-drive offline list`"
                .to_string(),
        ));
    }

    let status: DaemonStatus = client.request_typed(IpcRequest::GetStatus).await?;
    let mp = PathBuf::from(&status.mountpoint);
    let cwd = std::env::current_dir().ok();
    let resolved_paths: Vec<String> = args
        .paths
        .iter()
        .map(|p| resolve_cli_drive_path(p, cwd.as_deref(), &mp))
        .collect();

    let res: SetAvailableOfflineResult = client
        .request_typed(IpcRequest::SetAvailableOffline(SetAvailableOfflineParams {
            paths: resolved_paths,
        }))
        .await?;

    if json {
        println!("{}", serde_json::to_string(&res)?);
    } else {
        for item in &res.items {
            println!(
                "Marked Available Offline: {} ({})",
                item.rel_path, item.display_label
            );
        }
    }
    Ok(())
}

fn print_offline_item(item: &OfflineItemEntry) {
    println!(
        "{:<18} {:<8} {:>10}  {}",
        item.display_label,
        item.kind,
        format_bytes(item.size_bytes),
        item.rel_path
    );
}

/// Executes unified `outpost-drive free-up-space [path...]`.
pub async fn run_free_up_space(
    args: FreeUpSpaceArgs,
    socket_path: &Path,
    json: bool,
) -> Result<()> {
    let mut client = connect_daemon(socket_path, DEFAULT_IPC_REQUEST_TIMEOUT).await?;

    if args.paths.is_empty() {
        let res: FreeUpSpaceResult = client
            .request_typed(IpcRequest::FreeUpSpace(FreeUpSpaceParams { path: None }))
            .await?;
        if json {
            let out = FreeUpSpaceJsonOutput {
                scope: "global",
                paths: Vec::new(),
                freed_bytes: res.freed_bytes,
                unmarked_offline: res.unmarked_offline,
                evicted_blocks: res.evicted_blocks,
            };
            println!("{}", serde_json::to_string(&out)?);
        } else {
            println!(
                "Cleared auto-cache ({} freed; Available Offline items preserved).",
                format_bytes(res.freed_bytes)
            );
        }
        return Ok(());
    }

    let status: DaemonStatus = client.request_typed(IpcRequest::GetStatus).await?;
    let mp = PathBuf::from(&status.mountpoint);
    let cwd = std::env::current_dir().ok();

    let mut total_freed_bytes = 0u64;
    let mut total_unmarked = 0usize;
    let mut total_evicted = 0usize;
    let mut resolved_paths = Vec::with_capacity(args.paths.len());

    for raw in &args.paths {
        let resolved = resolve_cli_drive_path(raw, cwd.as_deref(), &mp);
        let res: FreeUpSpaceResult = client
            .request_typed(IpcRequest::FreeUpSpace(FreeUpSpaceParams {
                path: Some(resolved.clone()),
            }))
            .await?;
        total_freed_bytes = total_freed_bytes.saturating_add(res.freed_bytes);
        total_unmarked = total_unmarked.saturating_add(res.unmarked_offline);
        total_evicted = total_evicted.saturating_add(res.evicted_blocks);
        resolved_paths.push(resolved);
    }

    if json {
        let out = FreeUpSpaceJsonOutput {
            scope: "path",
            paths: resolved_paths,
            freed_bytes: total_freed_bytes,
            unmarked_offline: total_unmarked,
            evicted_blocks: total_evicted,
        };
        println!("{}", serde_json::to_string(&out)?);
    } else {
        println!(
            "Freed {} across {} path(s) ({} Available Offline mark(s) removed).",
            format_bytes(total_freed_bytes),
            resolved_paths.len(),
            total_unmarked
        );
    }
    Ok(())
}

/// Executes `outpost-drive cache status` / `outpost-drive cache limit <value>`.
pub async fn run_cache(
    cmd: CacheCommand,
    config_path: &Path,
    socket_path: &Path,
    json: bool,
) -> Result<()> {
    match cmd {
        CacheCommand::Status => {
            let status: CacheStatusResult = match AsyncIpcClient::connect(socket_path).await {
                Ok(mut client) => client.request_typed(IpcRequest::CacheStatus).await?,
                Err(_) => {
                    let cfg = DriveAppConfig::load_or_default(config_path)?;
                    let roots = StorageRoots::from_xdg_env()?;
                    let Some(key) = resolve_active_account_key(&cfg, &roots)? else {
                        return Err(CliError::NotSignedIn(
                            "not signed in to an Outpost Instance".to_string(),
                        ));
                    };
                    let storage = AccountStorage::open(&roots, &key)?;
                    build_local_cache_status(&cfg, &key, &storage)?
                }
            };
            print_cache_status(&status, json)
        }
        CacheCommand::Limit { value } => {
            let spec = parse_cache_limit(&value)?;
            let status: CacheStatusResult = match AsyncIpcClient::connect(socket_path).await {
                Ok(mut client) => {
                    client
                        .request_typed(IpcRequest::SetCacheLimit(SetCacheLimitParams { cap: spec }))
                        .await?
                }
                Err(_) => {
                    let new_cap = ipc_cap_to_auto_cache(spec)?;
                    let mut cfg = DriveAppConfig::load_or_default(config_path)?;
                    cfg.cache.cap = new_cap;
                    cfg.save(config_path)?;

                    let roots = StorageRoots::from_xdg_env()?;
                    if let Some(key) = resolve_active_account_key(&cfg, &roots)? {
                        let storage = AccountStorage::open(&roots, &key)?;
                        build_local_cache_status(&cfg, &key, &storage)?
                    } else {
                        CacheStatusResult {
                            auto_cache_bytes: 0,
                            available_offline_bytes: 0,
                            effective_cap_bytes: match spec {
                                CacheCapSpec::FixedBytes { bytes } => bytes,
                                CacheCapSpec::Percent { .. } => 0,
                            },
                            raw_cap_bytes: match spec {
                                CacheCapSpec::FixedBytes { bytes } => bytes,
                                CacheCapSpec::Percent { .. } => 0,
                            },
                            filesystem_free_bytes: 0,
                            auto_cache_paused: false,
                            offline_items_count: 0,
                            configured_cap: Some(spec),
                        }
                    }
                }
            };
            print_cache_status(&status, json)
        }
    }
}

fn print_cache_status(cache: &CacheStatusResult, json: bool) -> Result<()> {
    if json {
        println!("{}", serde_json::to_string(cache)?);
        return Ok(());
    }
    let cap_desc = match cache.configured_cap {
        Some(CacheCapSpec::Percent { percent }) => {
            format!("{percent}% of free + cached disk space")
        }
        Some(CacheCapSpec::FixedBytes { bytes }) => format!("{} fixed cap", format_bytes(bytes)),
        None => "dynamic".to_string(),
    };
    println!(
        "Auto-cache usage:      {}",
        format_bytes(cache.auto_cache_bytes)
    );
    println!(
        "Auto-cache cap:        {} ({cap_desc})",
        format_bytes(cache.effective_cap_bytes)
    );
    println!(
        "Auto-cache paused:     {}",
        if cache.auto_cache_paused {
            "yes (below 1 GiB free-disk safety floor)"
        } else {
            "no"
        }
    );
    println!(
        "Available Offline:     {} ({} item{})",
        format_bytes(cache.available_offline_bytes),
        cache.offline_items_count,
        if cache.offline_items_count == 1 {
            ""
        } else {
            "s"
        }
    );
    println!(
        "Filesystem free space: {}",
        format_bytes(cache.filesystem_free_bytes)
    );
    Ok(())
}

/// Executes `outpost-drive conflicts list | show | open | resolve`.
pub async fn run_conflicts(cmd: ConflictsCommand, socket_path: &Path, json: bool) -> Result<()> {
    match cmd {
        ConflictsCommand::List => {
            let mut client = connect_daemon(socket_path, DEFAULT_IPC_REQUEST_TIMEOUT).await?;
            let res: ListConflictsResult = client.request_typed(IpcRequest::ListConflicts).await?;
            if json {
                println!("{}", serde_json::to_string(&res)?);
            } else if res.conflicts.is_empty() {
                println!("No sync conflicts.");
            } else {
                for c in &res.conflicts {
                    let attribution = format_conflict_attribution(c);
                    println!(
                        "{}  {}  [{}]{}",
                        c.id,
                        c.local_path,
                        c.reason,
                        if attribution.is_empty() {
                            String::new()
                        } else {
                            format!("  ({attribution})")
                        }
                    );
                }
            }
            Ok(())
        }
        ConflictsCommand::Show { id } => {
            let mut client = connect_daemon(socket_path, DEFAULT_IPC_REQUEST_TIMEOUT).await?;
            let res: ListConflictsResult = client.request_typed(IpcRequest::ListConflicts).await?;
            let conflict = res
                .conflicts
                .into_iter()
                .find(|c| c.id == id)
                .ok_or_else(|| CliError::NotFound(format!("Drive conflict not found: {id}")))?;
            if json {
                println!("{}", serde_json::to_string(&conflict)?);
            } else {
                println!("Conflict:           {}", conflict.id);
                println!("  Path:             {}", conflict.local_path);
                println!("  Item ID:          {}", conflict.item_id);
                println!("  Reason:           {}", conflict.reason);
                if let Some(ref p) = conflict.local_abs_path {
                    println!("  Local file:       {p}");
                }
                if let Some(ref m) = conflict.local_modified_at {
                    println!("  Local modified:   {m}");
                }
                if let Some(ref p) = conflict.server_copy_abs_path {
                    println!("  Server copy:      {p}");
                }
                if let Some(ref m) = conflict.server_modified_at {
                    println!("  Server modified:  {m}");
                }
                let attribution = format_conflict_attribution(&conflict);
                if !attribution.is_empty() {
                    println!("  Server device:    {attribution}");
                }
                if let Some(count) = conflict.active_share_count {
                    println!("  Active shares:    {count}");
                }
            }
            Ok(())
        }
        ConflictsCommand::Open(args) => {
            let mut client = connect_daemon(socket_path, DEFAULT_IPC_REQUEST_TIMEOUT).await?;
            let res: ListConflictsResult = client.request_typed(IpcRequest::ListConflicts).await?;
            let conflict = res
                .conflicts
                .into_iter()
                .find(|c| c.id == args.id)
                .ok_or_else(|| {
                    CliError::NotFound(format!("Drive conflict not found: {}", args.id))
                })?;

            let (side, target_path) = if args.mine {
                let p = conflict.local_abs_path.ok_or_else(|| {
                    CliError::NotFound(format!(
                        "local version path is unavailable for conflict {}",
                        conflict.id
                    ))
                })?;
                ("mine", PathBuf::from(p))
            } else {
                let p = conflict.server_copy_abs_path.ok_or_else(|| {
                    CliError::NotFound(format!(
                        "server copy is unavailable for conflict {} (item may have been deleted on the server)",
                        conflict.id
                    ))
                })?;
                ("server", PathBuf::from(p))
            };

            open_local_path(&target_path)?;

            if json {
                let out = ConflictOpenJsonOutput {
                    id: conflict.id,
                    side,
                    path: target_path.display().to_string(),
                    opened: true,
                };
                println!("{}", serde_json::to_string(&out)?);
            } else {
                println!(
                    "Opened {side} version of {}: {}",
                    conflict.local_path,
                    target_path.display()
                );
            }
            Ok(())
        }
        ConflictsCommand::Resolve(args) => {
            let resolution = if args.keep_mine {
                ConflictResolutionChoice::KeepMine
            } else if args.keep_server {
                ConflictResolutionChoice::KeepServer
            } else if args.keep_both {
                ConflictResolutionChoice::KeepBoth
            } else {
                return Err(CliError::InvalidArgument(
                    "specify one of --keep-mine, --keep-server, or --keep-both".to_string(),
                ));
            };

            if !args.all && args.id.is_none() {
                return Err(CliError::InvalidArgument(
                    "specify a conflict <id> or --all".to_string(),
                ));
            }

            let mut client = connect_daemon(socket_path, RESOLVE_CONFLICT_IPC_TIMEOUT).await?;
            let res: ResolveConflictResult = client
                .request_typed(IpcRequest::ResolveConflict(ResolveConflictParams {
                    conflict_id: args.id,
                    all: args.all,
                    resolution,
                }))
                .await?;

            if json {
                println!("{}", serde_json::to_string(&res)?);
            } else {
                println!("Resolved {} conflict(s).", res.resolved_count);
                for fail in &res.failed {
                    eprintln!("  Failed: {fail}");
                }
            }

            if !res.failed.is_empty() {
                return Err(CliError::BlockedByGuard(format!(
                    "{} conflict(s) failed to resolve",
                    res.failed.len()
                )));
            }
            Ok(())
        }
    }
}

fn format_conflict_attribution(c: &ConflictSummary) -> String {
    match (c.server_device_name.as_deref(), c.server_source.as_deref()) {
        (Some(dev), Some(src)) if !dev.is_empty() => format!("{dev} via {src}"),
        (Some(dev), None) if !dev.is_empty() => dev.to_string(),
        (_, Some(src)) if !src.is_empty() => src.to_string(),
        _ => String::new(),
    }
}

/// Executes `outpost-drive share create | list | revoke`.
pub async fn run_share(cmd: ShareCommand, socket_path: &Path, json: bool) -> Result<()> {
    let mut client = connect_daemon(socket_path, DEFAULT_IPC_REQUEST_TIMEOUT).await?;

    match cmd {
        ShareCommand::Create(args) => {
            let status: DaemonStatus = client.request_typed(IpcRequest::GetStatus).await?;
            let mp = PathBuf::from(&status.mountpoint);
            let cwd = std::env::current_dir().ok();
            let resolved_path = resolve_cli_drive_path(&args.path, cwd.as_deref(), &mp);

            let expires_at = match args.expires.as_deref() {
                Some(raw) => Some(parse_share_expires(raw, now_unix_secs())?),
                None => None,
            };

            let password = if args.password || args.password_stdin {
                let secret = read_secret("Share Link password: ", args.password_stdin)?;
                Some(secret)
            } else {
                None
            };

            let res: CreateShareResult = client
                .request_typed(IpcRequest::CreateShare(CreateShareParams {
                    path: Some(resolved_path),
                    item_id: None,
                    label: args.label,
                    expires_at,
                    password: password.as_ref().map(|s| s.as_str().to_string()),
                }))
                .await?;
            drop(password);

            let mut copied = false;
            if args.copy {
                if let Some(ref url) = res.copyable_url {
                    copied = copy_to_clipboard(url);
                    if !copied {
                        eprintln!(
                            "outpost-drive: warning: no clipboard utility found (wl-copy/xclip/xsel/pbcopy); URL not copied"
                        );
                    }
                }
            }

            if json {
                let out = ShareCreateJsonOutput {
                    share: res.share,
                    copyable_url: res.copyable_url,
                    copied,
                };
                println!("{}", serde_json::to_string(&out)?);
            } else {
                println!("Created Share Link {}", res.share.id);
                if let Some(ref url) = res.copyable_url {
                    println!("  URL:        {url}");
                }
                if res.share.password_protected {
                    println!("  Password:   protected");
                }
                if let Some(ref exp) = res.share.expires_at {
                    println!("  Expires:    {exp}");
                }
                if !res.share.label.is_empty() {
                    println!("  Label:      {}", res.share.label);
                }
                if copied {
                    println!("  Clipboard:  copied");
                }
            }
            Ok(())
        }
        ShareCommand::List { archived } => {
            let lifecycle = if archived {
                Some("archived".to_string())
            } else {
                Some("current".to_string())
            };
            let res: ListSharesResult = client
                .request_typed(IpcRequest::ListShares(ListSharesParams { lifecycle }))
                .await?;

            if json {
                println!("{}", serde_json::to_string(&res)?);
            } else if res.shares.is_empty() {
                println!("No Share Links found.");
            } else {
                for s in &res.shares {
                    let target = s
                        .item_path
                        .as_deref()
                        .or(s.item_name.as_deref())
                        .unwrap_or(&s.item_id);
                    let pw_flag = if s.password_protected {
                        " [password]"
                    } else {
                        ""
                    };
                    let url_str = s.url.as_deref().unwrap_or("-");
                    println!("{}  {target}{pw_flag}  {url_str}", s.id);
                }
            }
            Ok(())
        }
        ShareCommand::Revoke { id } => {
            let res: RevokeShareResult = client
                .request_typed(IpcRequest::RevokeShare(RevokeShareParams { share_id: id }))
                .await?;
            if json {
                println!("{}", serde_json::to_string(&res)?);
            } else {
                println!("Revoked Share Link {}", res.share_id);
            }
            Ok(())
        }
    }
}

/// Executes `outpost-drive sync pause | resume | now [path]`.
pub async fn run_sync(cmd: SyncCommand, socket_path: &Path, json: bool) -> Result<()> {
    let timeout = match cmd {
        SyncCommand::Now { .. } => SYNC_NOW_IPC_TIMEOUT,
        SyncCommand::Pause | SyncCommand::Resume => DEFAULT_IPC_REQUEST_TIMEOUT,
    };
    let mut client = connect_daemon(socket_path, timeout).await?;

    let command = match cmd {
        SyncCommand::Pause => SyncControlCommand::Pause,
        SyncCommand::Resume => SyncControlCommand::Resume,
        SyncCommand::Now { path } => {
            let resolved = match path {
                Some(raw) => {
                    let status: DaemonStatus = client.request_typed(IpcRequest::GetStatus).await?;
                    let mp = PathBuf::from(&status.mountpoint);
                    let cwd = std::env::current_dir().ok();
                    Some(resolve_cli_drive_path(&raw, cwd.as_deref(), &mp))
                }
                None => None,
            };
            SyncControlCommand::SyncNow { path: resolved }
        }
    };

    let res: SyncControlResult = client
        .request_typed(IpcRequest::SyncControl(SyncControlParams { command }))
        .await?;

    if json {
        println!("{}", serde_json::to_string(&res)?);
    } else {
        println!("{}", res.message);
    }
    Ok(())
}

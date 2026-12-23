//! Full `clap` CLI definition for `outpost-drive` (Tickets #1295, #1296 / ADR-0039).
//!
//! Exposes the complete terminal verb surface (`login`, `logout`, `status`, `offline`,
//! `free-up-space`, `cache`, `conflicts`, `share`, `sync`, `daemon`, `mount`,
//! `unmount`, `open-ui`) with clean human output, stable `--json` machine schemas,
//! and predictable exit codes.

use std::path::PathBuf;

use clap::{ArgGroup, Args, Parser, Subcommand, ValueEnum};
use outpost_drive_ipc::{
    default_socket_path, AsyncIpcClient, IpcRequest, MountControlCommand, MountControlParams,
    MountControlResult, TrayModeName, UiTab,
};

use crate::commands::{
    run_cache, run_conflicts, run_free_up_space, run_login, run_logout, run_offline, run_share,
    run_status, run_sync,
};
use crate::config::{default_config_path, DriveAppConfig};
use crate::daemon::{run_daemon, DaemonOptions};
use crate::dbus::DBUS_WELL_KNOWN_NAME;
use crate::error::{CliError, Result};
use crate::open_ui::{run_open_ui, OpenUiOptions};
use crate::tray_mode::DEFAULT_OMARCHY_SHELL_BIN;

/// Outpost Drive virtual filesystem daemon, mount controller, and CLI.
#[derive(Debug, Parser)]
#[command(
    name = "outpost-drive",
    version,
    about = "Outpost Drive virtual cloud drive"
)]
pub struct Cli {
    /// Override the daemon NDJSON Unix-domain IPC socket path
    /// (default: $XDG_RUNTIME_DIR/outpost-drive/ipc.sock).
    #[arg(long, global = true, env = "OUTPOST_DRIVE_SOCKET")]
    pub socket: Option<PathBuf>,

    /// Override the configuration file path
    /// (default: $XDG_CONFIG_HOME/outpost-drive/config.toml).
    #[arg(long, global = true, env = "OUTPOST_DRIVE_CONFIG")]
    pub config: Option<PathBuf>,

    /// Emit machine-readable JSON output where supported.
    #[arg(long, global = true)]
    pub json: bool,

    #[command(subcommand)]
    pub command: Command,
}

/// Top-level `outpost-drive` subcommands.
///
/// NOTE: Deliberately has NO `install-menu` command (single `Outpost Drive` `.desktop`
/// launcher only, per ADR-0039 / Ticket #1295).
#[derive(Debug, Subcommand)]
pub enum Command {
    /// Sign in to an Outpost Instance via OAuth 2.0 PKCE.
    Login(LoginArgs),

    /// Sign out, cleanly unmount Outpost Drive, revoke the OAuth token, and wipe local data.
    Logout(LogoutArgs),

    /// Show mount, sync, Pending Changes, conflicts, cache usage, compatibility, and update status.
    Status(StatusArgs),

    /// Mark files or folders Available Offline, or list Available Offline items.
    Offline(OfflineArgs),

    /// Free disk space (with path: unmark Available Offline and evict bytes;
    /// without path: clear disposable auto-cache while preserving Available Offline items).
    FreeUpSpace(FreeUpSpaceArgs),

    /// Inspect or configure the local auto-cache limit.
    Cache {
        #[command(subcommand)]
        command: CacheCommand,
    },

    /// Inspect, open, and resolve first-class sync conflicts.
    Conflicts {
        #[command(subcommand)]
        command: ConflictsCommand,
    },

    /// Create, list, and revoke Drive Share Links.
    Share {
        #[command(subcommand)]
        command: ShareCommand,
    },

    /// Control sync (pause, resume, or trigger immediate prioritized sync).
    Sync {
        #[command(subcommand)]
        command: SyncCommand,
    },

    /// Run the resident Outpost Drive FUSE3 + sync + NDJSON IPC daemon.
    Daemon(DaemonArgs),

    /// Mount the Outpost Drive virtual filesystem via the running daemon.
    Mount(MountArgs),

    /// Cleanly unmount the Outpost Drive virtual filesystem.
    Unmount(UnmountArgs),

    /// Open or focus the single Outpost Drive UI (Omarchy panel when active,
    /// otherwise the lazy-spawned Offline Manager window).
    OpenUi(OpenUiArgs),
}

/// Arguments for `outpost-drive login`.
#[derive(Debug, Args)]
pub struct LoginArgs {
    /// Outpost Instance URL (HTTPS required except loopback dev hosts).
    #[arg(long)]
    pub server: Option<String>,

    /// Optional per-Instance PEM CA certificate path for self-hosted private PKIs.
    #[arg(long)]
    pub ca_cert: Option<PathBuf>,

    /// Print the OAuth sign-in URL without launching a local browser (for headless SSH).
    #[arg(long)]
    pub no_browser: bool,

    /// Opt in to the encrypted 0600 file keystore on headless Linux without Secret Service.
    #[arg(long)]
    pub allow_file_keystore: bool,

    /// Explicit path for the encrypted file keystore.
    #[arg(long)]
    pub keystore_path: Option<PathBuf>,

    /// systemd-creds credential name under $CREDENTIALS_DIRECTORY (default: outpost-drive-keystore-key).
    #[arg(long)]
    pub systemd_credential: Option<String>,

    /// Read the file-keystore passphrase from stdin (avoids exposing secrets in argv/logs).
    #[arg(long, conflicts_with = "passphrase_env")]
    pub passphrase_stdin: bool,

    /// Environment variable holding the file-keystore passphrase (testing/headless unlock).
    #[arg(long, conflicts_with = "passphrase_stdin")]
    pub passphrase_env: Option<String>,

    /// Read the final OAuth redirect callback URL from stdin instead of waiting on loopback.
    #[arg(long)]
    pub callback_url_stdin: bool,

    /// Explicit Outpost User ID for local (instance_url, user_id) storage keying.
    #[arg(long)]
    pub user_id: Option<String>,

    /// Override default FUSE mountpoint saved to config.toml (default: ~/Outpost Drive).
    #[arg(long)]
    pub mountpoint: Option<PathBuf>,

    /// Friendly device name reported in Outpost Signed-in devices.
    #[arg(long)]
    pub device_name: Option<String>,

    /// Bind the RFC 8252 OAuth loopback callback listener on IPv6 [::1] instead of 127.0.0.1.
    #[arg(long)]
    pub ipv6: bool,

    /// Maximum seconds to wait for browser OAuth callback (default: 300).
    #[arg(long, default_value_t = 300)]
    pub timeout_secs: u64,
}

/// Arguments for `outpost-drive logout`.
#[derive(Debug, Args)]
pub struct LogoutArgs {
    /// Export unsent Pending Changes and conflicted copies to DIR (defaults to
    /// `~/Outpost Drive (Unsaved Backup)` if omitted) before signing out.
    #[arg(
        long,
        value_name = "DIR",
        num_args = 0..=1,
        default_missing_value = "",
        conflicts_with = "discard"
    )]
    pub export_unsaved: Option<String>,

    /// Discard any unsent Pending Changes and unresolved conflicts and sign out immediately.
    #[arg(long, conflicts_with = "export_unsaved")]
    pub discard: bool,

    /// Read the file-keystore passphrase from stdin (for offline logout without a running daemon).
    #[arg(long, conflicts_with = "passphrase_env")]
    pub passphrase_stdin: bool,

    /// Environment variable holding the file-keystore passphrase (for offline logout).
    #[arg(long, conflicts_with = "passphrase_stdin")]
    pub passphrase_env: Option<String>,
}

/// Arguments for `outpost-drive status`.
#[derive(Debug, Args)]
pub struct StatusArgs {
    /// Stream live status updates over the daemon IPC event subscription (NDJSON with `--json`).
    #[arg(long)]
    pub watch: bool,
}

/// Arguments for `outpost-drive offline`.
#[derive(Debug, Args)]
#[command(args_conflicts_with_subcommands = true)]
pub struct OfflineArgs {
    #[command(subcommand)]
    pub command: Option<OfflineSubcommand>,

    /// One or more files or folders inside Outpost Drive to mark Available Offline.
    pub paths: Vec<PathBuf>,
}

#[derive(Debug, Subcommand)]
pub enum OfflineSubcommand {
    /// List all files and folders currently marked Available Offline.
    List,
}

/// Arguments for unified `outpost-drive free-up-space [path...]`.
#[derive(Debug, Args)]
pub struct FreeUpSpaceArgs {
    /// Optional path(s) to unmark Available Offline and evict; omit to clear auto-cache only.
    pub paths: Vec<PathBuf>,
}

/// Subcommands for `outpost-drive cache`.
#[derive(Debug, Subcommand)]
pub enum CacheCommand {
    /// Show current auto-cache usage, cap, Available Offline usage, and host free space.
    Status,

    /// Set the auto-cache cap (`auto`, `<percent>%` such as `20%`, or bytes such as `5GiB`).
    Limit {
        /// New cache limit (`auto`, `20%`, `5GiB`, `500MiB`, etc.).
        value: String,
    },
}

/// Subcommands for `outpost-drive conflicts`.
#[derive(Debug, Subcommand)]
pub enum ConflictsCommand {
    /// List all unresolved sync conflicts.
    List,

    /// Show full details (timestamps, attribution, hashes, paths) for one conflict.
    Show {
        /// Conflict ID.
        id: String,
    },

    /// Open either the local (`--mine`) or staged server (`--server`) copy of a conflict.
    Open(ConflictOpenArgs),

    /// Resolve one conflict by ID or all conflicts in bulk (`--all`).
    Resolve(ConflictResolveArgs),
}

/// Arguments for `outpost-drive conflicts open <id> --mine|--server`.
#[derive(Debug, Args)]
#[command(group(
    ArgGroup::new("side")
        .required(true)
        .multiple(false)
        .args(["mine", "server"])
))]
pub struct ConflictOpenArgs {
    /// Conflict ID.
    pub id: String,

    /// Open your local version.
    #[arg(long)]
    pub mine: bool,

    /// Open the read-only staged server version.
    #[arg(long)]
    pub server: bool,
}

/// Arguments for `outpost-drive conflicts resolve [<id> | --all] --keep-mine|--keep-server|--keep-both|--confirm-trash|--keep-file`.
#[derive(Debug, Args)]
#[command(group(
    ArgGroup::new("target")
        .required(true)
        .multiple(false)
        .args(["id", "all"])
))]
#[command(group(
    ArgGroup::new("strategy")
        .required(true)
        .multiple(false)
        .args([
            "keep_mine",
            "keep_server",
            "keep_both",
            "confirm_trash",
            "keep_file",
        ])
))]
pub struct ConflictResolveArgs {
    /// Conflict ID to resolve (mutually exclusive with `--all`).
    pub id: Option<String>,

    /// Resolve every unresolved conflict in bulk.
    #[arg(long)]
    pub all: bool,

    /// Keep your local version (upload with latest server write_etag).
    #[arg(long)]
    pub keep_mine: bool,

    /// Keep the server's version (replace local bytes with the server copy).
    #[arg(long)]
    pub keep_server: bool,

    /// Restore the server's version and save your local version as a conflict copy.
    #[arg(long)]
    pub keep_both: bool,

    /// Confirm moving a shared item to Trash and revoking its active Share Links
    /// (for `trash_impact_hold` conflicts).
    #[arg(long)]
    pub confirm_trash: bool,

    /// Cancel a queued Trash operation and keep the file and its Share Links intact
    /// (for `trash_impact_hold` conflicts).
    #[arg(long)]
    pub keep_file: bool,
}

/// Subcommands for `outpost-drive share`.
#[derive(Debug, Subcommand)]
pub enum ShareCommand {
    /// Create a new read-only Drive Share Link for a file or folder.
    Create(ShareCreateArgs),

    /// List Drive Share Links (`current` by default, or `--archived`).
    List {
        /// Show archived (expired/revoked) Share Links instead of current links.
        #[arg(long)]
        archived: bool,
    },

    /// Revoke a Drive Share Link by ID.
    Revoke {
        /// Share Link ID to revoke.
        id: String,
    },
}

/// Arguments for `outpost-drive share create <path>`.
#[derive(Debug, Args)]
pub struct ShareCreateArgs {
    /// File or folder path inside Outpost Drive.
    pub path: PathBuf,

    /// Optional expiration duration (e.g. `24h`, `7d`, `30m`) or UTC RFC 3339 timestamp.
    #[arg(long)]
    pub expires: Option<String>,

    /// Protect the Share Link with a password (prompted securely with echo disabled, or read from stdin).
    #[arg(long)]
    pub password: bool,

    /// Read the Share Link password from stdin without interactive prompt (for scripts/CI).
    #[arg(long)]
    pub password_stdin: bool,

    /// Optional human-readable label for this Share Link.
    #[arg(long)]
    pub label: Option<String>,

    /// Copy the created Share Link URL to the system clipboard when available.
    #[arg(long)]
    pub copy: bool,
}

/// Subcommands for `outpost-drive sync`.
#[derive(Debug, Subcommand)]
pub enum SyncCommand {
    /// Pause background Drive syncing (revocation protection remains active).
    Pause,

    /// Resume background Drive syncing.
    Resume,

    /// Immediately sync Pending Changes and download missing Available Offline files
    /// (putting `[path]` at the front of the download queue when provided).
    Now {
        /// Optional file or folder path to prioritize at the front of the sync queue.
        path: Option<PathBuf>,
    },
}

#[derive(Debug, Clone, Copy, ValueEnum)]
pub enum CliTrayMode {
    Auto,
    Always,
    Never,
}

impl From<CliTrayMode> for TrayModeName {
    fn from(value: CliTrayMode) -> Self {
        match value {
            CliTrayMode::Auto => Self::Auto,
            CliTrayMode::Always => Self::Always,
            CliTrayMode::Never => Self::Never,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, ValueEnum)]
pub enum CliUiTab {
    #[default]
    Status,
    Offline,
    Conflicts,
    Shares,
}

impl From<CliUiTab> for UiTab {
    fn from(value: CliUiTab) -> Self {
        match value {
            CliUiTab::Status => Self::Status,
            CliUiTab::Offline => Self::Offline,
            CliUiTab::Conflicts => Self::Conflicts,
            CliUiTab::Shares => Self::Shares,
        }
    }
}

/// Arguments for `outpost-drive daemon`.
#[derive(Debug, Args)]
pub struct DaemonArgs {
    /// Override the FUSE3 mountpoint (default: ~/Outpost Drive).
    #[arg(long)]
    pub mountpoint: Option<PathBuf>,

    /// Override the Outpost Instance URL.
    #[arg(long)]
    pub server: Option<String>,

    /// Override the signed-in Outpost User ID.
    #[arg(long)]
    pub user_id: Option<String>,

    /// Optional per-Instance PEM CA certificate path.
    #[arg(long)]
    pub ca_cert: Option<PathBuf>,

    /// Opt in to the encrypted 0600 file keystore (required on headless hosts without Secret Service).
    #[arg(long)]
    pub allow_file_keystore: bool,

    /// Explicit path for the encrypted file keystore.
    #[arg(long)]
    pub keystore_path: Option<PathBuf>,

    /// systemd-creds credential name under $CREDENTIALS_DIRECTORY (default: outpost-drive-keystore-key).
    #[arg(long)]
    pub systemd_credential: Option<String>,

    /// Environment variable holding an interactive file-keystore passphrase (testing/headless unlock).
    #[arg(long)]
    pub passphrase_env: Option<String>,

    /// Disable optional session D-Bus registration (com.tumbleweedlabs.OutpostDrive).
    #[arg(long)]
    pub no_dbus: bool,

    /// Override the session D-Bus well-known bus name.
    #[arg(long, default_value = DBUS_WELL_KNOWN_NAME)]
    pub dbus_name: String,

    /// Override tray suppression mode (auto | always | never).
    #[arg(long, value_enum)]
    pub tray_mode: Option<CliTrayMode>,

    /// Override path to ~/.config/omarchy/shell.json for live watch.
    #[arg(long)]
    pub omarchy_shell_json: Option<PathBuf>,

    /// Override path to the omarchy-shell binary.
    #[arg(long, default_value = DEFAULT_OMARCHY_SHELL_BIN)]
    pub omarchy_shell_bin: PathBuf,

    /// Disable org.freedesktop.login1 PrepareForSleep D-Bus subscription.
    #[arg(long)]
    pub no_sleep_listener: bool,
}

/// Arguments for `outpost-drive mount`.
#[derive(Debug, Args)]
pub struct MountArgs {
    /// Target mountpoint (informational; daemon mounts its configured mountpoint).
    #[arg(long)]
    pub mountpoint: Option<PathBuf>,
}

/// Arguments for `outpost-drive unmount`.
#[derive(Debug, Args)]
pub struct UnmountArgs {
    /// Override mountpoint for fallback/stale-only unmount.
    #[arg(long)]
    pub mountpoint: Option<PathBuf>,

    /// Only clean up stale/orphaned FUSE mounts (ENOTCONN), leaving healthy mounts untouched.
    /// Used by systemd ExecStartPre idempotent stale-mount pre-flight.
    #[arg(long)]
    pub stale_only: bool,
}

/// Arguments for `outpost-drive open-ui`.
#[derive(Debug, Args)]
pub struct OpenUiArgs {
    /// Initial tab to display or focus.
    #[arg(long, value_enum, default_value_t = CliUiTab::Status)]
    pub tab: CliUiTab,

    /// Override path to omarchy-shell binary.
    #[arg(long)]
    pub omarchy_shell_bin: Option<PathBuf>,

    /// Override path to Offline Manager UI binary (default: outpost-drive-ui).
    #[arg(long)]
    pub ui_bin: Option<PathBuf>,
}

/// Executes a parsed [`Cli`] command.
pub async fn run_cli(cli: Cli) -> Result<()> {
    let config_path = match cli.config {
        Some(p) => p,
        None => default_config_path()?,
    };
    let socket_path = match cli.socket {
        Some(p) => p,
        None => default_socket_path()?,
    };

    match cli.command {
        Command::Login(args) => run_login(args, &config_path, &socket_path, cli.json).await,
        Command::Logout(args) => run_logout(args, &config_path, &socket_path, cli.json).await,
        Command::Status(args) => run_status(args, &config_path, &socket_path, cli.json).await,
        Command::Offline(args) => run_offline(args, &socket_path, cli.json).await,
        Command::FreeUpSpace(args) => run_free_up_space(args, &socket_path, cli.json).await,
        Command::Cache { command } => {
            run_cache(command, &config_path, &socket_path, cli.json).await
        }
        Command::Conflicts { command } => run_conflicts(command, &socket_path, cli.json).await,
        Command::Share { command } => run_share(command, &socket_path, cli.json).await,
        Command::Sync { command } => run_sync(command, &socket_path, cli.json).await,
        Command::Daemon(args) => {
            let mut opts = DaemonOptions::new(config_path, socket_path);
            opts.mountpoint = args.mountpoint;
            opts.server_url = args.server;
            opts.user_id = args.user_id;
            opts.ca_cert_path = args.ca_cert;
            opts.allow_file_keystore = args.allow_file_keystore;
            opts.keystore_path = args.keystore_path;
            opts.systemd_credential_name = args.systemd_credential;
            opts.passphrase_env = args.passphrase_env;
            opts.enable_dbus = !args.no_dbus;
            opts.dbus_name = args.dbus_name;
            opts.tray_mode_override = args.tray_mode.map(Into::into);
            if args.omarchy_shell_json.is_some() {
                opts.omarchy_shell_json_path = args.omarchy_shell_json;
            }
            opts.omarchy_shell_bin = args.omarchy_shell_bin;
            opts.listen_prepare_for_sleep = !args.no_sleep_listener;
            run_daemon(opts).await
        }
        Command::Mount(args) => {
            let mut client = AsyncIpcClient::connect(&socket_path).await.map_err(|e| {
                CliError::DaemonUnreachable {
                    socket_path: socket_path.clone(),
                    message: e.to_string(),
                }
            })?;
            let res: MountControlResult = client
                .request_typed(IpcRequest::MountControl(MountControlParams {
                    command: MountControlCommand::Mount,
                    mountpoint: args.mountpoint.map(|p| p.display().to_string()),
                }))
                .await?;
            if cli.json {
                println!("{}", serde_json::to_string(&res)?);
            } else if res.mounted {
                println!("Mounted Outpost Drive at {}", res.mountpoint);
            } else {
                return Err(CliError::Config(format!(
                    "Outpost Drive is not mounted at {}",
                    res.mountpoint
                )));
            }
            Ok(())
        }
        Command::Unmount(args) => {
            if args.stale_only {
                let cfg = DriveAppConfig::load_or_default(&config_path)?;
                let mountpoint = match args.mountpoint {
                    Some(mp) => mp,
                    None => cfg.resolved_mountpoint()?,
                };
                let cleanup = outpost_drive_fuse::cleanup_stale_mount(&mountpoint)?;
                if cli.json {
                    println!(
                        "{}",
                        serde_json::json!({
                            "mountpoint": mountpoint.display().to_string(),
                            "cleanup": format!("{cleanup:?}"),
                        })
                    );
                }
                return Ok(());
            }

            match AsyncIpcClient::connect(&socket_path).await {
                Ok(mut client) => {
                    let res: MountControlResult = client
                        .request_typed(IpcRequest::MountControl(MountControlParams {
                            command: MountControlCommand::Unmount,
                            mountpoint: args.mountpoint.map(|p| p.display().to_string()),
                        }))
                        .await?;
                    if cli.json {
                        println!("{}", serde_json::to_string(&res)?);
                    } else if !res.mounted {
                        println!("Unmounted Outpost Drive at {}", res.mountpoint);
                    } else {
                        return Err(CliError::Config(format!(
                            "Outpost Drive is still mounted at {}",
                            res.mountpoint
                        )));
                    }
                    Ok(())
                }
                Err(_) => {
                    // Fallback when daemon is not running: unmount directly if mounted.
                    let cfg = DriveAppConfig::load_or_default(&config_path)?;
                    let mountpoint = match args.mountpoint {
                        Some(mp) => mp,
                        None => cfg.resolved_mountpoint()?,
                    };
                    let entries = outpost_drive_fuse::read_proc_mountinfo().unwrap_or_default();
                    if outpost_drive_fuse::find_mountinfo_entry(&entries, &mountpoint)
                        .is_some_and(|e| e.is_outpost_fuse())
                    {
                        outpost_drive_fuse::unmount_with_fusermount(&mountpoint)?;
                    }
                    if cli.json {
                        println!(
                            "{}",
                            serde_json::json!({
                                "mountpoint": mountpoint.display().to_string(),
                                "mounted": false,
                            })
                        );
                    } else {
                        println!("Unmounted Outpost Drive at {}", mountpoint.display());
                    }
                    Ok(())
                }
            }
        }
        Command::OpenUi(args) => {
            let opts = OpenUiOptions::new(
                args.tab.into(),
                socket_path,
                args.omarchy_shell_bin,
                args.ui_bin,
            );
            let outcome = run_open_ui(&opts).await?;
            if cli.json {
                println!("{}", serde_json::to_string(&outcome)?);
            }
            Ok(())
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn cli_parses_all_verbs_and_enforces_mutual_exclusions() {
        let parsed =
            Cli::try_parse_from(["outpost-drive", "open-ui", "--tab", "conflicts"]).unwrap();
        match parsed.command {
            Command::OpenUi(args) => assert_eq!(UiTab::from(args.tab), UiTab::Conflicts),
            other => panic!("expected OpenUi, got {other:?}"),
        }

        let stale = Cli::try_parse_from(["outpost-drive", "unmount", "--stale-only"]).unwrap();
        assert!(matches!(
            stale.command,
            Command::Unmount(UnmountArgs {
                stale_only: true,
                ..
            })
        ));

        // Login with headless options.
        let login = Cli::try_parse_from([
            "outpost-drive",
            "--json",
            "login",
            "--server",
            "https://cloud.example.test",
            "--ca-cert",
            "/tmp/ca.pem",
            "--no-browser",
            "--allow-file-keystore",
            "--passphrase-stdin",
        ])
        .unwrap();
        assert!(login.json);
        assert!(matches!(login.command, Command::Login(_)));

        // Logout mutual exclusion between --export-unsaved and --discard.
        assert!(
            Cli::try_parse_from(["outpost-drive", "logout", "--export-unsaved", "/tmp/b"]).is_ok()
        );
        assert!(Cli::try_parse_from(["outpost-drive", "logout", "--export-unsaved"]).is_ok());
        assert!(Cli::try_parse_from(["outpost-drive", "logout", "--discard"]).is_ok());
        assert!(Cli::try_parse_from([
            "outpost-drive",
            "logout",
            "--export-unsaved",
            "/tmp/b",
            "--discard"
        ])
        .is_err());

        // Status --watch --json.
        let st = Cli::try_parse_from(["outpost-drive", "status", "--watch", "--json"]).unwrap();
        assert!(st.json);
        assert!(matches!(
            st.command,
            Command::Status(StatusArgs { watch: true })
        ));

        // Offline list vs paths.
        assert!(matches!(
            Cli::try_parse_from(["outpost-drive", "offline", "list"])
                .unwrap()
                .command,
            Command::Offline(OfflineArgs {
                command: Some(OfflineSubcommand::List),
                ..
            })
        ));
        let off_paths =
            Cli::try_parse_from(["outpost-drive", "offline", "Notes/a.md", "Docs"]).unwrap();
        match off_paths.command {
            Command::Offline(args) => {
                assert!(args.command.is_none());
                assert_eq!(args.paths.len(), 2);
            }
            other => panic!("expected Offline, got {other:?}"),
        }

        // Unified free-up-space with and without path.
        assert!(Cli::try_parse_from(["outpost-drive", "free-up-space"]).is_ok());
        assert!(Cli::try_parse_from(["outpost-drive", "free-up-space", "Notes/a.md"]).is_ok());

        // Cache status & limit.
        assert!(Cli::try_parse_from(["outpost-drive", "cache", "status"]).is_ok());
        assert!(Cli::try_parse_from(["outpost-drive", "cache", "limit", "5GiB"]).is_ok());

        // Conflicts list/show/open/resolve (single and --all) with strict ArgGroups.
        assert!(Cli::try_parse_from(["outpost-drive", "conflicts", "list"]).is_ok());
        assert!(Cli::try_parse_from(["outpost-drive", "conflicts", "show", "cnf_1"]).is_ok());
        assert!(
            Cli::try_parse_from(["outpost-drive", "conflicts", "open", "cnf_1", "--mine"]).is_ok()
        );
        assert!(
            Cli::try_parse_from(["outpost-drive", "conflicts", "open", "cnf_1", "--server"])
                .is_ok()
        );
        assert!(Cli::try_parse_from(["outpost-drive", "conflicts", "open", "cnf_1"]).is_err());
        assert!(Cli::try_parse_from([
            "outpost-drive",
            "conflicts",
            "open",
            "cnf_1",
            "--mine",
            "--server"
        ])
        .is_err());
        assert!(Cli::try_parse_from([
            "outpost-drive",
            "conflicts",
            "resolve",
            "cnf_1",
            "--keep-mine"
        ])
        .is_ok());
        assert!(Cli::try_parse_from([
            "outpost-drive",
            "conflicts",
            "resolve",
            "--all",
            "--keep-both"
        ])
        .is_ok());
        assert!(Cli::try_parse_from([
            "outpost-drive",
            "conflicts",
            "resolve",
            "cnf_1",
            "--all",
            "--keep-mine"
        ])
        .is_err());
        assert!(Cli::try_parse_from([
            "outpost-drive",
            "conflicts",
            "resolve",
            "cnf_1",
            "--keep-mine",
            "--keep-server"
        ])
        .is_err());
        assert!(Cli::try_parse_from([
            "outpost-drive",
            "conflicts",
            "resolve",
            "cnf_trash",
            "--confirm-trash"
        ])
        .is_ok());
        assert!(Cli::try_parse_from([
            "outpost-drive",
            "conflicts",
            "resolve",
            "cnf_trash",
            "--keep-file"
        ])
        .is_ok());
        assert!(Cli::try_parse_from([
            "outpost-drive",
            "conflicts",
            "resolve",
            "cnf_trash",
            "--confirm-trash",
            "--keep-file"
        ])
        .is_err());
        assert!(Cli::try_parse_from([
            "outpost-drive",
            "conflicts",
            "resolve",
            "cnf_trash",
            "--confirm-trash",
            "--keep-mine"
        ])
        .is_err());

        // Share create/list/revoke (never accepting password as CLI value).
        assert!(Cli::try_parse_from([
            "outpost-drive",
            "share",
            "create",
            "Notes/a.md",
            "--expires",
            "24h",
            "--password",
            "--label",
            "Review",
            "--copy"
        ])
        .is_ok());
        assert!(Cli::try_parse_from(["outpost-drive", "share", "list"]).is_ok());
        assert!(Cli::try_parse_from(["outpost-drive", "share", "revoke", "shr_1"]).is_ok());

        // Sync pause/resume/now [path].
        assert!(Cli::try_parse_from(["outpost-drive", "sync", "pause"]).is_ok());
        assert!(Cli::try_parse_from(["outpost-drive", "sync", "resume"]).is_ok());
        assert!(Cli::try_parse_from(["outpost-drive", "sync", "now"]).is_ok());
        assert!(Cli::try_parse_from(["outpost-drive", "sync", "now", "Notes"]).is_ok());

        // Must never expose an install-menu subcommand (ADR-0039 / Ticket #1295).
        assert!(Cli::try_parse_from(["outpost-drive", "install-menu"]).is_err());
    }
}

//! Extensible `clap` CLI definition for `outpost-drive` (Ticket #1295 / ADR-0039).
//!
//! Structured cleanly so Ticket #1296 adds `login`, `logout`, `status`, `offline`,
//! `free-up-space`, `cache`, `conflicts`, `share`, and `sync` without refactoring
//! the daemon, mount, unmount, or `open-ui` commands.

use std::path::PathBuf;

use clap::{Args, Parser, Subcommand, ValueEnum};
use outpost_drive_ipc::{
    default_socket_path, AsyncIpcClient, IpcRequest, MountControlCommand, MountControlParams,
    MountControlResult, TrayModeName, UiTab,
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
    fn cli_parses_daemon_mount_unmount_and_open_ui_tabs_without_install_menu() {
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

        // Must never expose an install-menu subcommand (ADR-0039 / Ticket #1295).
        assert!(Cli::try_parse_from(["outpost-drive", "install-menu"]).is_err());
    }
}

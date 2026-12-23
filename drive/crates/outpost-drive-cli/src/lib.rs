//! Outpost Drive CLI, resident FUSE3/sync/IPC daemon, systemd notify helper,
//! live Omarchy `tray_mode` suppression, and single `open-ui` launcher
//! (Tickets #1295, #1296 / ADR-0039).

pub mod cli;
pub mod commands;
pub mod config;
pub mod daemon;
pub mod dbus;
pub mod error;
pub mod lock;
pub mod logout;
pub mod open_ui;
pub mod parse;
pub mod prompt;
pub mod sd_notify;
pub mod tray_mode;

pub use cli::{run_cli, Cli, Command};
pub use error::{exit_codes, CliError, Result};

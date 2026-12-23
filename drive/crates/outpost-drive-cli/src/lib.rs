//! Outpost Drive CLI, resident FUSE3/sync/IPC daemon, systemd notify helper,
//! live Omarchy `tray_mode` suppression, and single `open-ui` launcher
//! (Ticket #1295 / ADR-0039).

pub mod cli;
pub mod config;
pub mod daemon;
pub mod dbus;
pub mod error;
pub mod lock;
pub mod open_ui;
pub mod sd_notify;
pub mod tray_mode;

pub use cli::{run_cli, Cli, Command};
pub use error::{CliError, Result};

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use clap::Parser;
use outpost_drive_ui::lifecycle::UiCliArgs;

fn main() {
    let args = UiCliArgs::parse();
    if let Err(err) = outpost_drive_ui::run(args) {
        eprintln!("outpost-drive-ui: {err}");
        std::process::exit(1);
    }
}

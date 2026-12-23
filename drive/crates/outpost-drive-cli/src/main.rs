//! `outpost-drive` binary entry point (Ticket #1295 / ADR-0039).

use std::process::ExitCode;

use clap::Parser;
use outpost_drive_cli::{run_cli, Cli};

#[tokio::main]
async fn main() -> ExitCode {
    let cli = Cli::parse();
    match run_cli(cli).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("outpost-drive: {err}");
            ExitCode::FAILURE
        }
    }
}

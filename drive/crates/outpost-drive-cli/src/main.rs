//! `outpost-drive` binary entry point (Tickets #1295, #1296 / ADR-0039).

use std::process::ExitCode;

use clap::Parser;
use outpost_drive_cli::{run_cli, Cli};

#[tokio::main]
async fn main() -> ExitCode {
    let cli = Cli::parse();
    let json = cli.json;
    match run_cli(cli).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            let code = err.exit_code();
            if json {
                let payload = serde_json::json!({
                    "ok": false,
                    "error": {
                        "code": err.code(),
                        "message": err.to_string(),
                        "exit_code": err.exit_code_u8(),
                    }
                });
                eprintln!("{payload}");
            } else {
                eprintln!("outpost-drive: {err}");
            }
            code
        }
    }
}

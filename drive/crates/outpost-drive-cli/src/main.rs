//! `outpost-drive` binary entry point (Tickets #1295, #1296 / ADR-0039).

use std::process::ExitCode;

use clap::error::ErrorKind;
use clap::Parser;
use outpost_drive_cli::{exit_codes, run_cli, Cli};

#[tokio::main]
async fn main() -> ExitCode {
    let cli = match Cli::try_parse() {
        Ok(parsed) => parsed,
        Err(err) => {
            if matches!(
                err.kind(),
                ErrorKind::DisplayHelp | ErrorKind::DisplayVersion
            ) {
                let _ = err.print();
                return ExitCode::SUCCESS;
            }
            let wants_json = std::env::args_os().any(|a| a == "--json");
            if wants_json {
                let payload = serde_json::json!({
                    "ok": false,
                    "error": {
                        "code": "invalid_argument",
                        "message": err.to_string().trim(),
                        "exit_code": exit_codes::INVALID_USAGE,
                    }
                });
                eprintln!("{payload}");
            } else {
                let _ = err.print();
            }
            return ExitCode::from(exit_codes::INVALID_USAGE);
        }
    };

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

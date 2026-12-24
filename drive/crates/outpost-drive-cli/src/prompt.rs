//! Safe terminal prompting (echo-disabled secret input without argv leaks),
//! interactive logout guard choice prompt, clipboard copy, and local file opener
//! helpers (Ticket #1296 / ADR-0039).

use std::io::{self, BufRead, IsTerminal, Write};
use std::path::Path;
use std::process::{Command, Stdio};

use zeroize::Zeroizing;

use crate::error::{CliError, Result};

/// User choice on the interactive `logout` unsaved-work prompt (ADR-0039).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogoutPromptChoice {
    WaitToSync,
    ExportAndSignOut,
    DiscardAndSignOut,
}

/// Reads a single line secret from stdin, trimming trailing `\r` / `\n`, into a
/// [`Zeroizing<String>`] so plaintext is zeroed on drop.
pub fn read_secret_line_from_reader<R: BufRead>(mut reader: R) -> Result<Zeroizing<String>> {
    let mut raw = Zeroizing::new(String::new());
    reader
        .read_line(&mut raw)
        .map_err(|source| CliError::Io { path: None, source })?;
    while raw.ends_with('\n') || raw.ends_with('\r') {
        raw.pop();
    }
    if raw.is_empty() {
        return Err(CliError::InvalidArgument(
            "secret input must not be empty".to_string(),
        ));
    }
    Ok(raw)
}

/// Prompts for a secret on a TTY with terminal echo disabled (via safe `rustix::termios`,
/// zero `unsafe`), or reads directly from piped stdin when `force_stdin` is true or stdin
/// is not a TTY.
pub fn read_secret(prompt_label: &str, force_stdin: bool) -> Result<Zeroizing<String>> {
    let stdin = io::stdin();
    if force_stdin || !stdin.is_terminal() {
        return read_secret_line_from_reader(stdin.lock());
    }

    let mut stderr = io::stderr();
    write!(stderr, "{prompt_label}").map_err(|source| CliError::Io { path: None, source })?;
    stderr
        .flush()
        .map_err(|source| CliError::Io { path: None, source })?;

    #[cfg(unix)]
    let _echo_guard = TerminalEchoGuard::disable(&stdin)?;

    let secret = read_secret_line_from_reader(stdin.lock());
    let _ = writeln!(stderr);
    secret
}

#[cfg(unix)]
struct TerminalEchoGuard<'a> {
    fd: &'a io::Stdin,
    original: rustix::termios::Termios,
}

#[cfg(unix)]
impl<'a> TerminalEchoGuard<'a> {
    fn disable(stdin: &'a io::Stdin) -> Result<Self> {
        use rustix::termios::{tcgetattr, tcsetattr, LocalModes, OptionalActions};
        let orig = tcgetattr(stdin).map_err(|err| CliError::Io {
            path: None,
            source: io::Error::from_raw_os_error(err.raw_os_error()),
        })?;
        let mut no_echo = orig.clone();
        no_echo.local_modes.remove(LocalModes::ECHO);
        tcsetattr(stdin, OptionalActions::Now, &no_echo).map_err(|err| CliError::Io {
            path: None,
            source: io::Error::from_raw_os_error(err.raw_os_error()),
        })?;
        Ok(Self {
            fd: stdin,
            original: orig,
        })
    }
}

#[cfg(unix)]
impl Drop for TerminalEchoGuard<'_> {
    fn drop(&mut self) {
        let _ = rustix::termios::tcsetattr(
            self.fd,
            rustix::termios::OptionalActions::Now,
            &self.original,
        );
    }
}

/// Prompts interactively for the three ADR-0039 logout options after sign-out was
/// refused. `refusal` says what would be lost, up to its first `;` (the rest lists
/// CLI flags, which the options below replace).
pub fn prompt_logout_choice(
    refusal: &str,
    default_backup_dir: &Path,
) -> Result<LogoutPromptChoice> {
    let stdin = io::stdin();
    let stderr = io::stderr();
    prompt_logout_choice_with_io(refusal, default_backup_dir, stdin.lock(), stderr.lock())
}

/// Deterministic testable core for [`prompt_logout_choice`].
pub fn prompt_logout_choice_with_io<R: BufRead, W: Write>(
    refusal: &str,
    default_backup_dir: &Path,
    mut reader: R,
    mut writer: W,
) -> Result<LogoutPromptChoice> {
    let summary = refusal.split(';').next().unwrap_or(refusal);
    writeln!(writer, "{summary}.").map_err(|source| CliError::Io { path: None, source })?;
    writeln!(
        writer,
        "  [1] Cancel sign-out (Pending Changes keep syncing; .git folders never do)"
    )
    .map_err(|source| CliError::Io { path: None, source })?;
    writeln!(
        writer,
        "  [2] Export copies to {}/ and sign out",
        default_backup_dir.display()
    )
    .map_err(|source| CliError::Io { path: None, source })?;
    writeln!(writer, "  [3] Discard & sign out")
        .map_err(|source| CliError::Io { path: None, source })?;

    for _ in 0..3 {
        write!(writer, "Choose [1/2/3] (default 1): ")
            .map_err(|source| CliError::Io { path: None, source })?;
        writer
            .flush()
            .map_err(|source| CliError::Io { path: None, source })?;

        let mut line = String::new();
        let n = reader
            .read_line(&mut line)
            .map_err(|source| CliError::Io { path: None, source })?;
        if n == 0 {
            return Ok(LogoutPromptChoice::WaitToSync);
        }
        match line.trim().to_ascii_lowercase().as_str() {
            "" | "1" | "w" | "wait" => return Ok(LogoutPromptChoice::WaitToSync),
            "2" | "e" | "export" => return Ok(LogoutPromptChoice::ExportAndSignOut),
            "3" | "d" | "discard" => return Ok(LogoutPromptChoice::DiscardAndSignOut),
            _ => {
                let _ = writeln!(writer, "Please enter 1, 2, or 3.");
            }
        }
    }

    Ok(LogoutPromptChoice::WaitToSync)
}

/// Copies `text` to the desktop clipboard using an available clipboard utility.
///
/// Honors `OUTPOST_DRIVE_CLIPBOARD_CMD` (path to an executable accepting stdin) for
/// deterministic testing; otherwise probes `wl-copy`, `xclip`, `xsel`, and `pbcopy`.
pub fn copy_to_clipboard(text: &str) -> bool {
    if let Ok(override_cmd) = std::env::var("OUTPOST_DRIVE_CLIPBOARD_CMD") {
        let trimmed = override_cmd.trim();
        if !trimmed.is_empty() {
            return pipe_to_command(trimmed, &[], text);
        }
    }

    let candidates: &[(&str, &[&str])] = if cfg!(target_os = "macos") {
        &[("pbcopy", &[])]
    } else {
        &[
            ("wl-copy", &[]),
            ("xclip", &["-selection", "clipboard"]),
            ("xsel", &["--clipboard", "--input"]),
        ]
    };

    for (bin, args) in candidates {
        if pipe_to_command(bin, args, text) {
            return true;
        }
    }
    false
}

fn pipe_to_command(bin: &str, args: &[&str], text: &str) -> bool {
    let Ok(mut child) = Command::new(bin)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    else {
        return false;
    };
    if let Some(mut stdin) = child.stdin.take() {
        if stdin.write_all(text.as_bytes()).is_err() {
            let _ = child.kill();
            let _ = child.wait();
            return false;
        }
    }
    child.wait().is_ok_and(|s| s.success())
}

/// Opens a local file path using the desktop's default handler (`xdg-open` on Linux,
/// `open` on macOS, or `OUTPOST_DRIVE_OPENER` when set for deterministic testing).
pub fn open_local_path(path: &Path) -> Result<()> {
    if !path.exists() {
        return Err(CliError::NotFound(format!(
            "file does not exist on disk: {}",
            path.display()
        )));
    }

    let opener = std::env::var("OUTPOST_DRIVE_OPENER")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            if cfg!(target_os = "macos") {
                "open".to_string()
            } else {
                "xdg-open".to_string()
            }
        });

    let status = Command::new(&opener)
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|source| CliError::Io {
            path: Some(Path::new(&opener).to_path_buf()),
            source,
        })?;

    if !status.success() {
        return Err(CliError::Config(format!(
            "{opener} failed to open {} (exit status: {status})",
            path.display()
        )));
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn logout_prompt_handles_all_three_choices_and_eof_safely() {
        let dir = Path::new("/home/alice/Outpost Drive (Unsaved Backup)");
        let refusal = "cannot sign out: 2 Pending Changes exist; pass --discard";

        let mut out = Vec::new();
        assert_eq!(
            prompt_logout_choice_with_io(refusal, dir, &b"1\n"[..], &mut out).unwrap(),
            LogoutPromptChoice::WaitToSync
        );
        let text = String::from_utf8(out).unwrap();
        assert!(text.contains("2 Pending Changes"));
        assert!(!text.contains("--discard"));
        assert!(text.contains("Outpost Drive (Unsaved Backup)"));

        let mut out2 = Vec::new();
        assert_eq!(
            prompt_logout_choice_with_io(refusal, dir, &b"2\n"[..], &mut out2).unwrap(),
            LogoutPromptChoice::ExportAndSignOut
        );

        let mut out3 = Vec::new();
        assert_eq!(
            prompt_logout_choice_with_io(refusal, dir, &b"3\n"[..], &mut out3).unwrap(),
            LogoutPromptChoice::DiscardAndSignOut
        );

        // EOF fails safe to WaitToSync (never silently discarding user work).
        let mut out4 = Vec::new();
        assert_eq!(
            prompt_logout_choice_with_io(refusal, dir, &b""[..], &mut out4).unwrap(),
            LogoutPromptChoice::WaitToSync
        );
    }

    #[test]
    fn secret_line_reader_trims_crlf_and_rejects_empty() {
        let s = read_secret_line_from_reader(&b"hunter2-pass\r\n"[..]).unwrap();
        assert_eq!(s.as_str(), "hunter2-pass");
        assert!(read_secret_line_from_reader(&b"\n"[..]).is_err());
    }
}

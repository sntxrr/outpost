//! Non-blocking argv-only folder opener (`xdg-open`) for tray `"Open ~/Outpost Drive"`.

use std::io;
use std::path::{Path, PathBuf};
use std::process::Stdio;

/// Default freedesktop opener binary on Linux.
pub const DEFAULT_XDG_OPEN_BIN: &str = "xdg-open";

/// Injectable seam for opening the active Outpost Drive mount folder.
pub trait FolderOpener: Send + Sync {
    fn open_folder(&self, path: &Path) -> io::Result<()>;
}

/// Real Linux folder opener invoking `xdg-open <path>` via argv (never a shell)
/// and reaping the child asynchronously so the resident daemon never accumulates zombies.
#[derive(Debug, Clone)]
pub struct XdgFolderOpener {
    bin: PathBuf,
}

impl XdgFolderOpener {
    pub fn new(bin: impl Into<PathBuf>) -> Self {
        Self { bin: bin.into() }
    }
}

impl Default for XdgFolderOpener {
    fn default() -> Self {
        Self::new(DEFAULT_XDG_OPEN_BIN)
    }
}

impl FolderOpener for XdgFolderOpener {
    fn open_folder(&self, path: &Path) -> io::Result<()> {
        let mut child = std::process::Command::new(&self.bin)
            .arg(path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;

        // Reap the short-lived `xdg-open` launcher in the background without blocking
        // the daemon or tray D-Bus loop.
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn_blocking(move || {
                let _ = child.wait();
            });
        } else {
            let _ = std::thread::Builder::new()
                .name("outpost-xdg-open-reap".to_string())
                .spawn(move || {
                    let _ = child.wait();
                });
        }
        Ok(())
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn xdg_folder_opener_spawns_argv_binary_without_blocking() {
        let opener = XdgFolderOpener::new("/bin/true");
        opener.open_folder(Path::new("/tmp")).unwrap();
    }

    #[test]
    fn xdg_folder_opener_returns_error_when_binary_missing() {
        let opener = XdgFolderOpener::new("/nonexistent-outpost-xdg-open-binary");
        let err = opener.open_folder(Path::new("/tmp")).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::NotFound);
    }
}

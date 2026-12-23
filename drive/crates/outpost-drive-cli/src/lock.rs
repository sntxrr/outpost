//! Single-instance advisory file lock (`flock`) for the Outpost Drive daemon
//! and single-instance Offline Manager UI launcher (Ticket #1295 / ADR-0039).

use std::fs::{File, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use outpost_drive_ipc::ensure_private_runtime_dir;

use crate::error::{CliError, Result};

/// Default daemon single-instance lock filename inside `$XDG_RUNTIME_DIR/outpost-drive/`.
pub const DAEMON_LOCK_FILENAME: &str = "daemon.lock";

/// Default Offline Manager UI single-instance lock filename.
pub const UI_LOCK_FILENAME: &str = "ui.lock";

/// Kernel-enforced non-blocking exclusive `flock` handle.
///
/// The lock is held for the lifetime of this guard and automatically released by
/// the kernel on drop or abrupt process termination (`SIGKILL`).
pub struct InstanceLock {
    path: PathBuf,
    _file: File,
}

impl InstanceLock {
    /// Attempts to acquire an exclusive non-blocking lock at `path`.
    ///
    /// Ensures the parent directory is `0700` owned by the current EUID and opens
    /// the lock file with mode `0600`. Returns [`CliError::AlreadyRunning`] if
    /// another live process holds the lock.
    pub fn acquire(path: impl Into<PathBuf>) -> Result<Self> {
        let path = path.into();
        if let Some(parent) = path.parent() {
            ensure_private_runtime_dir(parent)?;
        }

        let mut opts = OpenOptions::new();
        opts.create(true).read(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&path).map_err(|source| CliError::Io {
            path: Some(path.clone()),
            source,
        })?;

        #[cfg(unix)]
        {
            use rustix::fs::{flock, FlockOperation};
            match flock(&file, FlockOperation::NonBlockingLockExclusive) {
                Ok(()) => {}
                Err(err)
                    if err == rustix::io::Errno::WOULDBLOCK || err == rustix::io::Errno::AGAIN =>
                {
                    return Err(CliError::AlreadyRunning { path });
                }
                Err(err) => {
                    return Err(CliError::Io {
                        path: Some(path),
                        source: std::io::Error::from_raw_os_error(err.raw_os_error()),
                    });
                }
            }
        }

        let _ = file.set_len(0);
        let _ = file.seek(SeekFrom::Start(0));
        let _ = writeln!(file, "{}", std::process::id());
        let _ = file.flush();

        Ok(Self { path, _file: file })
    }

    /// Returns the lock file path.
    pub fn path(&self) -> &Path {
        &self.path
    }
}

#[cfg(all(test, unix))]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn instance_lock_prevents_second_acquire_until_dropped() {
        let tmp = tempfile::tempdir().unwrap();
        let lock_path = tmp.path().join("run").join(DAEMON_LOCK_FILENAME);

        let guard = InstanceLock::acquire(&lock_path).unwrap();
        let mode = std::fs::metadata(&lock_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);

        let second = InstanceLock::acquire(&lock_path);
        assert!(matches!(second, Err(CliError::AlreadyRunning { .. })));

        drop(guard);

        let reacquired = InstanceLock::acquire(&lock_path).unwrap();
        assert_eq!(reacquired.path(), lock_path.as_path());
    }
}

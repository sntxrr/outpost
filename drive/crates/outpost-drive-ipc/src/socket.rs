//! Runtime directory resolution, `0700`/`0600` permission hardening, and safe
//! stale Unix socket cleanup (Ticket #1295 / ADR-0039).

use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};

use crate::error::{IpcError, Result};

/// Default directory name inside `$XDG_RUNTIME_DIR`.
pub const RUNTIME_SUBDIR: &str = "outpost-drive";

/// Default IPC Unix domain socket filename inside `$XDG_RUNTIME_DIR/outpost-drive/`.
pub const SOCKET_FILENAME: &str = "ipc.sock";

/// Resolves `$XDG_RUNTIME_DIR/outpost-drive` from the current process environment.
///
/// Fails closed if `XDG_RUNTIME_DIR` is unset, empty, or not an absolute path
/// (matching the FreeDesktop XDG Base Directory Specification).
pub fn default_runtime_dir() -> Result<PathBuf> {
    let raw = std::env::var_os("XDG_RUNTIME_DIR");
    resolve_runtime_dir_from_env(raw.as_deref())
}

/// Deterministic helper for resolving the runtime directory from an env value.
pub fn resolve_runtime_dir_from_env(xdg_runtime_dir: Option<&OsStr>) -> Result<PathBuf> {
    let Some(raw) = xdg_runtime_dir.filter(|v| !v.is_empty()) else {
        return Err(IpcError::RuntimeDirUnavailable(
            "XDG_RUNTIME_DIR is not set; pass --socket <path> or set an absolute XDG_RUNTIME_DIR"
                .to_string(),
        ));
    };
    let base = Path::new(raw);
    if !base.is_absolute() {
        return Err(IpcError::RuntimeDirUnavailable(format!(
            "XDG_RUNTIME_DIR must be an absolute path, got {}",
            base.display()
        )));
    }
    Ok(base.join(RUNTIME_SUBDIR))
}

/// Resolves the canonical default IPC socket path: `$XDG_RUNTIME_DIR/outpost-drive/ipc.sock`.
pub fn default_socket_path() -> Result<PathBuf> {
    Ok(default_runtime_dir()?.join(SOCKET_FILENAME))
}

/// Creates (if missing) and verifies `dir` is a real directory owned by the current
/// effective UID with no group/world access.
///
/// Newly created directories are created with mode `0700`. Existing directories owned
/// by the current EUID are hardened to `0700` only if they are named `outpost-drive`
/// (the dedicated runtime subdir); other pre-existing parent directories (such as a
/// user-chosen `--socket` directory) must already disallow group/world access (`0700`)
/// without silently mutating unrelated directories like `$HOME`.
pub fn ensure_private_runtime_dir(dir: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};

        match fs::symlink_metadata(dir) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
                    return Err(IpcError::InsecurePath {
                        path: dir.to_path_buf(),
                        reason:
                            "runtime directory path must be a real directory, not a symlink or file"
                                .to_string(),
                    });
                }
                let euid = rustix::process::geteuid().as_raw();
                if meta.uid() != euid {
                    return Err(IpcError::InsecurePath {
                        path: dir.to_path_buf(),
                        reason: format!(
                            "runtime directory is owned by uid {}, expected {}",
                            meta.uid(),
                            euid
                        ),
                    });
                }
                let mode = meta.mode() & 0o777;
                if mode != 0o700 {
                    let is_dedicated_subdir = dir
                        .file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n == RUNTIME_SUBDIR);
                    if is_dedicated_subdir {
                        fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(
                            |source| IpcError::Io {
                                path: Some(dir.to_path_buf()),
                                source,
                            },
                        )?;
                    } else if (mode & 0o022) != 0 {
                        return Err(IpcError::InsecurePath {
                            path: dir.to_path_buf(),
                            reason: format!(
                                "custom socket parent directory has group/world write permissions ({mode:04o}); place the socket in a private 0700 directory"
                            ),
                        });
                    }
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                if let Some(parent) = dir.parent() {
                    if !parent.exists() {
                        fs::create_dir_all(parent).map_err(|source| IpcError::Io {
                            path: Some(parent.to_path_buf()),
                            source,
                        })?;
                    }
                }
                let mut builder = fs::DirBuilder::new();
                builder.mode(0o700);
                builder.create(dir).map_err(|source| IpcError::Io {
                    path: Some(dir.to_path_buf()),
                    source,
                })?;
                fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(|source| {
                    IpcError::Io {
                        path: Some(dir.to_path_buf()),
                        source,
                    }
                })?;
            }
            Err(source) => {
                return Err(IpcError::Io {
                    path: Some(dir.to_path_buf()),
                    source,
                });
            }
        }
        Ok(())
    }

    #[cfg(not(unix))]
    {
        fs::create_dir_all(dir).map_err(|source| IpcError::Io {
            path: Some(dir.to_path_buf()),
            source,
        })
    }
}

/// Prepares `socket_path` for binding:
/// 1. Ensures parent directory exists and is private (`0700`, owned by current EUID).
/// 2. If `socket_path` already exists:
///    - Rejects symlinks or non-socket files (never unlinks arbitrary files!).
///    - Probes whether a live listener answers on the socket; if so, returns
///      [`IpcError::SocketInUse`].
///    - Otherwise unlinks the stale socket file cleanly.
pub fn prepare_socket_path(socket_path: &Path) -> Result<()> {
    let parent = socket_path.parent().ok_or_else(|| {
        IpcError::InvalidRequest(format!(
            "socket path {} must have a parent directory",
            socket_path.display()
        ))
    })?;
    ensure_private_runtime_dir(parent)?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::{FileTypeExt, MetadataExt};
        use std::os::unix::net::UnixStream;

        match fs::symlink_metadata(socket_path) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.file_type().is_socket() {
                    return Err(IpcError::InsecurePath {
                        path: socket_path.to_path_buf(),
                        reason: "existing path is not a Unix domain socket".to_string(),
                    });
                }
                let euid = rustix::process::geteuid().as_raw();
                if meta.uid() != euid {
                    return Err(IpcError::InsecurePath {
                        path: socket_path.to_path_buf(),
                        reason: format!(
                            "existing socket is owned by uid {}, expected {}",
                            meta.uid(),
                            euid
                        ),
                    });
                }
                match UnixStream::connect(socket_path) {
                    Ok(_live) => {
                        return Err(IpcError::SocketInUse {
                            path: socket_path.to_path_buf(),
                        });
                    }
                    Err(err)
                        if matches!(
                            err.kind(),
                            std::io::ErrorKind::ConnectionRefused | std::io::ErrorKind::NotFound
                        ) =>
                    {
                        fs::remove_file(socket_path).map_err(|source| IpcError::Io {
                            path: Some(socket_path.to_path_buf()),
                            source,
                        })?;
                    }
                    Err(source) => {
                        return Err(IpcError::Io {
                            path: Some(socket_path.to_path_buf()),
                            source,
                        });
                    }
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(source) => {
                return Err(IpcError::Io {
                    path: Some(socket_path.to_path_buf()),
                    source,
                });
            }
        }
    }

    Ok(())
}

/// Hardens a bound Unix domain socket to mode `0600`.
#[cfg(unix)]
pub(crate) fn harden_socket_permissions(socket_path: &Path) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;

    fs::set_permissions(socket_path, fs::Permissions::from_mode(0o600)).map_err(|source| {
        IpcError::Io {
            path: Some(socket_path.to_path_buf()),
            source,
        }
    })
}

#[cfg(all(test, unix))]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::UnixListener;

    #[test]
    fn runtime_dir_rejects_unset_or_relative_xdg_runtime_dir() {
        assert!(matches!(
            resolve_runtime_dir_from_env(None),
            Err(IpcError::RuntimeDirUnavailable(_))
        ));
        assert!(matches!(
            resolve_runtime_dir_from_env(Some(OsStr::new(""))),
            Err(IpcError::RuntimeDirUnavailable(_))
        ));
        assert!(matches!(
            resolve_runtime_dir_from_env(Some(OsStr::new("relative/run"))),
            Err(IpcError::RuntimeDirUnavailable(_))
        ));

        let ok = resolve_runtime_dir_from_env(Some(OsStr::new("/run/user/1000"))).unwrap();
        assert_eq!(ok, PathBuf::from("/run/user/1000/outpost-drive"));
    }

    #[test]
    fn prepare_socket_path_sets_0700_dir_cleans_stale_socket_and_refuses_live_or_regular_file() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("outpost-drive");
        let sock = dir.join("ipc.sock");

        prepare_socket_path(&sock).unwrap();
        let dir_mode = fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(dir_mode, 0o700);

        // Live listener must be refused with SocketInUse.
        let listener = UnixListener::bind(&sock).unwrap();
        assert!(matches!(
            prepare_socket_path(&sock),
            Err(IpcError::SocketInUse { .. })
        ));
        drop(listener);

        // Stale socket left after listener drops must be removed cleanly.
        assert!(sock.exists());
        prepare_socket_path(&sock).unwrap();
        assert!(!sock.exists());

        // Regular file at socket path must be rejected (never silently deleted).
        fs::write(&sock, b"not-a-socket").unwrap();
        assert!(matches!(
            prepare_socket_path(&sock),
            Err(IpcError::InsecurePath { .. })
        ));
        assert!(sock.exists());
    }

    #[test]
    fn ensure_private_runtime_dir_rejects_symlink_and_does_not_chmod_unrelated_existing_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let target = tmp.path().join("real");
        fs::create_dir_all(&target).unwrap();
        let link = tmp.path().join("link");
        std::os::unix::fs::symlink(&target, &link).unwrap();

        assert!(matches!(
            ensure_private_runtime_dir(&link),
            Err(IpcError::InsecurePath { .. })
        ));

        // Pre-existing non-world-writable custom dir (0755) is accepted without mutating its mode.
        let custom = tmp.path().join("custom-dir");
        fs::create_dir_all(&custom).unwrap();
        fs::set_permissions(&custom, fs::Permissions::from_mode(0o755)).unwrap();
        ensure_private_runtime_dir(&custom).unwrap();
        assert_eq!(
            fs::metadata(&custom).unwrap().permissions().mode() & 0o777,
            0o755
        );

        // Group/world-writable custom dir (0777) is rejected cleanly.
        fs::set_permissions(&custom, fs::Permissions::from_mode(0o777)).unwrap();
        assert!(matches!(
            ensure_private_runtime_dir(&custom),
            Err(IpcError::InsecurePath { .. })
        ));
    }
}

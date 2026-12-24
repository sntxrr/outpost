//! Idempotent stale FUSE mount detection & cleanup (`ENOTCONN` + `/proc/self/mountinfo`
//! -> `fusermount3 -u` / `-uz`) and `fusermount3 >= 3.15` `AutoUnmount` capability probing
//! (Ticket #1293 / ADR-0039).

use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Command;

use crate::error::{FuseError, Result};

/// Minimum `fusermount3` version that allows unprivileged `auto_unmount` without
/// requiring `user_allow_other` in `/etc/fuse.conf`.
pub const MIN_AUTO_UNMOUNT_VERSION: (u32, u32) = (3, 15);

/// Parsed entry from Linux `/proc/self/mountinfo`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MountInfoEntry {
    pub mount_id: u64,
    pub parent_id: u64,
    pub mount_point: PathBuf,
    pub mount_options: Vec<String>,
    pub fs_type: String,
    pub source: String,
    pub super_options: Vec<String>,
}

impl MountInfoEntry {
    /// Returns `true` if this entry is any FUSE mount (`fuse`, `fuse.*`, `fuseblk`).
    pub fn is_fuse(&self) -> bool {
        self.fs_type == "fuse" || self.fs_type.starts_with("fuse.") || self.fs_type == "fuseblk"
    }

    /// Returns `true` if this entry matches an Outpost Drive FUSE mount.
    pub fn is_outpost_fuse(&self) -> bool {
        self.fs_type == "fuse.outpost" || (self.is_fuse() && self.source == "outpost-drive")
    }
}

/// Result of running idempotent stale-mount pre-flight cleanup.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StaleMountCleanup {
    /// Mountpoint had no stale FUSE mount (nothing needed).
    Clean,
    /// Stale FUSE mount was cleaned up cleanly via `fusermount3 -u`.
    UnmountedClean,
    /// Stale FUSE mount was busy and detached via `fusermount3 -uz`.
    UnmountedLazy,
    /// Mountpoint already hosts a healthy, live mount (NOT unmounted).
    ActiveHealthyMount,
}

/// Parses Linux `/proc/self/mountinfo` content, decoding kernel octal path escapes
/// such as `\040` for spaces (e.g. `~/Outpost Drive` -> `.../Outpost\040Drive`).
pub fn parse_mountinfo(content: &str) -> Vec<MountInfoEntry> {
    let mut entries = Vec::new();
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Some((left, right)) = trimmed.split_once(" - ") else {
            continue;
        };
        let left_fields: Vec<&str> = left.split(' ').filter(|s| !s.is_empty()).collect();
        let right_fields: Vec<&str> = right.split(' ').filter(|s| !s.is_empty()).collect();
        if left_fields.len() < 6 || right_fields.len() < 3 {
            continue;
        }
        let Ok(mount_id) = left_fields[0].parse::<u64>() else {
            continue;
        };
        let Ok(parent_id) = left_fields[1].parse::<u64>() else {
            continue;
        };
        let mount_point = PathBuf::from(unescape_mountinfo_field(left_fields[4]));
        let mount_options = left_fields[5]
            .split(',')
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .collect();
        let fs_type = unescape_mountinfo_field(right_fields[0]);
        let source = unescape_mountinfo_field(right_fields[1]);
        let super_options = right_fields[2]
            .split(',')
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .collect();

        entries.push(MountInfoEntry {
            mount_id,
            parent_id,
            mount_point,
            mount_options,
            fs_type,
            source,
            super_options,
        });
    }
    entries
}

/// Unescapes `/proc/self/mountinfo` octal sequences (`\040`, `\011`, `\012`, `\134`).
pub fn unescape_mountinfo_field(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 3 < bytes.len() {
            let b1 = bytes[i + 1];
            let b2 = bytes[i + 2];
            let b3 = bytes[i + 3];
            if (b'0'..=b'3').contains(&b1)
                && (b'0'..=b'7').contains(&b2)
                && (b'0'..=b'7').contains(&b3)
            {
                let val = ((b1 - b'0') << 6) | ((b2 - b'0') << 3) | (b3 - b'0');
                out.push(val);
                i += 4;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Reads and parses `/proc/self/mountinfo` on Linux.
pub fn read_proc_mountinfo() -> Result<Vec<MountInfoEntry>> {
    let path = PathBuf::from("/proc/self/mountinfo");
    let content = fs::read_to_string(&path).map_err(|source| FuseError::Io { path, source })?;
    Ok(parse_mountinfo(&content))
}

/// Finds the last (top-most) `/proc/self/mountinfo` entry matching `mountpoint`.
///
/// Uses lexical normalization so a stale `ENOTCONN` mountpoint (whose `canonicalize()`
/// would fail!) still matches accurately. If the parent directory is healthy, canonicalizes
/// only the parent to resolve symlinks (e.g. `/var/run` -> `/run`) without touching the
/// potentially stale mount leaf.
pub fn find_mountinfo_entry<'a>(
    entries: &'a [MountInfoEntry],
    mountpoint: &Path,
) -> Option<&'a MountInfoEntry> {
    let normalized = normalize_mountpoint_without_leaf_stat(mountpoint);
    entries
        .iter()
        .rev()
        .find(|entry| normalize_lexical(&entry.mount_point) == normalized)
}

/// Normalizes a mountpoint path without `stat`ing the leaf (which fails with `ENOTCONN`
/// on a dead FUSE mount). Canonicalizes the parent directory if accessible.
pub fn normalize_mountpoint_without_leaf_stat(mountpoint: &Path) -> PathBuf {
    let abs = if mountpoint.is_absolute() {
        mountpoint.to_path_buf()
    } else if let Ok(cwd) = std::env::current_dir() {
        cwd.join(mountpoint)
    } else {
        mountpoint.to_path_buf()
    };
    let lex = normalize_lexical(&abs);
    if let (Some(parent), Some(leaf)) = (lex.parent(), lex.file_name()) {
        if let Ok(canon_parent) = fs::canonicalize(parent) {
            return canon_parent.join(leaf);
        }
    }
    lex
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    if out.as_os_str().is_empty() {
        PathBuf::from("/")
    } else {
        out
    }
}

/// Returns `true` when `err` represents Linux `ENOTCONN` ("Transport endpoint is not connected"),
/// the kernel error returned when accessing a dead/stale FUSE mount.
pub fn is_enotconn(err: &std::io::Error) -> bool {
    #[cfg(target_os = "linux")]
    {
        err.raw_os_error() == Some(libc::ENOTCONN)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = err;
        false
    }
}

/// Probes `mountpoint` for `ENOTCONN` via `symlink_metadata` (`lstat`).
pub fn is_mountpoint_enotconn(mountpoint: &Path) -> bool {
    match fs::symlink_metadata(mountpoint) {
        Ok(_) => false,
        Err(err) => is_enotconn(&err),
    }
}

/// Parses `fusermount3 --version` output (e.g. `"fusermount3 version: 3.17.2"`) into
/// `(major, minor, patch)`.
pub fn parse_fusermount3_version(output: &str) -> Option<(u32, u32, u32)> {
    for token in output.split_whitespace() {
        let cleaned = token.trim_matches(|c: char| !c.is_ascii_digit() && c != '.');
        let mut parts = cleaned.split('.');
        let (Some(major_str), Some(minor_str)) = (parts.next(), parts.next()) else {
            continue;
        };
        let (Ok(major), Ok(minor)) = (major_str.parse::<u32>(), minor_str.parse::<u32>()) else {
            continue;
        };
        let patch = parts
            .next()
            .and_then(|p| p.parse::<u32>().ok())
            .unwrap_or(0);
        return Some((major, minor, patch));
    }
    None
}

/// Returns `true` when `fusermount3` version is `>= 3.15` (supporting unprivileged
/// `AutoUnmount` without `user_allow_other` in `/etc/fuse.conf`).
pub fn supports_unprivileged_auto_unmount(version: (u32, u32, u32)) -> bool {
    (version.0, version.1) >= MIN_AUTO_UNMOUNT_VERSION
}

/// Probes the installed `fusermount3` binary version, returning `None` if unavailable.
pub fn detect_fusermount3_version() -> Option<(u32, u32, u32)> {
    let bin = std::env::var_os("FUSERMOUNT_PATH")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("fusermount3"));
    let output = Command::new(bin).arg("--version").output().ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_fusermount3_version(&stdout).or_else(|| {
        let stderr = String::from_utf8_lossy(&output.stderr);
        parse_fusermount3_version(&stderr)
    })
}

/// Maximum stacked stale Outpost FUSE mount layers cleared in a single cleanup call.
const MAX_STALE_STACK_LAYERS: usize = 8;

/// Runs idempotent stale-mount detection & cleanup on `mountpoint`.
///
/// Checks both `lstat` (`ENOTCONN`) and `/proc/self/mountinfo`:
/// - If `mountpoint` is NOT `ENOTCONN` and NOT listed in `/proc/self/mountinfo`: returns
///   [`StaleMountCleanup::Clean`].
/// - If `mountpoint` is listed in `/proc/self/mountinfo` and `lstat` succeeds: returns
///   [`StaleMountCleanup::ActiveHealthyMount`] without touching the live mount.
/// - If `mountpoint` returns `ENOTCONN`: verifies the top-most mount at `mountpoint` is
///   an Outpost FUSE mount (`is_outpost_fuse()`) so unrelated FUSE mounts are never
///   unmounted, then cleans up (including stacked stale Outpost layers) via
///   `fusermount3 -u`, falling back to `fusermount3 -uz`. Safe to call repeatedly.
pub fn cleanup_stale_mount(mountpoint: &Path) -> Result<StaleMountCleanup> {
    let mut last_unmount: Option<StaleMountCleanup> = None;

    for _ in 0..MAX_STALE_STACK_LAYERS {
        let entries = read_proc_mountinfo()?;
        let mounted_entry = find_mountinfo_entry(&entries, mountpoint);
        let enotconn = is_mountpoint_enotconn(mountpoint);

        if !enotconn {
            return match (last_unmount, mounted_entry) {
                (Some(done), None) => Ok(done),
                (None, None) => Ok(StaleMountCleanup::Clean),
                (_, Some(_)) => Ok(StaleMountCleanup::ActiveHealthyMount),
            };
        }

        if let Some(entry) = mounted_entry {
            if !entry.is_outpost_fuse() {
                return Err(FuseError::StaleCleanupFailed {
                    path: mountpoint.to_path_buf(),
                    detail: format!(
                        "refusing to unmount non-Outpost stale mount (fs_type={}, source={})",
                        entry.fs_type, entry.source
                    ),
                });
            }
        } else {
            return Err(FuseError::StaleCleanupFailed {
                path: mountpoint.to_path_buf(),
                detail:
                    "mountpoint returned ENOTCONN but has no matching /proc/self/mountinfo entry"
                        .to_string(),
            });
        }

        let step = unmount_with_fusermount(mountpoint)?;
        last_unmount = Some(step);
    }

    if is_mountpoint_enotconn(mountpoint) {
        return Err(FuseError::StaleCleanupFailed {
            path: mountpoint.to_path_buf(),
            detail: format!(
                "mountpoint remained ENOTCONN after clearing {MAX_STALE_STACK_LAYERS} stacked mounts"
            ),
        });
    }

    Ok(last_unmount.unwrap_or(StaleMountCleanup::Clean))
}

/// Explicitly unmounts `mountpoint` using `fusermount3 -u`, falling back to `fusermount3 -uz`
/// (and `fusermount` if `fusermount3` is absent). Idempotent when already unmounted.
pub fn unmount_with_fusermount(mountpoint: &Path) -> Result<StaleMountCleanup> {
    let helper = resolve_fusermount_helper();

    let clean_out = Command::new(&helper)
        .arg("-u")
        .arg(mountpoint)
        .output()
        .map_err(|source| FuseError::Io {
            path: PathBuf::from(&helper),
            source,
        })?;
    if clean_out.status.success() {
        return Ok(StaleMountCleanup::UnmountedClean);
    }

    // Check if it already disappeared concurrently (idempotent).
    if !is_mountpoint_enotconn(mountpoint) {
        if let Ok(entries) = read_proc_mountinfo() {
            if find_mountinfo_entry(&entries, mountpoint).is_none() {
                return Ok(StaleMountCleanup::Clean);
            }
        }
    }

    // Busy or stubborn stale mount -> lazy detach (`-uz`).
    let lazy_out = Command::new(&helper)
        .arg("-uz")
        .arg(mountpoint)
        .output()
        .map_err(|source| FuseError::Io {
            path: PathBuf::from(&helper),
            source,
        })?;
    if lazy_out.status.success() {
        return Ok(StaleMountCleanup::UnmountedLazy);
    }

    let clean_err = String::from_utf8_lossy(&clean_out.stderr)
        .trim()
        .to_string();
    let lazy_err = String::from_utf8_lossy(&lazy_out.stderr).trim().to_string();
    Err(FuseError::StaleCleanupFailed {
        path: mountpoint.to_path_buf(),
        detail: format!("{helper} -u failed ({clean_err}); {helper} -uz failed ({lazy_err})"),
    })
}

fn resolve_fusermount_helper() -> String {
    if let Some(explicit) = std::env::var_os("FUSERMOUNT_PATH") {
        return explicit.to_string_lossy().into_owned();
    }
    for candidate in [
        "fusermount3",
        "/usr/bin/fusermount3",
        "/bin/fusermount3",
        "fusermount",
        "/usr/bin/fusermount",
        "/bin/fusermount",
    ] {
        if Command::new(candidate).arg("-V").output().is_ok() {
            return candidate.to_string();
        }
    }
    "fusermount3".to_string()
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    const SAMPLE_MOUNTINFO: &str = "\
302 241 0:42 / / rw,relatime - overlay overlay rw
304 302 0:53 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw
811 302 0:99 / /home/alice/Outpost\\040Drive rw,noatime - fuse.outpost outpost-drive rw,user_id=1000,group_id=1000
812 302 0:100 / /tmp/test\\040mount\\134dir rw,noatime - fuse.outpost outpost-drive rw
";

    #[test]
    fn parses_mountinfo_including_escaped_spaces_and_backslashes() {
        let entries = parse_mountinfo(SAMPLE_MOUNTINFO);
        assert_eq!(entries.len(), 4);

        let drive = &entries[2];
        assert_eq!(drive.mount_id, 811);
        assert_eq!(
            drive.mount_point,
            PathBuf::from("/home/alice/Outpost Drive")
        );
        assert_eq!(drive.fs_type, "fuse.outpost");
        assert_eq!(drive.source, "outpost-drive");
        assert!(drive.mount_options.contains(&"noatime".to_string()));
        assert!(drive.is_fuse());
        assert!(drive.is_outpost_fuse());

        let escaped = &entries[3];
        assert_eq!(escaped.mount_point, PathBuf::from(r"/tmp/test mount\dir"));

        let found = find_mountinfo_entry(&entries, Path::new("/home/alice/Outpost Drive/"))
            .expect("should match trailing-slash mountpoint");
        assert_eq!(found.mount_id, 811);
    }

    #[test]
    fn parses_fusermount3_versions_and_checks_3_15_auto_unmount_threshold() {
        assert_eq!(
            parse_fusermount3_version("fusermount3 version: 3.17.2\n"),
            Some((3, 17, 2))
        );
        assert_eq!(
            parse_fusermount3_version("fusermount3 version: 3.15.0"),
            Some((3, 15, 0))
        );
        assert_eq!(
            parse_fusermount3_version("fusermount3 version: 3.14.1"),
            Some((3, 14, 1))
        );
        assert_eq!(
            parse_fusermount3_version("fusermount3 version: 3.10.5"),
            Some((3, 10, 5))
        );
        assert_eq!(parse_fusermount3_version("invalid output"), None);

        assert!(supports_unprivileged_auto_unmount((3, 17, 2)));
        assert!(supports_unprivileged_auto_unmount((3, 15, 0)));
        assert!(supports_unprivileged_auto_unmount((4, 0, 0)));
        assert!(!supports_unprivileged_auto_unmount((3, 14, 9)));
        assert!(!supports_unprivileged_auto_unmount((3, 10, 5)));
        assert!(!supports_unprivileged_auto_unmount((2, 9, 9)));
    }

    #[test]
    fn cleanup_stale_mount_is_idempotent_on_clean_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let mountpoint = tmp.path().join("Outpost Drive");
        fs::create_dir_all(&mountpoint).unwrap();

        assert_eq!(
            cleanup_stale_mount(&mountpoint).unwrap(),
            StaleMountCleanup::Clean
        );
        assert_eq!(
            cleanup_stale_mount(&mountpoint).unwrap(),
            StaleMountCleanup::Clean
        );
    }
}

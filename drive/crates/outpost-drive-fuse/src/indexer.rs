//! Desktop indexer exclusions for Linux mounts (Ticket #1294 / ADR-0039):
//! - GNOME LocalSearch / Tracker: hidden virtual 0-byte read-only `.trackerignore`
//!   at the FUSE mount root ([`TrackerIgnoreVirtualEntryProvider`]).
//! - KDE Baloo: excludes the mount path in `~/.config/baloofilerc` using
//!   `balooctl6 config add excludeFolders <mount>` when available (bounded by a
//!   timeout so a hung Baloo never stalls mount), with a safe, idempotent atomic
//!   KConfig fallback (preserving symlinks, file permissions, `sync_all`, all
//!   existing sections/groups, and KDE two-layer KConfig list escaping).

use std::ffi::OsStr;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use crate::error::{FuseError, Result};
use crate::hooks::{VirtualEntryProvider, VirtualFileEntry};

/// Hidden marker file recognized by GNOME LocalSearch (Tracker) to skip indexing
/// the directory tree rooted at the Outpost Drive FUSE mount.
pub const TRACKER_IGNORE_FILENAME: &str = ".trackerignore";

const BALOOCTL_TIMEOUT: Duration = Duration::from_secs(5);
const BALOOCTL_POLL_STEP: Duration = Duration::from_millis(25);

/// [`VirtualEntryProvider`] synthesizing the hidden 0-byte read-only (`0o444`)
/// `.trackerignore` file at the FUSE mount root for GNOME LocalSearch.
#[derive(Debug, Default, Clone, Copy)]
pub struct TrackerIgnoreVirtualEntryProvider;

impl VirtualEntryProvider for TrackerIgnoreVirtualEntryProvider {
    fn root_virtual_files(&self) -> Vec<VirtualFileEntry> {
        vec![VirtualFileEntry::empty_readonly(TRACKER_IGNORE_FILENAME)]
    }
}

/// Outcome of ensuring the Outpost Drive mount path is excluded from KDE Baloo.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BalooExclusionOutcome {
    /// Mount path was already present in `baloofilerc`; no changes made.
    AlreadyExcluded,
    /// Mount path was added via `balooctl6 config add excludeFolders <mount>`.
    AddedViaBalooctl6,
    /// Mount path was added via the safe KConfig `baloofilerc` fallback writer.
    AddedViaConfigFile,
}

/// Result of attempting `balooctl6 config add excludeFolders <mount>`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BalooCommandStatus {
    /// `balooctl6` exited with status 0.
    Success,
    /// `balooctl6` binary was not found on `PATH`.
    NotFound,
    /// `balooctl6` exited with a non-zero status or timed out.
    Failed,
}

/// Injectable runner for `balooctl6 config add excludeFolders <mount>`.
pub trait BalooCommandRunner: Send + Sync {
    fn add_exclude_folder(&self, mountpoint: &Path) -> io::Result<BalooCommandStatus>;
}

/// Production [`BalooCommandRunner`] invoking `balooctl6 config add excludeFolders <mount>`
/// with a bounded timeout so a hung Baloo daemon never stalls startup.
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemBalooCommandRunner;

impl BalooCommandRunner for SystemBalooCommandRunner {
    fn add_exclude_folder(&self, mountpoint: &Path) -> io::Result<BalooCommandStatus> {
        let mut child = match Command::new("balooctl6")
            .args(["config", "add", "excludeFolders"])
            .arg(mountpoint)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            Ok(child) => child,
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                return Ok(BalooCommandStatus::NotFound);
            }
            Err(err) => return Err(err),
        };

        let deadline = Instant::now() + BALOOCTL_TIMEOUT;
        loop {
            if let Some(status) = child.try_wait()? {
                return Ok(if status.success() {
                    BalooCommandStatus::Success
                } else {
                    BalooCommandStatus::Failed
                });
            }
            let now = Instant::now();
            if now >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                return Ok(BalooCommandStatus::Failed);
            }
            std::thread::sleep(BALOOCTL_POLL_STEP.min(deadline.saturating_duration_since(now)));
        }
    }
}

/// Resolves `$XDG_CONFIG_HOME/baloofilerc` (falling back to `$HOME/.config/baloofilerc`).
pub fn resolve_baloofilerc_path() -> Result<PathBuf> {
    let home = std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    let xdg_config = std::env::var_os("XDG_CONFIG_HOME");
    resolve_baloofilerc_from_env(xdg_config.as_deref(), home.as_deref())
}

/// Deterministic helper resolving `baloofilerc` path from explicit env values.
pub fn resolve_baloofilerc_from_env(
    xdg_config_home: Option<&OsStr>,
    home: Option<&Path>,
) -> Result<PathBuf> {
    if let Some(raw) = xdg_config_home {
        let p = Path::new(raw);
        if !raw.is_empty() && p.is_absolute() {
            return Ok(p.join("baloofilerc"));
        }
    }
    let home = home.filter(|p| p.is_absolute()).ok_or_else(|| {
        FuseError::InvalidConfig {
            detail: "cannot resolve baloofilerc: neither absolute XDG_CONFIG_HOME nor absolute HOME is set".to_string(),
        }
    })?;
    Ok(home.join(".config").join("baloofilerc"))
}

/// Ensures `mountpoint` is excluded in `~/.config/baloofilerc` using `balooctl6` when
/// available and falling back to safe, atomic KConfig file editing without removing
/// existing user-added exclusions.
pub fn ensure_baloo_excluded(mountpoint: &Path) -> Result<BalooExclusionOutcome> {
    let config_path = resolve_baloofilerc_path()?;
    let home = std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    ensure_baloo_excluded_in(
        &config_path,
        home.as_deref(),
        mountpoint,
        &SystemBalooCommandRunner,
    )
}

/// Testable entry point for [`ensure_baloo_excluded`] operating on an explicit
/// `baloofilerc` path, optional `HOME`, and injectable [`BalooCommandRunner`].
pub fn ensure_baloo_excluded_in(
    config_path: &Path,
    home: Option<&Path>,
    mountpoint: &Path,
    runner: &dyn BalooCommandRunner,
) -> Result<BalooExclusionOutcome> {
    if !mountpoint.is_absolute() {
        return Err(FuseError::InvalidConfig {
            detail: format!(
                "Baloo exclusion mountpoint must be an absolute path: {}",
                mountpoint.display()
            ),
        });
    }
    if mountpoint.to_str().is_none() {
        return Err(FuseError::InvalidConfig {
            detail: "Baloo exclusion mountpoint must be valid UTF-8 for KConfig".to_string(),
        });
    }

    let existing = read_optional_file(config_path)?;
    if baloofilerc_contains_excluded_folder(&existing, mountpoint, home) {
        return Ok(BalooExclusionOutcome::AlreadyExcluded);
    }

    // Prefer `balooctl6 config add excludeFolders <mount>` when available.
    if let Ok(BalooCommandStatus::Success) = runner.add_exclude_folder(mountpoint) {
        let after = read_optional_file(config_path)?;
        if baloofilerc_contains_excluded_folder(&after, mountpoint, home) {
            return Ok(BalooExclusionOutcome::AddedViaBalooctl6);
        }
    }

    // Safe, idempotent KConfig fallback preserving every existing section, symlink,
    // permission mode, and user exclusion.
    let current = read_optional_file(config_path)?;
    let Some(updated) = add_folder_to_baloofilerc_content_checked(&current, mountpoint, home)?
    else {
        return Ok(BalooExclusionOutcome::AlreadyExcluded);
    };
    write_atomic_text_file_preserving_target(config_path, &updated)?;
    Ok(BalooExclusionOutcome::AddedViaConfigFile)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct KConfigFlags {
    env_expand: bool,
    immutable: bool,
}

fn parse_kconfig_group_header(trimmed: &str) -> Option<(&str, KConfigFlags)> {
    if !trimmed.starts_with('[') || !trimmed.ends_with(']') {
        return None;
    }
    if let Some((group_part, suffix)) = trimmed.rsplit_once("][$") {
        let group_name = group_part.strip_prefix('[')?;
        let flags_str = suffix.strip_suffix(']')?;
        return Some((group_name, parse_kconfig_flag_chars(flags_str)));
    }
    let group_name = trimmed.strip_prefix('[')?.strip_suffix(']')?;
    Some((
        group_name,
        KConfigFlags {
            env_expand: false,
            immutable: false,
        },
    ))
}

fn parse_kconfig_key(raw_key: &str) -> (&str, KConfigFlags) {
    let trimmed = raw_key.trim();
    if let Some((base, rest)) = trimmed.rsplit_once("[$") {
        if let Some(flags_str) = rest.strip_suffix(']') {
            return (base.trim_end(), parse_kconfig_flag_chars(flags_str));
        }
    }
    (
        trimmed,
        KConfigFlags {
            env_expand: false,
            immutable: false,
        },
    )
}

fn parse_kconfig_flag_chars(flags_str: &str) -> KConfigFlags {
    KConfigFlags {
        env_expand: flags_str.contains('e'),
        immutable: flags_str.contains('i'),
    }
}

/// Returns `true` if `content` (a `baloofilerc` KConfig file) already excludes `mountpoint`
/// under any `[General]` (or `[General][$...]`) group's `exclude folders` (including
/// `[$e]`, `[$i]`, `[$ie]`, `[$ei]`), matching both literal absolute paths and
/// `$HOME`-expanded paths regardless of trailing slash.
pub fn baloofilerc_contains_excluded_folder(
    content: &str,
    mountpoint: &Path,
    home: Option<&Path>,
) -> bool {
    let Some(mount_utf8) = mountpoint.to_str() else {
        return false;
    };
    let target = normalize_folder_str(mount_utf8);
    let home_norm = home.and_then(|h| h.to_str()).map(normalize_folder_str);

    let mut in_general = false;
    for raw_line in content.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with(';') {
            continue;
        }
        if let Some((group_name, _flags)) = parse_kconfig_group_header(trimmed) {
            in_general = group_name == "General";
            continue;
        }
        if !in_general {
            continue;
        }
        if let Some((raw_key, value)) = raw_line.split_once('=') {
            let (base_key, flags) = parse_kconfig_key(raw_key);
            if base_key != "exclude folders" {
                continue;
            }
            for item in decode_kconfig_ini_list(value, flags.env_expand) {
                let expanded = expand_kconfig_home(&item, flags.env_expand, home_norm.as_deref());
                if normalize_folder_str(&expanded) == target {
                    return true;
                }
            }
        }
    }
    false
}

/// Pure KConfig updater that adds `mountpoint` to `[General]`'s `exclude folders[$e]`
/// (or existing `exclude folders`) list while preserving all existing comments, sections,
/// keys, and user-added exclusions verbatim.
///
/// Returns `None` if `mountpoint` is already excluded (idempotent no-op).
pub fn add_folder_to_baloofilerc_content(
    content: &str,
    mountpoint: &Path,
    home: Option<&Path>,
) -> Option<String> {
    add_folder_to_baloofilerc_content_checked(content, mountpoint, home)
        .ok()
        .flatten()
}

fn add_folder_to_baloofilerc_content_checked(
    content: &str,
    mountpoint: &Path,
    home: Option<&Path>,
) -> Result<Option<String>> {
    let Some(mount_utf8) = mountpoint.to_str() else {
        return Err(FuseError::InvalidConfig {
            detail: "Baloo exclusion mountpoint must be valid UTF-8".to_string(),
        });
    };
    if baloofilerc_contains_excluded_folder(content, mountpoint, home) {
        return Ok(None);
    }

    let mut lines: Vec<String> = content.lines().map(ToOwned::to_owned).collect();

    // Scan ALL `[General]` groups across the file (KConfig merges duplicate groups).
    let mut in_general = false;
    let mut general_immutable = false;
    let mut last_general_span: Option<(usize, usize)> = None;
    let mut current_general_start: Option<usize> = None;
    let mut exclude_target: Option<(usize, KConfigFlags)> = None;

    for (idx, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        if let Some((group_name, flags)) = parse_kconfig_group_header(trimmed) {
            if let Some(start) = current_general_start.take() {
                last_general_span = Some((start, idx));
            }
            in_general = group_name == "General";
            if in_general {
                current_general_start = Some(idx);
                if flags.immutable {
                    general_immutable = true;
                }
            }
            continue;
        }
        if in_general {
            if let Some((raw_key, _)) = line.split_once('=') {
                let (base_key, flags) = parse_kconfig_key(raw_key);
                if base_key == "exclude folders" {
                    // KConfig uses the last occurrence if duplicated in the same group.
                    exclude_target = Some((idx, flags));
                }
            }
        }
    }
    if let Some(start) = current_general_start.take() {
        last_general_span = Some((start, lines.len()));
    }

    if general_immutable || exclude_target.is_some_and(|(_, flags)| flags.immutable) {
        return Err(FuseError::InvalidConfig {
            detail: "baloofilerc [General]/exclude folders is marked immutable ([$i])".to_string(),
        });
    }

    if let Some((idx, flags)) = exclude_target {
        let formatted = format_kconfig_ini_folder(mount_utf8, home, flags.env_expand);
        let existing_line = &lines[idx];
        let (key_part, val_part) = existing_line.split_once('=').unwrap_or((existing_line, ""));
        let val_trimmed = val_part.trim_end();
        let new_line = if val_trimmed.is_empty() {
            format!("{key_part}={formatted}")
        } else if val_trimmed.ends_with(',') && !ends_with_escaped_comma(val_trimmed) {
            format!("{key_part}={val_trimmed}{formatted}")
        } else {
            format!("{key_part}={val_trimmed},{formatted}")
        };
        lines[idx] = new_line;
    } else if let Some((start, end)) = last_general_span {
        let formatted = format_kconfig_ini_folder(mount_utf8, home, true);
        let mut insert_at = end;
        while insert_at > start + 1 && lines[insert_at - 1].trim().is_empty() {
            insert_at -= 1;
        }
        lines.insert(insert_at, format!("exclude folders[$e]={formatted}"));
    } else {
        let formatted = format_kconfig_ini_folder(mount_utf8, home, true);
        if !lines.is_empty() && !lines.last().is_some_and(|l| l.trim().is_empty()) {
            lines.push(String::new());
        }
        lines.push("[General]".to_string());
        lines.push(format!("exclude folders[$e]={formatted}"));
    }

    let mut out = lines.join("\n");
    out.push('\n');
    Ok(Some(out))
}

fn read_optional_file(path: &Path) -> Result<String> {
    match fs::read_to_string(path) {
        Ok(s) => Ok(s),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(String::new()),
        Err(source) => Err(FuseError::Io {
            path: path.to_path_buf(),
            source,
        }),
    }
}

/// Resolves symlink chains (preserving symlinked dotfiles setups) so atomic rename
/// updates the symlink target in place rather than detaching the symlink.
fn resolve_write_target(path: &Path) -> Result<PathBuf> {
    let mut current = path.to_path_buf();
    for _ in 0..32 {
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => {
                let link_target = fs::read_link(&current).map_err(|source| FuseError::Io {
                    path: current.clone(),
                    source,
                })?;
                current = if link_target.is_absolute() {
                    link_target
                } else {
                    current
                        .parent()
                        .unwrap_or_else(|| Path::new("/"))
                        .join(link_target)
                };
            }
            Ok(_) => return Ok(current),
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(current),
            Err(source) => {
                return Err(FuseError::Io {
                    path: current,
                    source,
                });
            }
        }
    }
    Err(FuseError::InvalidConfig {
        detail: format!("symlink loop while resolving {}", path.display()),
    })
}

fn write_atomic_text_file_preserving_target(path: &Path, content: &str) -> Result<()> {
    let target = resolve_write_target(path)?;
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|source| FuseError::Io {
            path: parent.to_path_buf(),
            source,
        })?;
    }
    let existing_perms = fs::metadata(&target).ok().map(|m| m.permissions());
    let parent = target.parent().unwrap_or_else(|| Path::new("."));
    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("baloofilerc");
    let tmp_path = parent.join(format!(".{file_name}.outpost-{}.tmp", uuid::Uuid::new_v4()));

    let write_res = (|| -> io::Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;
        file.write_all(content.as_bytes())?;
        if let Some(perms) = existing_perms {
            file.set_permissions(perms)?;
        }
        file.sync_all()?;
        Ok(())
    })();
    if let Err(source) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(FuseError::Io {
            path: tmp_path,
            source,
        });
    }
    if let Err(source) = fs::rename(&tmp_path, &target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(FuseError::Io {
            path: target,
            source,
        });
    }
    Ok(())
}

fn normalize_folder_str(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed == "/" {
        return "/".to_string();
    }
    trimmed.trim_end_matches('/').to_string()
}

fn ends_with_escaped_comma(s: &str) -> bool {
    let Some(prefix) = s.strip_suffix(',') else {
        return false;
    };
    let backslashes = prefix.chars().rev().take_while(|&c| c == '\\').count();
    // In KConfig two-layer encoding, `\\,` (2 backslashes) or `\,` (1 backslash) escapes a comma,
    // whereas `\\\\,` (4 backslashes) is an escaped backslash followed by a separator comma.
    (backslashes % 4) != 0
}

/// Decodes a KConfig INI `QStringList` entry following KDE's exact two-layer KConfig
/// decoding order:
/// 1. `KConfigIniBackend::printableToString` (unescapes `\\` -> `\`, `\n`, `\r`, `\t`, `\s`)
/// 2. `KConfigGroup::deserializeList` (splits on unescaped `,`, unescaping `\,` -> `,` and `\\` -> `\`).
///
/// Also supports hand-edited single-backslash `\,` entries cleanly.
fn decode_kconfig_ini_list(raw_ini_value: &str, env_expand: bool) -> Vec<String> {
    // Layer 1: KConfig INI printableToString.
    let mut unescaped = String::with_capacity(raw_ini_value.len());
    let mut chars = raw_ini_value.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\\' {
            match chars.peek().copied() {
                Some('\\') => {
                    unescaped.push('\\');
                    chars.next();
                }
                Some('n') => {
                    unescaped.push('\n');
                    chars.next();
                }
                Some('r') => {
                    unescaped.push('\r');
                    chars.next();
                }
                Some('t') => {
                    unescaped.push('\t');
                    chars.next();
                }
                Some('s') => {
                    unescaped.push(' ');
                    chars.next();
                }
                Some(',') => {
                    // Hand-written `\,` in INI: preserve `\,` for Layer 2 list split.
                    unescaped.push('\\');
                    unescaped.push(',');
                    chars.next();
                }
                _ => unescaped.push('\\'),
            }
        } else {
            unescaped.push(ch);
        }
    }

    // Layer 2: KConfigGroup::deserializeList (comma split with `\,` and `\\`, plus `$$` if [$e]).
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut l2 = unescaped.chars().peekable();
    while let Some(ch) = l2.next() {
        if ch == '\\' {
            if let Some(&next) = l2.peek() {
                if next == ',' || next == '\\' {
                    cur.push(next);
                    l2.next();
                    continue;
                }
            }
            cur.push(ch);
        } else if ch == ',' {
            let trimmed = cur.trim();
            if !trimmed.is_empty() {
                out.push(trimmed.to_string());
            }
            cur.clear();
        } else if env_expand && ch == '$' && l2.peek() == Some(&'$') {
            cur.push('\0');
            l2.next();
        } else {
            cur.push(ch);
        }
    }
    let trimmed = cur.trim();
    if !trimmed.is_empty() {
        out.push(trimmed.to_string());
    }
    out
}

fn expand_kconfig_home(item: &str, env_expand: bool, home_norm: Option<&str>) -> String {
    let expanded = if env_expand {
        if let Some(home) = home_norm {
            if item == "$HOME" || item == "${HOME}" {
                home.to_string()
            } else if let Some(rest) = item.strip_prefix("$HOME/") {
                format!("{home}/{rest}")
            } else if let Some(rest) = item.strip_prefix("${HOME}/") {
                format!("{home}/{rest}")
            } else {
                item.to_string()
            }
        } else {
            item.to_string()
        }
    } else {
        item.to_string()
    };
    expanded.replace('\0', "$")
}

/// Formats `mountpoint` as a KConfig INI `QStringList` item (with trailing `/`),
/// using KDE's exact two-layer escaping (`serializeList` then `stringToPrintable`).
fn format_kconfig_ini_folder(mount_utf8: &str, home: Option<&Path>, env_expand: bool) -> String {
    let mount_str = normalize_folder_str(mount_utf8);
    let raw_value = if env_expand {
        if let Some(home_utf8) = home.and_then(|h| h.to_str()) {
            let home_norm = normalize_folder_str(home_utf8);
            if !home_norm.is_empty() && home_norm != "/" {
                if mount_str == home_norm {
                    "$HOME/".to_string()
                } else if let Some(rest) = mount_str
                    .strip_prefix(&home_norm)
                    .and_then(|r| r.strip_prefix('/'))
                {
                    let escaped_rest = escape_kconfig_env_dollars(rest);
                    format!("$HOME/{escaped_rest}/")
                } else {
                    let escaped = escape_kconfig_env_dollars(&mount_str);
                    if escaped == "/" {
                        "/".to_string()
                    } else {
                        format!("{escaped}/")
                    }
                }
            } else {
                let escaped = escape_kconfig_env_dollars(&mount_str);
                if escaped == "/" {
                    "/".to_string()
                } else {
                    format!("{escaped}/")
                }
            }
        } else {
            let escaped = escape_kconfig_env_dollars(&mount_str);
            if escaped == "/" {
                "/".to_string()
            } else {
                format!("{escaped}/")
            }
        }
    } else if mount_str == "/" {
        "/".to_string()
    } else {
        format!("{mount_str}/")
    };

    // Layer 1: KConfigGroup::serializeList (`\` -> `\\`, `,` -> `\,`)
    let mut layer1 = String::with_capacity(raw_value.len());
    for ch in raw_value.chars() {
        match ch {
            '\\' => layer1.push_str("\\\\"),
            ',' => layer1.push_str("\\,"),
            _ => layer1.push(ch),
        }
    }

    // Layer 2: KConfigIniBackend::stringToPrintable (`\` -> `\\`, control chars)
    let mut layer2 = String::with_capacity(layer1.len());
    for ch in layer1.chars() {
        match ch {
            '\\' => layer2.push_str("\\\\"),
            '\n' => layer2.push_str("\\n"),
            '\r' => layer2.push_str("\\r"),
            '\t' => layer2.push_str("\\t"),
            _ => layer2.push(ch),
        }
    }
    layer2
}

fn escape_kconfig_env_dollars(s: &str) -> String {
    s.replace('$', "$$")
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct StubRunner {
        status: BalooCommandStatus,
        calls: AtomicUsize,
        write_config_path: Option<PathBuf>,
        home: Option<PathBuf>,
    }

    impl BalooCommandRunner for StubRunner {
        fn add_exclude_folder(&self, mountpoint: &Path) -> io::Result<BalooCommandStatus> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if self.status == BalooCommandStatus::Success {
                if let Some(cfg) = &self.write_config_path {
                    let cur = fs::read_to_string(cfg).unwrap_or_default();
                    if let Some(next) =
                        add_folder_to_baloofilerc_content(&cur, mountpoint, self.home.as_deref())
                    {
                        fs::write(cfg, next)?;
                    }
                }
            }
            Ok(self.status)
        }
    }

    #[test]
    fn trackerignore_provider_synthesizes_zero_byte_readonly_entry() {
        let provider = TrackerIgnoreVirtualEntryProvider;
        let files = provider.root_virtual_files();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].name, ".trackerignore");
        assert!(files[0].data.is_empty());
        assert_eq!(files[0].mode, 0o444);
    }

    #[test]
    fn baloofilerc_fallback_preserves_existing_user_exclusions_and_is_idempotent() {
        let initial = "\
[Basic Settings]
Indexing-Enabled=true

[General]
dbVersion=2
exclude filters=*~,*.part
exclude folders[$e]=$HOME/Downloads/,/mnt/archive/work\\\\,comma/

[Other Section]
keep=yes
";
        let home = Path::new("/home/alice");
        let mount = Path::new("/home/alice/Outpost Drive");

        let updated = add_folder_to_baloofilerc_content(initial, mount, Some(home))
            .expect("should add mount path");
        assert!(updated.contains("[Basic Settings]\nIndexing-Enabled=true"));
        assert!(updated.contains("exclude filters=*~,*.part"));
        assert!(updated.contains("[Other Section]\nkeep=yes"));
        assert!(updated.contains(
            "exclude folders[$e]=$HOME/Downloads/,/mnt/archive/work\\\\,comma/,$HOME/Outpost Drive/"
        ));
        assert!(baloofilerc_contains_excluded_folder(
            &updated,
            mount,
            Some(home)
        ));
        assert!(baloofilerc_contains_excluded_folder(
            &updated,
            Path::new("/mnt/archive/work,comma"),
            Some(home)
        ));
        // Idempotent second call returns None.
        assert_eq!(
            add_folder_to_baloofilerc_content(&updated, mount, Some(home)),
            None
        );
    }

    #[test]
    fn baloofilerc_handles_commas_and_backslashes_with_kde_two_layer_escaping() {
        let home = Path::new("/home/alice");
        for mount in [
            Path::new("/mnt/work,backup/Outpost Drive"),
            Path::new(r"/mnt/back\slash/Outpost Drive"),
        ] {
            let updated =
                add_folder_to_baloofilerc_content("", mount, Some(home)).expect("should add");
            assert!(
                baloofilerc_contains_excluded_folder(&updated, mount, Some(home)),
                "mount={} updated={updated:?}",
                mount.display()
            );
            assert_eq!(
                add_folder_to_baloofilerc_content(&updated, mount, Some(home)),
                None,
                "must be idempotent for {}",
                mount.display()
            );
        }
    }

    #[test]
    fn baloofilerc_handles_kconfig_flags_duplicate_groups_and_immutability() {
        let home = Path::new("/home/alice");
        let mount = Path::new("/home/alice/Outpost Drive");

        // Recognizes already-excluded under [$ie] and [General][$i].
        let locked_already = "[General][$i]\nexclude folders[$ie]=$HOME/Outpost Drive/\n";
        assert!(baloofilerc_contains_excluded_folder(
            locked_already,
            mount,
            Some(home)
        ));

        // Refuses silently reporting success when immutable and mount is NOT excluded.
        let locked_missing = "[General]\nexclude folders[$ie]=$HOME/Downloads/\n";
        assert!(
            add_folder_to_baloofilerc_content_checked(locked_missing, mount, Some(home)).is_err()
        );

        // Merges duplicate [General] groups without shadowing.
        let dup_groups =
            "[General]\ndbVersion=2\n\n[Other]\na=1\n\n[General]\nexclude folders[$e]=$HOME/Downloads/\n";
        let updated = add_folder_to_baloofilerc_content(dup_groups, mount, Some(home))
            .expect("should update");
        assert!(updated.contains("$HOME/Downloads/,$HOME/Outpost Drive/"));
        assert_eq!(updated.matches("exclude folders").count(), 1);
    }

    #[test]
    fn baloofilerc_creates_general_section_when_missing_and_preserves_symlinks_and_perms() {
        let tmp = tempfile::tempdir().unwrap();
        let real_cfg = tmp.path().join("dotfiles").join("baloofilerc");
        fs::create_dir_all(real_cfg.parent().unwrap()).unwrap();
        fs::write(&real_cfg, "[Basic Settings]\nIndexing-Enabled=true\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&real_cfg, fs::Permissions::from_mode(0o600)).unwrap();
        }
        let link_cfg = tmp.path().join("baloofilerc");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&real_cfg, &link_cfg).unwrap();

        let home = tmp.path().join("home");
        let mount = home.join("Outpost Drive");

        let runner = StubRunner {
            status: BalooCommandStatus::NotFound,
            calls: AtomicUsize::new(0),
            write_config_path: None,
            home: Some(home.clone()),
        };

        let target_arg = if cfg!(unix) { &link_cfg } else { &real_cfg };
        let first = ensure_baloo_excluded_in(target_arg, Some(&home), &mount, &runner).unwrap();
        assert_eq!(first, BalooExclusionOutcome::AddedViaConfigFile);
        assert_eq!(runner.calls.load(Ordering::SeqCst), 1);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert!(fs::symlink_metadata(&link_cfg)
                .unwrap()
                .file_type()
                .is_symlink());
            assert_eq!(
                fs::metadata(&real_cfg).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }

        let content = fs::read_to_string(&real_cfg).unwrap();
        assert!(content.contains("[General]\nexclude folders[$e]=$HOME/Outpost Drive/\n"));

        // Second run is idempotent and does not re-run balooctl6 or modify file.
        let second = ensure_baloo_excluded_in(target_arg, Some(&home), &mount, &runner).unwrap();
        assert_eq!(second, BalooExclusionOutcome::AlreadyExcluded);
        assert_eq!(runner.calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn balooctl6_success_path_is_used_when_present() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg_path = tmp.path().join("baloofilerc");
        let home = tmp.path().join("home");
        let mount = home.join("Outpost Drive");
        fs::write(
            &cfg_path,
            "[General]\nexclude folders[$e]=$HOME/Downloads/\n",
        )
        .unwrap();

        let runner = StubRunner {
            status: BalooCommandStatus::Success,
            calls: AtomicUsize::new(0),
            write_config_path: Some(cfg_path.clone()),
            home: Some(home.clone()),
        };

        let res = ensure_baloo_excluded_in(&cfg_path, Some(&home), &mount, &runner).unwrap();
        assert_eq!(res, BalooExclusionOutcome::AddedViaBalooctl6);
        assert_eq!(runner.calls.load(Ordering::SeqCst), 1);

        let content = fs::read_to_string(&cfg_path).unwrap();
        assert!(content.contains("$HOME/Downloads/"));
        assert!(content.contains("$HOME/Outpost Drive/"));
    }

    #[test]
    fn baloofilerc_detects_already_excluded_without_env_flag_or_trailing_slash() {
        let content = "[General]\nexclude folders=/home/alice/Outpost Drive,/var/tmp\n";
        assert!(baloofilerc_contains_excluded_folder(
            content,
            Path::new("/home/alice/Outpost Drive"),
            Some(Path::new("/home/alice")),
        ));
    }
}

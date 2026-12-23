//! Desktop indexer exclusions for Linux mounts (Ticket #1294 / ADR-0039):
//! - GNOME LocalSearch / Tracker: hidden virtual 0-byte read-only `.trackerignore`
//!   at the FUSE mount root ([`TrackerIgnoreVirtualEntryProvider`]).
//! - KDE Baloo: excludes the mount path in `~/.config/baloofilerc` using
//!   `balooctl6 config add excludeFolders <mount>` when available, with a safe,
//!   idempotent atomic KConfig fallback that never removes existing user-added
//!   exclusions.

use std::ffi::OsStr;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::error::{FuseError, Result};
use crate::hooks::{VirtualEntryProvider, VirtualFileEntry};

/// Hidden marker file recognized by GNOME LocalSearch (Tracker) to skip indexing
/// the directory tree rooted at the Outpost Drive FUSE mount.
pub const TRACKER_IGNORE_FILENAME: &str = ".trackerignore";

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
    /// `balooctl6` exited with a non-zero status.
    Failed,
}

/// Injectable runner for `balooctl6 config add excludeFolders <mount>`.
pub trait BalooCommandRunner: Send + Sync {
    fn add_exclude_folder(&self, mountpoint: &Path) -> io::Result<BalooCommandStatus>;
}

/// Production [`BalooCommandRunner`] invoking `balooctl6 config add excludeFolders <mount>`.
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemBalooCommandRunner;

impl BalooCommandRunner for SystemBalooCommandRunner {
    fn add_exclude_folder(&self, mountpoint: &Path) -> io::Result<BalooCommandStatus> {
        match Command::new("balooctl6")
            .args(["config", "add", "excludeFolders"])
            .arg(mountpoint)
            .output()
        {
            Ok(out) if out.status.success() => Ok(BalooCommandStatus::Success),
            Ok(_) => Ok(BalooCommandStatus::Failed),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(BalooCommandStatus::NotFound),
            Err(err) => Err(err),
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

    // Safe, idempotent KConfig fallback preserving every existing section and user exclusion.
    let current = read_optional_file(config_path)?;
    let Some(updated) = add_folder_to_baloofilerc_content(&current, mountpoint, home) else {
        return Ok(BalooExclusionOutcome::AlreadyExcluded);
    };
    write_atomic_text_file(config_path, &updated)?;
    Ok(BalooExclusionOutcome::AddedViaConfigFile)
}

/// Returns `true` if `content` (a `baloofilerc` KConfig file) already excludes `mountpoint`
/// under `[General]` (`exclude folders[$e]` or `exclude folders`), matching both literal
/// absolute paths and `$HOME`-expanded paths regardless of trailing slash.
pub fn baloofilerc_contains_excluded_folder(
    content: &str,
    mountpoint: &Path,
    home: Option<&Path>,
) -> bool {
    let target = normalize_folder_str(&mountpoint.to_string_lossy());
    let home_norm = home.map(|h| normalize_folder_str(&h.to_string_lossy()));

    let mut in_general = false;
    for raw_line in content.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with(';') {
            continue;
        }
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            in_general = trimmed == "[General]";
            continue;
        }
        if !in_general {
            continue;
        }
        if let Some((key, value)) = raw_line.split_once('=') {
            let key_trimmed = key.trim();
            let env_expand = match key_trimmed {
                "exclude folders[$e]" => true,
                "exclude folders" => false,
                _ => continue,
            };
            for item in split_kconfig_list(value, env_expand) {
                let expanded = expand_kconfig_home(&item, env_expand, home_norm.as_deref());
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
    if baloofilerc_contains_excluded_folder(content, mountpoint, home) {
        return None;
    }

    let mut lines: Vec<String> = content.lines().map(ToOwned::to_owned).collect();

    let mut general_start: Option<usize> = None;
    let mut general_end: usize = lines.len();
    let mut exclude_line_idx: Option<(usize, bool)> = None; // (index, has_env_expansion)

    for (idx, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            if general_start.is_some() {
                general_end = idx;
                break;
            }
            if trimmed == "[General]" {
                general_start = Some(idx);
            }
            continue;
        }
        if general_start.is_some() {
            if let Some((key, _)) = line.split_once('=') {
                match key.trim() {
                    "exclude folders[$e]" => {
                        exclude_line_idx = Some((idx, true));
                    }
                    "exclude folders" if exclude_line_idx.is_none() => {
                        exclude_line_idx = Some((idx, false));
                    }
                    _ => {}
                }
            }
        }
    }

    if let Some((idx, env_expand)) = exclude_line_idx {
        let formatted = format_kconfig_folder(mountpoint, home, env_expand);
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
    } else if general_start.is_some() {
        let formatted = format_kconfig_folder(mountpoint, home, true);
        // Insert before trailing blank lines at the end of [General] for clean formatting.
        let mut insert_at = general_end;
        while insert_at > general_start.unwrap_or(0) + 1 && lines[insert_at - 1].trim().is_empty() {
            insert_at -= 1;
        }
        lines.insert(insert_at, format!("exclude folders[$e]={formatted}"));
    } else {
        let formatted = format_kconfig_folder(mountpoint, home, true);
        if !lines.is_empty() && !lines.last().is_some_and(|l| l.trim().is_empty()) {
            lines.push(String::new());
        }
        lines.push("[General]".to_string());
        lines.push(format!("exclude folders[$e]={formatted}"));
    }

    let mut out = lines.join("\n");
    out.push('\n');
    Some(out)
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

fn write_atomic_text_file(path: &Path, content: &str) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|source| FuseError::Io {
            path: parent.to_path_buf(),
            source,
        })?;
    }
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let file_name = path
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
        file.flush()?;
        Ok(())
    })();
    if let Err(source) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(FuseError::Io {
            path: tmp_path,
            source,
        });
    }
    if let Err(source) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(FuseError::Io {
            path: path.to_path_buf(),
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
    (backslashes % 2) == 1
}

/// Splits a KConfig `QStringList` value on unescaped commas `,` and unescapes `\,`, `\\`,
/// and (when `env_expand`) `$$` -> `$` (while preserving single `$HOME` for expansion).
fn split_kconfig_list(value: &str, env_expand: bool) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut chars = value.chars().peekable();

    while let Some(ch) = chars.next() {
        if ch == '\\' {
            if let Some(&next) = chars.peek() {
                if next == ',' || next == '\\' {
                    cur.push(next);
                    chars.next();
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
        } else if env_expand && ch == '$' && chars.peek() == Some(&'$') {
            // Preserve escaped literal `$$` using a marker or resolve only after $HOME check.
            // Using a dedicated literal-dollar marker (`\0`) keeps `$HOME` distinct from `$$HOME`.
            cur.push('\0');
            chars.next();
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

/// Formats `mountpoint` as a KConfig `QStringList` entry (with trailing `/`),
/// substituting `$HOME` when `env_expand == true` and `mountpoint` lies under `home`.
fn format_kconfig_folder(mountpoint: &Path, home: Option<&Path>, env_expand: bool) -> String {
    let mount_str = normalize_folder_str(&mountpoint.to_string_lossy());
    if env_expand {
        if let Some(home_path) = home {
            let home_norm = normalize_folder_str(&home_path.to_string_lossy());
            if !home_norm.is_empty() && home_norm != "/" {
                if mount_str == home_norm {
                    return "$HOME/".to_string();
                }
                if let Some(rest) = mount_str
                    .strip_prefix(&home_norm)
                    .and_then(|r| r.strip_prefix('/'))
                {
                    let escaped_rest = escape_kconfig_segment(rest, true);
                    return format!("$HOME/{escaped_rest}/");
                }
            }
        }
    }
    let escaped = escape_kconfig_segment(&mount_str, env_expand);
    if escaped == "/" {
        "/".to_string()
    } else {
        format!("{escaped}/")
    }
}

fn escape_kconfig_segment(s: &str, env_expand: bool) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            ',' => out.push_str("\\,"),
            '$' if env_expand => out.push_str("$$"),
            _ => out.push(ch),
        }
    }
    out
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
exclude folders[$e]=$HOME/Downloads/,/mnt/archive/work,with\\,comma/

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
        // Existing user exclusions stay untouched!
        assert!(updated.contains(
            "exclude folders[$e]=$HOME/Downloads/,/mnt/archive/work,with\\,comma/,$HOME/Outpost Drive/"
        ));
        assert!(baloofilerc_contains_excluded_folder(
            &updated,
            mount,
            Some(home)
        ));
        // Idempotent second call returns None.
        assert_eq!(
            add_folder_to_baloofilerc_content(&updated, mount, Some(home)),
            None
        );
    }

    #[test]
    fn baloofilerc_creates_general_section_when_missing_and_handles_missing_balooctl6() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg_path = tmp.path().join("baloofilerc");
        let home = tmp.path().join("home");
        let mount = home.join("Outpost Drive");

        let runner = StubRunner {
            status: BalooCommandStatus::NotFound,
            calls: AtomicUsize::new(0),
            write_config_path: None,
            home: Some(home.clone()),
        };

        let first = ensure_baloo_excluded_in(&cfg_path, Some(&home), &mount, &runner).unwrap();
        assert_eq!(first, BalooExclusionOutcome::AddedViaConfigFile);
        assert_eq!(runner.calls.load(Ordering::SeqCst), 1);

        let content = fs::read_to_string(&cfg_path).unwrap();
        assert!(content.contains("[General]\nexclude folders[$e]=$HOME/Outpost Drive/\n"));

        // Second run is idempotent and does not re-run balooctl6 or modify file.
        let second = ensure_baloo_excluded_in(&cfg_path, Some(&home), &mount, &runner).unwrap();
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

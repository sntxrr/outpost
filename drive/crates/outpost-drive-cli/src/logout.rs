//! Shared manual sign-out safety helpers: validating backup destinations,
//! fail-closed exporting of unsent `Pending Changes` and unresolved conflicts,
//! bounded OAuth token revocation, and local storage wipe (Ticket #1296 / ADR-0039).

use std::collections::HashSet;
use std::ffi::OsString;
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use outpost_drive_core::auth::revoke_token;
use outpost_drive_core::config::AccountKey;
use outpost_drive_core::http::DriveHttpClient;
use outpost_drive_core::keystore::CredentialStore;
use outpost_drive_core::storage::{AccountStorage, AccountStoragePaths, StorageRoots};
use zeroize::Zeroizing;

use crate::config::DriveAppConfig;
use crate::error::{CliError, Result};
use crate::parse::normalize_lexical_path;

const LOGOUT_REVOKE_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_EXPORT_NAME_COLLISIONS: usize = 10_000;

/// Summary of unsaved work present locally for an account.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct UnsavedWorkCounts {
    pub pending_changes: usize,
    pub conflicts: usize,
    /// `.git` entries, which never sync and so exist only on this device.
    pub git_folders: usize,
}

impl UnsavedWorkCounts {
    pub fn has_unsaved(self) -> bool {
        self.pending_changes > 0 || self.conflicts > 0 || self.git_folders > 0
    }
}

impl fmt::Display for UnsavedWorkCounts {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let parts: Vec<String> = [
            (self.pending_changes, "Pending Changes"),
            (self.conflicts, "unresolved conflicts"),
            (self.git_folders, "never-synced .git folder(s)"),
        ]
        .into_iter()
        .filter(|(count, _)| *count > 0)
        .map(|(count, label)| format!("{count} {label}"))
        .collect();
        f.write_str(&parts.join(", "))
    }
}

/// Counts unsent `Pending Changes`, unresolved conflicts, and local-only `.git`
/// folders for `storage`.
pub fn count_unsaved_work(storage: &AccountStorage) -> Result<UnsavedWorkCounts> {
    let pending_changes = storage.list_pending_changes()?.len();
    let conflicts = storage.list_conflicts()?.len();
    Ok(UnsavedWorkCounts {
        pending_changes,
        conflicts,
        git_folders: list_local_git_folders(storage.paths())?.len(),
    })
}

/// Returns the sorted Drive-relative path of every `.git` entry in the local-only
/// ignored tree. The rest of that tree is disposable (`.DS_Store`, editor locks,
/// partial downloads), but `.git` can hold commits that were never pushed.
pub fn list_local_git_folders(paths: &AccountStoragePaths) -> Result<Vec<PathBuf>> {
    let root = paths.local_ignored_dir();
    let mut found = Vec::new();
    let mut pending_dirs = vec![PathBuf::new()];
    while let Some(rel_dir) = pending_dirs.pop() {
        for (name, file_type) in read_dir_entries(&root.join(&rel_dir))? {
            let rel = rel_dir.join(&name);
            if name == ".git" {
                found.push(rel);
            } else if file_type.is_dir() {
                pending_dirs.push(rel);
            }
        }
    }
    found.sort();
    Ok(found)
}

/// Lists `dir` without following symlinks. A missing directory is empty.
fn read_dir_entries(dir: &Path) -> Result<Vec<(OsString, fs::FileType)>> {
    let io_err = |source| CliError::Io {
        path: Some(dir.to_path_buf()),
        source,
    };
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(source) => return Err(io_err(source)),
    };
    entries
        .map(|entry| {
            let entry = entry.map_err(io_err)?;
            let file_type = entry.file_type().map_err(io_err)?;
            Ok((entry.file_name(), file_type))
        })
        .collect()
}

/// Validates that `export_dir` is an absolute, non-symlink path outside the Drive
/// mountpoint and outside both Outpost Drive cache and durable storage roots (so a
/// backup can never be wiped alongside the account or written back into the mount).
pub fn validate_export_dir(
    export_dir: &Path,
    mountpoint: Option<&Path>,
    roots: &StorageRoots,
    account_paths: &AccountStoragePaths,
) -> Result<PathBuf> {
    if !export_dir.is_absolute() {
        return Err(CliError::InvalidArgument(format!(
            "export backup path must be absolute: {}",
            export_dir.display()
        )));
    }

    let normalized = normalize_lexical_path(export_dir);

    // Reject symlinks on the target path itself or any existing parent prefix?
    // Wait: allow system symlink prefixes like /var -> /private/var on macOS, while
    // strictly rejecting the target leaf itself being a symlink and resolving canonical
    // ancestors for overlap checks!
    if let Ok(meta) = fs::symlink_metadata(&normalized) {
        if meta.file_type().is_symlink() {
            return Err(CliError::InvalidArgument(format!(
                "export backup path must not be a symlink: {}",
                normalized.display()
            )));
        }
        if !meta.is_dir() {
            return Err(CliError::InvalidArgument(format!(
                "export backup path exists and is not a directory: {}",
                normalized.display()
            )));
        }
    }

    let resolved = resolve_with_canonical_ancestor(&normalized);

    let mut forbidden: Vec<(&str, PathBuf)> = vec![
        ("Outpost Drive data directory", roots.data_root.clone()),
        ("Outpost Drive cache directory", roots.cache_root.clone()),
        ("account durable directory", account_paths.data_dir.clone()),
        ("account cache directory", account_paths.cache_dir.clone()),
    ];
    if let Some(mp) = mountpoint {
        forbidden.push(("Outpost Drive mountpoint", mp.to_path_buf()));
    }

    for (label, base) in forbidden {
        let norm_base = normalize_lexical_path(&base);
        let res_base = resolve_with_canonical_ancestor(&norm_base);
        if normalized.starts_with(&norm_base) || resolved.starts_with(&res_base) {
            return Err(CliError::InvalidArgument(format!(
                "export backup path {} must not be inside the {label} ({})",
                normalized.display(),
                base.display()
            )));
        }
        if norm_base.starts_with(&normalized) || res_base.starts_with(&resolved) {
            // Exporting directly to a parent directory containing the mount/storage is fine
            // (e.g. $HOME/Outpost Drive (Unsaved Backup) is a sibling, not parent; only reject
            // if someone literally passed the mount/storage itself, already caught above).
            if normalized == norm_base || resolved == res_base {
                return Err(CliError::InvalidArgument(format!(
                    "export backup path {} must not equal the {label}",
                    normalized.display()
                )));
            }
        }
    }

    Ok(normalized)
}

fn resolve_with_canonical_ancestor(path: &Path) -> PathBuf {
    let mut tail = Vec::new();
    let mut cur = path;
    loop {
        if cur.exists() {
            if let Ok(canon) = fs::canonicalize(cur) {
                let mut out = canon;
                for seg in tail.into_iter().rev() {
                    out.push(seg);
                }
                return out;
            }
            break;
        }
        match (cur.file_name(), cur.parent()) {
            (Some(name), Some(parent)) => {
                tail.push(name.to_os_string());
                cur = parent;
            }
            _ => break,
        }
    }
    normalize_lexical_path(path)
}

/// Exports every staged unsent `Pending Change` payload, unresolved conflict's
/// local copy (and staged server copy when present), and local-only `.git` folder
/// into `export_dir`.
///
/// Fails closed (returning `Err` so logout aborts BEFORE wiping) if any expected
/// payload or conflict copy is missing, unreadable, traverses symlinks, or cannot
/// be written and `sync_all()`d safely with mode `0600`.
pub fn export_unsaved_copies(
    storage: &AccountStorage,
    mountpoint: Option<&Path>,
    export_dir: &Path,
) -> Result<usize> {
    ensure_real_directory(export_dir)?;

    let mut exported = 0usize;
    let mut exported_pending_ids = HashSet::new();

    for pending in storage.list_pending_changes()? {
        if let Some(ref rel_payload) = pending.payload_path {
            let src = storage.paths().resolve_durable_relative_path(rel_payload)?;
            if !src.is_file() {
                return Err(CliError::Config(format!(
                    "cannot export Pending Change {}: staged payload missing at {}",
                    pending.id,
                    src.display()
                )));
            }
            let target_rel = sanitize_relative_export_path(
                pending
                    .local_path
                    .as_deref()
                    .or(pending.name.as_deref())
                    .unwrap_or(&pending.id),
                &format!("pending-{}", pending.id),
            );
            copy_file_unique_0600(export_dir, &target_rel, &src)?;
            exported += 1;
            exported_pending_ids.insert(pending.id.clone());
        } else if matches!(pending.op.as_str(), "create_file" | "edit") {
            return Err(CliError::Config(format!(
                "cannot export Pending Change {} ({}): missing staged payload path",
                pending.id, pending.op
            )));
        } else if pending.op == "create_folder" {
            if let Some(ref lp) = pending.local_path {
                let target_rel =
                    sanitize_relative_export_path(lp, &format!("folder-{}", pending.id));
                ensure_real_subdir(export_dir, &target_rel)?;
            }
        }
    }

    for conflict in storage.list_conflicts()? {
        let already_exported_via_pending = conflict
            .pending_change_id
            .as_ref()
            .is_some_and(|id| exported_pending_ids.contains(id));

        if !already_exported_via_pending && conflict.reason != "trash_share_link_impact" {
            let local_src = resolve_conflict_local_source(storage, mountpoint, &conflict)
                .ok_or_else(|| {
                    CliError::Config(format!(
                        "cannot export conflict {} ({}): local copy is missing or unreadable",
                        conflict.id, conflict.local_path
                    ))
                })?;
            let target_rel = sanitize_relative_export_path(
                &conflict.local_path,
                &format!("conflict-{}", conflict.id),
            );
            copy_file_unique_0600(export_dir, &target_rel, &local_src)?;
            exported += 1;
        }

        if let Some(ref server_rel) = conflict.server_copy_path {
            let src = storage.paths().resolve_durable_relative_path(server_rel)?;
            if !src.is_file() {
                return Err(CliError::Config(format!(
                    "cannot export conflict {} ({}): staged server copy missing at {}",
                    conflict.id,
                    conflict.local_path,
                    src.display()
                )));
            }
            let base_rel = sanitize_relative_export_path(
                &conflict.local_path,
                &format!("conflict-{}", conflict.id),
            );
            let server_rel_out = append_filename_tag(&base_rel, " (Server Copy)");
            copy_file_unique_0600(export_dir, &server_rel_out, &src)?;
            exported += 1;
        }
    }

    let ignored_root = storage.paths().local_ignored_dir();
    for rel in list_local_git_folders(storage.paths())? {
        exported += export_git_entry(export_dir, &ignored_root.join(&rel), &rel)?;
    }

    Ok(exported)
}

/// Copies one `.git` entry and returns the number of files written. A folder always
/// goes into a new directory, so two repositories are never merged into each other.
fn export_git_entry(export_dir: &Path, src: &Path, rel: &Path) -> Result<usize> {
    let meta = fs::symlink_metadata(src).map_err(|source| CliError::Io {
        path: Some(src.to_path_buf()),
        source,
    })?;
    if !meta.is_dir() {
        copy_file_unique_0600(export_dir, rel, src)?;
        return Ok(1);
    }

    let mut target = rel.to_path_buf();
    let mut attempt = 1;
    while fs::symlink_metadata(export_dir.join(&target)).is_ok() {
        attempt += 1;
        if attempt > MAX_EXPORT_NAME_COLLISIONS {
            return Err(CliError::Config(format!(
                "failed to find unused backup folder name for {}",
                rel.display()
            )));
        }
        target = append_filename_tag(rel, &format!(" ({attempt})"));
    }

    let mut copied = 0usize;
    let mut pending_dirs = vec![PathBuf::new()];
    while let Some(sub) = pending_dirs.pop() {
        // Created even when empty: git needs `refs/` to recognise a repository.
        ensure_real_subdir(export_dir, &target.join(&sub))?;
        for (name, file_type) in read_dir_entries(&src.join(&sub))? {
            let sub_path = sub.join(&name);
            if file_type.is_dir() {
                pending_dirs.push(sub_path);
            } else if file_type.is_file() {
                let from = src.join(&sub_path);
                let dest = copy_file_unique_0600(export_dir, &target.join(&sub_path), &from)?;
                keep_owner_exec_bit(&from, &dest)?;
                copied += 1;
            } else {
                return Err(CliError::Config(format!(
                    "cannot export {}: not a regular file or folder",
                    src.join(&sub_path).display()
                )));
            }
        }
    }
    Ok(copied)
}

/// Makes `dest` executable by its owner when `src` is, so Git hooks keep working.
#[cfg(unix)]
fn keep_owner_exec_bit(src: &Path, dest: &Path) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let apply = || -> io::Result<()> {
        if fs::metadata(src)?.permissions().mode() & 0o100 != 0 {
            fs::set_permissions(dest, fs::Permissions::from_mode(0o700))?;
        }
        Ok(())
    };
    apply().map_err(|source| CliError::Io {
        path: Some(dest.to_path_buf()),
        source,
    })
}

#[cfg(not(unix))]
fn keep_owner_exec_bit(_src: &Path, _dest: &Path) -> Result<()> {
    Ok(())
}

/// Cheap change marker per `.git` entry (file count, bytes, newest mtime), so sign-out
/// can tell whether one changed after it was exported.
pub fn git_folder_fingerprints(paths: &AccountStoragePaths) -> Result<Vec<String>> {
    let root = paths.local_ignored_dir();
    let mut out = Vec::new();
    for rel in list_local_git_folders(paths)? {
        let (mut files, mut bytes, mut newest) = (0u64, 0u64, None);
        let mut pending_paths = vec![root.join(&rel)];
        while let Some(path) = pending_paths.pop() {
            let io_err = |source| CliError::Io {
                path: Some(path.clone()),
                source,
            };
            let meta = fs::symlink_metadata(&path).map_err(io_err)?;
            newest = newest.max(Some(meta.modified().map_err(io_err)?));
            if meta.is_dir() {
                for (name, _) in read_dir_entries(&path)? {
                    pending_paths.push(path.join(name));
                }
            } else {
                files += 1;
                bytes += meta.len();
            }
        }
        out.push(format!("g:{}:{files}:{bytes}:{newest:?}", rel.display()));
    }
    Ok(out)
}

fn resolve_conflict_local_source(
    storage: &AccountStorage,
    mountpoint: Option<&Path>,
    conflict: &outpost_drive_core::storage::ConflictRecord,
) -> Option<PathBuf> {
    if let Some(ref rel) = conflict.local_copy_path {
        if let Ok(p) = storage.paths().resolve_durable_relative_path(rel) {
            if p.is_file() {
                return Some(p);
            }
        }
    }
    if let Ok(offline_path) = storage.paths().offline_file_path(&conflict.item_id) {
        if offline_path.is_file() {
            return Some(offline_path);
        }
    }
    if let Some(mp) = mountpoint {
        let candidate = mp.join(conflict.local_path.trim_start_matches('/'));
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn sanitize_relative_export_path(raw: &str, fallback_name: &str) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in Path::new(raw).components() {
        if let Component::Normal(seg) = comp {
            let s = seg.to_string_lossy();
            if !s.is_empty() && s != "." && s != ".." {
                out.push(seg);
            }
        }
    }
    if out.as_os_str().is_empty() {
        out.push(fallback_name);
    }
    out
}

fn append_filename_tag(rel: &Path, tag: &str) -> PathBuf {
    let parent = rel.parent().unwrap_or_else(|| Path::new(""));
    let stem = rel
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".to_string());
    let ext = rel.extension().map(|e| e.to_string_lossy().into_owned());
    let file_name = match ext {
        Some(e) if !e.is_empty() => format!("{stem}{tag}.{e}"),
        _ => format!("{stem}{tag}"),
    };
    parent.join(file_name)
}

fn ensure_real_directory(dir: &Path) -> Result<()> {
    if let Ok(meta) = fs::symlink_metadata(dir) {
        if meta.file_type().is_symlink() {
            return Err(CliError::InvalidArgument(format!(
                "refusing to write through symlink directory {}",
                dir.display()
            )));
        }
        if !meta.is_dir() {
            return Err(CliError::InvalidArgument(format!(
                "path exists and is not a directory: {}",
                dir.display()
            )));
        }
        return Ok(());
    }
    fs::create_dir_all(dir).map_err(|source| CliError::Io {
        path: Some(dir.to_path_buf()),
        source,
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

/// Creates each component of `rel_dir` under `base_dir`, refusing to traverse or
/// create files through any symlinked subdirectory.
fn ensure_real_subdir(base_dir: &Path, rel_dir: &Path) -> Result<PathBuf> {
    let mut current = base_dir.to_path_buf();
    for comp in rel_dir.components() {
        let Component::Normal(seg) = comp else {
            continue;
        };
        current.push(seg);
        match fs::symlink_metadata(&current) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(CliError::InvalidArgument(format!(
                        "refusing to export through symlink {}",
                        current.display()
                    )));
                }
                if !meta.is_dir() {
                    return Err(CliError::Config(format!(
                        "export parent path is not a directory: {}",
                        current.display()
                    )));
                }
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                fs::create_dir(&current).map_err(|source| CliError::Io {
                    path: Some(current.clone()),
                    source,
                })?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = fs::set_permissions(&current, fs::Permissions::from_mode(0o700));
                }
            }
            Err(source) => {
                return Err(CliError::Io {
                    path: Some(current),
                    source,
                });
            }
        }
    }
    Ok(current)
}

fn copy_file_unique_0600(export_dir: &Path, rel_target: &Path, src: &Path) -> Result<PathBuf> {
    if let Some(parent_rel) = rel_target.parent() {
        if !parent_rel.as_os_str().is_empty() {
            ensure_real_subdir(export_dir, parent_rel)?;
        }
    }

    let mut chosen: Option<(PathBuf, File)> = None;
    for attempt in 1..=MAX_EXPORT_NAME_COLLISIONS {
        let candidate_rel = if attempt == 1 {
            rel_target.to_path_buf()
        } else {
            append_filename_tag(rel_target, &format!(" ({attempt})"))
        };
        let candidate = export_dir.join(&candidate_rel);

        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }

        match opts.open(&candidate) {
            Ok(file) => {
                chosen = Some((candidate, file));
                break;
            }
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(source) => {
                return Err(CliError::Io {
                    path: Some(candidate),
                    source,
                });
            }
        }
    }

    let (dest, mut writer) = chosen.ok_or_else(|| {
        CliError::Config(format!(
            "failed to find unused backup filename for {} after {MAX_EXPORT_NAME_COLLISIONS} attempts",
            rel_target.display()
        ))
    })?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&dest, fs::Permissions::from_mode(0o600));
    }

    let copy_res = (|| -> io::Result<()> {
        let mut reader = File::open(src)?;
        io::copy(&mut reader, &mut writer)?;
        writer.sync_all()?;
        Ok(())
    })();

    if let Err(source) = copy_res {
        let _ = fs::remove_file(&dest);
        return Err(CliError::Io {
            path: Some(dest),
            source,
        });
    }

    Ok(dest)
}

/// Revokes the OAuth token family (bounded to 15s, best-effort when offline),
/// deletes stored credentials, wipes both cache and durable local storage tiers,
/// and clears account identity + Instance CA pin from `config.toml` (preserving
/// user preferences such as tray mode, cache cap, and mountpoint).
///
/// Propagates keystore read errors instead of silently skipping revocation and
/// wiping an account whose keystore could not be unlocked.
pub async fn revoke_and_wipe_account(
    client: &DriveHttpClient,
    keystore: &dyn CredentialStore,
    roots: &StorageRoots,
    account_key: &AccountKey,
    config_path: &Path,
) -> Result<bool> {
    let loaded_creds = keystore.load(account_key)?;
    let token_to_revoke: Option<Zeroizing<String>> = loaded_creds.and_then(|creds| {
        creds
            .refresh_token
            .as_ref()
            .filter(|t| !t.is_empty())
            .map(|t| Zeroizing::new(t.expose_secret().to_string()))
            .or_else(|| {
                (!creds.access_token.is_empty())
                    .then(|| Zeroizing::new(creds.access_token.expose_secret().to_string()))
            })
    });

    let token_revoked = if let Some(tok) = token_to_revoke {
        matches!(
            tokio::time::timeout(LOGOUT_REVOKE_TIMEOUT, revoke_token(client, tok.as_str())).await,
            Ok(Ok(()))
        )
    } else {
        false
    };

    // Always delete credentials and local storage tiers even if network revocation
    // could not reach the Instance (offline manual sign-out).
    keystore.delete(account_key)?;

    wipe_account_dirs_and_config(roots, account_key, config_path)?;

    Ok(token_revoked)
}

/// Wipes local cache/durable storage directories and clears account identity +
/// Instance CA pin from `config.toml` (used both by normal logout and locked-account
/// logout where credentials were already dropped during lock teardown).
pub fn wipe_account_dirs_and_config(
    roots: &StorageRoots,
    account_key: &AccountKey,
    config_path: &Path,
) -> Result<()> {
    let paths = roots.account_paths(account_key);
    remove_dir_tree_if_exists(&paths.cache_dir)?;
    remove_dir_tree_if_exists(&paths.data_dir)?;

    let mut cfg = DriveAppConfig::load_or_default(config_path)?;
    cfg.instance_url = None;
    cfg.user_id = None;
    cfg.ca_cert_path = None;
    cfg.save(config_path)?;

    Ok(())
}

/// Removes `path` recursively if it exists, making read-only entries (such as
/// read-only staged server conflict copies) writable first so `remove_dir_all`
/// always succeeds cleanly.
fn remove_dir_tree_if_exists(path: &Path) -> Result<()> {
    if !path.exists() {
        return Ok(());
    }
    make_tree_writable(path);
    match fs::remove_dir_all(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(source) => Err(CliError::Io {
            path: Some(path.to_path_buf()),
            source,
        }),
    }
}

fn make_tree_writable(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = fs::symlink_metadata(path) {
            if meta.file_type().is_symlink() {
                return;
            }
            let mode = meta.permissions().mode();
            let wanted = if meta.is_dir() {
                mode | 0o700
            } else {
                mode | 0o600
            };
            if wanted != mode {
                let _ = fs::set_permissions(path, fs::Permissions::from_mode(wanted));
            }
            if meta.is_dir() {
                if let Ok(rd) = fs::read_dir(path) {
                    for entry in rd.flatten() {
                        make_tree_writable(&entry.path());
                    }
                }
            }
        }
    }
    #[cfg(not(unix))]
    let _ = path;
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use outpost_drive_core::config::InstanceUrl;
    use outpost_drive_core::storage::{ConflictRecord, PendingChangeRecord};

    #[test]
    fn export_unsaved_copies_preserves_structure_avoids_overwrites_and_sets_0600() {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let key = AccountKey::new(
            InstanceUrl::parse("https://cloud.example.test").unwrap(),
            "usr_1",
        )
        .unwrap();
        let storage = AccountStorage::open(&roots, &key).unwrap();

        let staged_file = storage.paths().staged_file_path("pch_1.bin").unwrap();
        fs::write(&staged_file, b"local unsaved draft").unwrap();
        storage
            .upsert_pending_change(&PendingChangeRecord {
                id: "pch_1".to_string(),
                op: "edit".to_string(),
                payload_path: Some("staged/pch_1.bin".to_string()),
                local_path: Some("Notes/meeting.md".to_string()),
                state: "queued".to_string(),
                ..PendingChangeRecord::default()
            })
            .unwrap();

        let conflict_local = storage.paths().staged_file_path("cnf_local.bin").unwrap();
        fs::write(&conflict_local, b"conflicted mine").unwrap();
        let conflict_server = storage
            .paths()
            .conflict_file_path("cnf_server.bin")
            .unwrap();
        fs::write(&conflict_server, b"conflicted server").unwrap();
        storage
            .upsert_conflict(&ConflictRecord {
                id: "cnf_1".to_string(),
                item_id: "drv_9".to_string(),
                local_path: "Docs/spec.txt".to_string(),
                local_copy_path: Some("staged/cnf_local.bin".to_string()),
                server_copy_path: Some("conflicts/cnf_server.bin".to_string()),
                reason: "version_conflict".to_string(),
                ..ConflictRecord::default()
            })
            .unwrap();

        let export_dir = tmp.path().join("Outpost Drive (Unsaved Backup)");
        fs::create_dir_all(export_dir.join("Notes")).unwrap();
        fs::write(export_dir.join("Notes/meeting.md"), b"existing backup").unwrap();

        let count = export_unsaved_copies(&storage, None, &export_dir).unwrap();
        assert_eq!(count, 3);
        assert_eq!(
            fs::read(export_dir.join("Notes/meeting.md")).unwrap(),
            b"existing backup"
        );
        assert_eq!(
            fs::read(export_dir.join("Notes/meeting (2).md")).unwrap(),
            b"local unsaved draft"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(export_dir.join("Notes/meeting (2).md"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }
        assert_eq!(
            fs::read(export_dir.join("Docs/spec.txt")).unwrap(),
            b"conflicted mine"
        );
        assert_eq!(
            fs::read(export_dir.join("Docs/spec (Server Copy).txt")).unwrap(),
            b"conflicted server"
        );
    }

    #[test]
    fn export_fails_closed_on_missing_payload_and_rejects_dangerous_backup_dirs() {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let key = AccountKey::new(
            InstanceUrl::parse("https://cloud.example.test").unwrap(),
            "usr_1",
        )
        .unwrap();
        let storage = AccountStorage::open(&roots, &key).unwrap();
        let mp = tmp.path().join("Outpost Drive");
        fs::create_dir_all(&mp).unwrap();

        // Reject export inside mountpoint, data dir, or cache dir.
        assert!(
            validate_export_dir(&mp.join("backup"), Some(&mp), &roots, storage.paths()).is_err()
        );
        assert!(validate_export_dir(
            &storage.paths().data_dir.join("backup"),
            Some(&mp),
            &roots,
            storage.paths()
        )
        .is_err());
        assert!(validate_export_dir(
            &roots.cache_root.join("backup"),
            Some(&mp),
            &roots,
            storage.paths()
        )
        .is_err());

        // Missing staged payload must fail closed (never silently return Ok).
        storage
            .upsert_pending_change(&PendingChangeRecord {
                id: "pch_missing".to_string(),
                op: "edit".to_string(),
                payload_path: Some("staged/does_not_exist.bin".to_string()),
                local_path: Some("Notes/lost.md".to_string()),
                state: "queued".to_string(),
                ..PendingChangeRecord::default()
            })
            .unwrap();
        let export_dir = tmp.path().join("safe-backup");
        assert!(export_unsaved_copies(&storage, Some(&mp), &export_dir).is_err());
    }

    fn storage_with_git_repo(tmp: &Path) -> AccountStorage {
        let roots = StorageRoots::from_xdg_dirs(tmp.join("cache"), tmp.join("data"));
        let key = AccountKey::new(
            InstanceUrl::parse("https://cloud.example.test").unwrap(),
            "usr_1",
        )
        .unwrap();
        let storage = AccountStorage::open(&roots, &key).unwrap();
        let ignored = storage.paths().local_ignored_dir();
        let git = ignored.join("Projects/app/.git");
        fs::create_dir_all(git.join("refs/heads")).unwrap();
        fs::create_dir_all(git.join("hooks")).unwrap();
        fs::write(git.join("HEAD"), b"ref: refs/heads/main\n").unwrap();
        fs::write(git.join("hooks/pre-push"), b"#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(
                git.join("hooks/pre-push"),
                fs::Permissions::from_mode(0o755),
            )
            .unwrap();
        }
        // Disposable junk next to it must not count as unsaved work.
        fs::write(ignored.join(".DS_Store"), b"junk").unwrap();
        fs::write(ignored.join("Projects/app/.main.rs.swp"), b"junk").unwrap();
        storage
    }

    #[test]
    fn local_git_folder_counts_as_unsaved_but_ignored_junk_does_not() {
        let tmp = tempfile::tempdir().unwrap();
        let storage = storage_with_git_repo(tmp.path());

        let counts = count_unsaved_work(&storage).unwrap();
        assert_eq!(counts.git_folders, 1);
        assert!(counts.has_unsaved());
        assert!(counts.to_string().contains("1 never-synced .git folder(s)"));

        fs::remove_dir_all(
            storage
                .paths()
                .local_ignored_dir()
                .join("Projects/app/.git"),
        )
        .unwrap();
        assert!(!count_unsaved_work(&storage).unwrap().has_unsaved());
    }

    #[test]
    fn export_copies_whole_git_folder_without_merging_into_an_existing_one() {
        let tmp = tempfile::tempdir().unwrap();
        let storage = storage_with_git_repo(tmp.path());
        let export_dir = tmp.path().join("backup");

        assert_eq!(
            export_unsaved_copies(&storage, None, &export_dir).unwrap(),
            2
        );
        assert_eq!(
            export_unsaved_copies(&storage, None, &export_dir).unwrap(),
            2
        );

        for name in [".git", ".git (2)"] {
            let copy = export_dir.join("Projects/app").join(name);
            assert_eq!(
                fs::read(copy.join("HEAD")).unwrap(),
                b"ref: refs/heads/main\n"
            );
            assert!(copy.join("refs/heads").is_dir());
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = |p: &str| fs::metadata(copy.join(p)).unwrap().permissions().mode();
                assert_eq!(mode("HEAD") & 0o777, 0o600);
                assert_eq!(mode("hooks/pre-push") & 0o777, 0o700);
            }
        }
        assert!(!export_dir.join(".DS_Store").exists());
    }

    #[test]
    fn git_fingerprint_changes_when_a_commit_lands() {
        let tmp = tempfile::tempdir().unwrap();
        let storage = storage_with_git_repo(tmp.path());
        let before = git_folder_fingerprints(storage.paths()).unwrap();
        assert_eq!(before, git_folder_fingerprints(storage.paths()).unwrap());

        let git = storage
            .paths()
            .local_ignored_dir()
            .join("Projects/app/.git");
        fs::write(git.join("refs/heads/main"), b"0123abcd\n").unwrap();
        assert_ne!(before, git_folder_fingerprints(storage.paths()).unwrap());
    }
}

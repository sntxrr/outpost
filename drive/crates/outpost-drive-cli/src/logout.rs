//! Shared manual sign-out safety helpers: validating backup destinations,
//! fail-closed exporting of unsent `Pending Changes` and unresolved conflicts,
//! bounded OAuth token revocation, and local storage wipe (Ticket #1296 / ADR-0039).

use std::collections::HashSet;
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
}

impl UnsavedWorkCounts {
    pub fn has_unsaved(self) -> bool {
        self.pending_changes > 0 || self.conflicts > 0
    }
}

/// Counts unsent `Pending Changes` and unresolved conflicts for `storage`.
pub fn count_unsaved_work(storage: &AccountStorage) -> Result<UnsavedWorkCounts> {
    let pending_changes = storage.list_pending_changes()?.len();
    let conflicts = storage.list_conflicts()?.len();
    Ok(UnsavedWorkCounts {
        pending_changes,
        conflicts,
    })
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

/// Exports every staged unsent `Pending Change` payload and unresolved conflict's
/// local copy (and staged server copy when present) into `export_dir`.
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

    Ok(exported)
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
}

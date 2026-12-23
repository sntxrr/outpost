//! Shared manual sign-out safety helpers: exporting unsent `Pending Changes`
//! and unresolved conflicts before revoking the OAuth token family and wiping
//! local storage (Ticket #1296 / ADR-0039).

use std::collections::HashSet;
use std::fs::{self, File};
use std::io;
use std::path::{Component, Path, PathBuf};

use outpost_drive_core::auth::revoke_token;
use outpost_drive_core::config::AccountKey;
use outpost_drive_core::http::DriveHttpClient;
use outpost_drive_core::keystore::CredentialStore;
use outpost_drive_core::storage::{AccountStorage, StorageRoots};

use crate::config::DriveAppConfig;
use crate::error::{CliError, Result};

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

/// Exports every staged unsent `Pending Change` payload and unresolved conflict's
/// local copy (and staged server copy when present) into `export_dir`.
///
/// Preserves relative folder hierarchy inside `export_dir`, never escapes `export_dir`
/// via path traversal, avoids clobbering existing files by suffixing ` (2)`, ` (3)`,
/// and `sync_all()`s every copied file so the caller can safely proceed to wipe only
/// when this returns `Ok`.
pub fn export_unsaved_copies(
    storage: &AccountStorage,
    mountpoint: Option<&Path>,
    export_dir: &Path,
) -> Result<usize> {
    fs::create_dir_all(export_dir).map_err(|source| CliError::Io {
        path: Some(export_dir.to_path_buf()),
        source,
    })?;

    let mut exported = 0usize;
    let mut exported_pending_ids = HashSet::new();

    for pending in storage.list_pending_changes()? {
        if let Some(ref rel_payload) = pending.payload_path {
            let src = storage.paths().resolve_durable_relative_path(rel_payload)?;
            if src.is_file() {
                let target_rel = sanitize_relative_export_path(
                    pending
                        .local_path
                        .as_deref()
                        .or(pending.name.as_deref())
                        .unwrap_or(&pending.id),
                    &format!("pending-{}", pending.id),
                );
                copy_file_unique(export_dir, &target_rel, &src)?;
                exported += 1;
                exported_pending_ids.insert(pending.id.clone());
            }
        } else if pending.op == "create_folder" {
            if let Some(ref lp) = pending.local_path {
                let target_rel =
                    sanitize_relative_export_path(lp, &format!("folder-{}", pending.id));
                let dest = export_dir.join(target_rel);
                fs::create_dir_all(&dest).map_err(|source| CliError::Io {
                    path: Some(dest),
                    source,
                })?;
            }
        }
    }

    for conflict in storage.list_conflicts()? {
        let already_exported_via_pending = conflict
            .pending_change_id
            .as_ref()
            .is_some_and(|id| exported_pending_ids.contains(id));

        if !already_exported_via_pending {
            let local_src = resolve_conflict_local_source(storage, mountpoint, &conflict);
            if let Some(src) = local_src.filter(|p| p.is_file()) {
                let target_rel = sanitize_relative_export_path(
                    &conflict.local_path,
                    &format!("conflict-{}", conflict.id),
                );
                copy_file_unique(export_dir, &target_rel, &src)?;
                exported += 1;
            }
        }

        if let Some(ref server_rel) = conflict.server_copy_path {
            if let Ok(src) = storage.paths().resolve_durable_relative_path(server_rel) {
                if src.is_file() {
                    let base_rel = sanitize_relative_export_path(
                        &conflict.local_path,
                        &format!("conflict-{}", conflict.id),
                    );
                    let server_rel_out = append_filename_tag(&base_rel, " (Server Copy)");
                    copy_file_unique(export_dir, &server_rel_out, &src)?;
                    exported += 1;
                }
            }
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

fn copy_file_unique(export_dir: &Path, rel_target: &Path, src: &Path) -> Result<PathBuf> {
    let mut dest = export_dir.join(rel_target);
    if dest.exists() {
        for n in 2..=10_000usize {
            let candidate = export_dir.join(append_filename_tag(rel_target, &format!(" ({n})")));
            if !candidate.exists() {
                dest = candidate;
                break;
            }
        }
    }

    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|source| CliError::Io {
            path: Some(parent.to_path_buf()),
            source,
        })?;
    }

    let mut reader = File::open(src).map_err(|source| CliError::Io {
        path: Some(src.to_path_buf()),
        source,
    })?;
    let mut writer = File::create(&dest).map_err(|source| CliError::Io {
        path: Some(dest.clone()),
        source,
    })?;
    io::copy(&mut reader, &mut writer).map_err(|source| CliError::Io {
        path: Some(dest.clone()),
        source,
    })?;
    writer.sync_all().map_err(|source| CliError::Io {
        path: Some(dest.clone()),
        source,
    })?;
    Ok(dest)
}

/// Revokes the OAuth token family (best-effort when offline), deletes stored credentials,
/// wipes both cache and durable local storage tiers, and clears account identity from
/// `config.toml` (preserving user preferences such as tray mode, cache cap, and mountpoint).
pub async fn revoke_and_wipe_account(
    client: &DriveHttpClient,
    keystore: &dyn CredentialStore,
    roots: &StorageRoots,
    account_key: &AccountKey,
    config_path: &Path,
) -> Result<bool> {
    let token_to_revoke = keystore.load(account_key).ok().flatten().and_then(|creds| {
        creds
            .refresh_token
            .as_ref()
            .filter(|t| !t.is_empty())
            .map(|t| t.expose_secret().to_string())
            .or_else(|| {
                (!creds.access_token.is_empty())
                    .then(|| creds.access_token.expose_secret().to_string())
            })
    });

    let token_revoked = if let Some(tok) = token_to_revoke {
        revoke_token(client, &tok).await.is_ok()
    } else {
        false
    };

    // Always delete credentials and local storage tiers even if network revocation
    // could not reach the Instance (offline manual sign-out).
    keystore.delete(account_key)?;

    let paths = roots.account_paths(account_key);
    remove_dir_tree_if_exists(&paths.cache_dir)?;
    remove_dir_tree_if_exists(&paths.data_dir)?;

    let mut cfg = DriveAppConfig::load_or_default(config_path)?;
    cfg.instance_url = None;
    cfg.user_id = None;
    cfg.save(config_path)?;

    Ok(token_revoked)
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
    fn export_unsaved_copies_preserves_structure_and_avoids_overwrites() {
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
        // Pre-seed a conflicting file name to verify non-destructive dedup.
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
        assert_eq!(
            fs::read(export_dir.join("Docs/spec.txt")).unwrap(),
            b"conflicted mine"
        );
        assert_eq!(
            fs::read(export_dir.join("Docs/spec (Server Copy).txt")).unwrap(),
            b"conflicted server"
        );
    }
}

//! Decoupled `ContentStore` and `OsSyncAdapter` traits separating Outpost Drive's
//! Sync & Policy Core from OS-specific byte storage and virtual mount integration (ADR-0039).
//!
//! - **Wave 1 (Linux FUSE3)**: uses a local `ContentStore` managing disposable 256 KiB
//!   Range auto-cache blocks (`cache/blocks/`) and durable `Available Offline` files
//!   (`data/offline/`), paired with a FUSE3 `OsSyncAdapter`.
//! - **Wave 2 (macOS 15+ `fileproviderd`)**: uses [`OsManagedContentStore`] (zero
//!   duplicate local byte cache; `fileproviderd` owns the APFS cache) paired with a
//!   `NSFileProviderManager` `OsSyncAdapter`.
//! - **Wave 3 (Windows `CldApi.dll`)**: pairs Sync & Policy Core with a Cloud Files API
//!   placeholder `ContentStore` / `OsSyncAdapter`.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};

use crate::error::{DriveError, Result};
use crate::storage::{
    ensure_private_dir, validate_safe_item_filename, AccountStoragePaths, RemoteDriveItem,
};

/// Summary of remote Drive tree changes reconciled in one snapshot or delta/SSE batch.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct TreeChangeBatch {
    /// `true` when this batch came from a full recursive snapshot (initial mount or `410` recovery).
    pub full_snapshot: bool,
    /// Items inserted or updated in the local remote tree snapshot.
    pub upserted: Vec<RemoteDriveItem>,
    /// Stable IDs of items removed from the local remote tree snapshot.
    pub removed: Vec<String>,
    /// Latest persisted `workspace_changes` cursor sequence after applying this batch.
    pub cursor_seq: i64,
}

/// Byte-storage seam separating Sync & Policy Core from local or OS-managed file bytes.
pub trait ContentStore: Send + Sync {
    /// Called when a remote Drive item's content version changed so stale cached
    /// blocks can be invalidated.
    fn on_remote_item_updated(&self, item: &RemoteDriveItem) -> Result<()>;

    /// Called when a remote Drive item was deleted or moved to Trash.
    fn on_remote_item_removed(&self, item_id: &str) -> Result<()>;

    /// Called during `410 sync_cursor_expired` recovery or disposable cache resets.
    /// Must clear ONLY disposable auto-cache bytes and MUST NOT delete durable
    /// `Available Offline` bytes or staged `Pending Changes`.
    fn on_cache_reset(&self) -> Result<()>;

    /// Called during `RevocationAction::Lock`.
    /// Must gate against concurrent writers, delete disposable auto-cache bytes AND
    /// already-synced `Available Offline` bytes while preserving `Available Offline`
    /// marks, staged `Pending Changes`, and unresolved conflicts.
    fn purge_synced_offline_bytes(&self) -> Result<()>;

    /// Called during `RevocationAction::Wipe`.
    /// Must gate against concurrent writers and delete all byte caches and offline
    /// copies owned by this store.
    fn purge_all_bytes(&self) -> Result<()>;

    /// Reports whether durable `Available Offline` bytes are currently stored locally
    /// for `item_id` (always `false` for OS-managed stores such as macOS `fileproviderd`).
    fn has_offline_bytes(&self, item_id: &str) -> Result<bool>;
}

/// OS mount & lifecycle seam notified by Sync & Policy Core.
pub trait OsSyncAdapter: Send + Sync {
    /// Notifies the OS mount (FUSE3 dentry invalidation, macOS `.workingSet` signal,
    /// Windows placeholder refresh) that the remote tree snapshot changed.
    fn on_tree_reconciled(&self, batch: &TreeChangeBatch) -> Result<()>;

    /// Called immediately on SSE `auth.revoked` or before destructive teardown so the OS
    /// layer unmounts/detaches the virtual drive before confirming `wipe` vs. `lock`.
    ///
    /// **Implementations MUST be idempotent**: this may be invoked more than once for
    /// the same revocation event (e.g. on SSE receipt and again on teardown execution),
    /// and returning an error will NOT abort security lock/wipe teardown.
    fn on_revocation_started(&self, reason: Option<&str>) -> Result<()>;

    /// Called when server verification against `POST /api/v1/oauth/token` proved the
    /// session is still valid (false-alarm SSE disconnect), allowing the OS mount to resume.
    fn on_revocation_aborted(&self) -> Result<()> {
        Ok(())
    }

    /// Called after `RevocationAction::Lock` completes.
    fn on_account_locked(&self, reason: Option<&str>) -> Result<()>;

    /// Called after `RevocationAction::Wipe` completes.
    fn on_account_wiped(&self, reason: Option<&str>) -> Result<()>;

    /// Called on HTTP `426 app_too_old` so the OS layer pauses sync non-destructively
    /// without wiping credentials, caches, or `Pending Changes`.
    fn on_protocol_too_old(&self, min_revision: u32) -> Result<()>;
}

/// Local filesystem [`ContentStore`] used on Wave 1 Linux: stores disposable blocks
/// under `cache/blocks/` and durable `Available Offline` copies under `data/offline/`.
///
/// Includes a revocation gate (`revoked` + `RwLock`) so concurrent in-flight downloads
/// drain before purge and can never recreate `offline/` files after `lock` or `wipe`.
#[derive(Debug, Clone)]
pub struct LocalContentStore {
    paths: AccountStoragePaths,
    revoked: Arc<AtomicBool>,
    io_gate: Arc<RwLock<()>>,
}

impl LocalContentStore {
    /// Creates a `LocalContentStore` bound to an account's two-tier paths.
    pub fn new(paths: AccountStoragePaths) -> Self {
        Self {
            paths,
            revoked: Arc::new(AtomicBool::new(false)),
            io_gate: Arc::new(RwLock::new(())),
        }
    }

    /// Re-enables offline writes after a locked account re-authenticates.
    pub fn clear_revoked_gate(&self) {
        self.revoked.store(false, Ordering::SeqCst);
    }

    /// Writes `Available Offline` bytes for `item_id` atomically into the durable `offline/`
    /// tier (`0700` directory, `0600` temp file from creation, `sync_all`, atomic rename).
    /// Fails with [`DriveError::ContentStoreRevoked`] once `lock` or `wipe` has started.
    pub fn write_offline_bytes(&self, item_id: &str, bytes: &[u8]) -> Result<PathBuf> {
        let _read_guard = self
            .io_gate
            .read()
            .map_err(|_| DriveError::StorageDb("content store gate poisoned".to_string()))?;
        if self.revoked.load(Ordering::SeqCst) {
            return Err(DriveError::ContentStoreRevoked);
        }

        let target = self.paths.offline_file_path(item_id)?;
        ensure_private_dir(&self.paths.offline_dir)?;

        let tmp = self
            .paths
            .offline_dir
            .join(format!(".{item_id}.{}.tmp", uuid::Uuid::new_v4()));

        let write_result = (|| -> std::io::Result<()> {
            let mut opts = OpenOptions::new();
            opts.create_new(true).write(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut file = opts.open(&tmp)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            Ok(())
        })();

        if let Err(source) = write_result {
            let _ = fs::remove_file(&tmp);
            return Err(DriveError::Io { path: tmp, source });
        }

        fs::rename(&tmp, &target).map_err(|source| {
            let _ = fs::remove_file(&tmp);
            DriveError::Io {
                path: target.clone(),
                source,
            }
        })?;
        sync_dir(&self.paths.offline_dir)?;
        Ok(target)
    }

    /// Creates a private (`0600`) temporary staging file inside `offline/` for streaming
    /// large `Available Offline` downloads directly to disk with O(1) memory.
    /// Fails with [`DriveError::ContentStoreRevoked`] once `lock` or `wipe` has started.
    pub fn create_offline_temp_file(&self, item_id: &str) -> Result<(PathBuf, fs::File)> {
        let _read_guard = self
            .io_gate
            .read()
            .map_err(|_| DriveError::StorageDb("content store gate poisoned".to_string()))?;
        if self.revoked.load(Ordering::SeqCst) {
            return Err(DriveError::ContentStoreRevoked);
        }
        validate_safe_item_filename(item_id)?;
        ensure_private_dir(&self.paths.offline_dir)?;

        let tmp = self
            .paths
            .offline_dir
            .join(format!(".{item_id}.{}.tmp", uuid::Uuid::new_v4()));
        let mut opts = OpenOptions::new();
        opts.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let file = opts.open(&tmp).map_err(|source| DriveError::Io {
            path: tmp.clone(),
            source,
        })?;
        Ok((tmp, file))
    }

    /// Atomically commits a fully written & synced temporary staging file into
    /// `offline/<item_id>` under the revocation gate, fsyncing the parent directory
    /// so power loss cannot leave the durable DB ahead of the file on disk.
    pub fn commit_offline_temp_file(&self, item_id: &str, tmp_path: &Path) -> Result<PathBuf> {
        let _read_guard = self
            .io_gate
            .read()
            .map_err(|_| DriveError::StorageDb("content store gate poisoned".to_string()))?;
        if self.revoked.load(Ordering::SeqCst) {
            let _ = fs::remove_file(tmp_path);
            return Err(DriveError::ContentStoreRevoked);
        }

        let target = self.paths.offline_file_path(item_id)?;
        fs::rename(tmp_path, &target).map_err(|source| {
            let _ = fs::remove_file(tmp_path);
            DriveError::Io {
                path: target.clone(),
                source,
            }
        })?;
        sync_dir(&self.paths.offline_dir)?;
        Ok(target)
    }

    /// Reads durable `Available Offline` bytes for `item_id`, if present.
    pub fn read_offline_bytes(&self, item_id: &str) -> Result<Option<Vec<u8>>> {
        let target = self.paths.offline_file_path(item_id)?;
        match fs::read(&target) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(source) => Err(DriveError::Io {
                path: target,
                source,
            }),
        }
    }

    /// Removes durable `Available Offline` bytes for `item_id` if present,
    /// returning the byte size removed (or `0` if absent).
    pub fn remove_offline_bytes(&self, item_id: &str) -> Result<u64> {
        let target = self.paths.offline_file_path(item_id)?;
        let size = match fs::symlink_metadata(&target) {
            Ok(meta) => meta.len(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(0),
            Err(source) => {
                return Err(DriveError::Io {
                    path: target,
                    source,
                });
            }
        };
        remove_path_any(&target)?;
        Ok(size)
    }

    /// Lists item IDs currently materialized as regular files inside `offline/`
    /// (ignoring hidden `.tmp` staging files).
    pub fn list_offline_item_ids(&self) -> Result<Vec<String>> {
        let entries = match fs::read_dir(&self.paths.offline_dir) {
            Ok(rd) => rd,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(source) => {
                return Err(DriveError::Io {
                    path: self.paths.offline_dir.clone(),
                    source,
                });
            }
        };
        let mut ids = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|source| DriveError::Io {
                path: self.paths.offline_dir.clone(),
                source,
            })?;
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if name_str.starts_with('.') {
                continue;
            }
            if entry.path().is_file() {
                ids.push(name_str.into_owned());
            }
        }
        ids.sort();
        Ok(ids)
    }

    /// Writes one 256 KiB auto-cache block atomically into `blocks/<item_id>.<block_index>.blk`
    /// under the revocation gate (`0700` dir, `0600` temp file, atomic rename).
    pub fn write_block_bytes(
        &self,
        item_id: &str,
        block_index: u64,
        bytes: &[u8],
    ) -> Result<PathBuf> {
        let _read_guard = self
            .io_gate
            .read()
            .map_err(|_| DriveError::StorageDb("content store gate poisoned".to_string()))?;
        if self.revoked.load(Ordering::SeqCst) {
            return Err(DriveError::ContentStoreRevoked);
        }

        let target = self.paths.block_file_path(item_id, block_index)?;
        ensure_private_dir(&self.paths.blocks_dir)?;

        let tmp = self.paths.blocks_dir.join(format!(
            ".{item_id}.{block_index}.{}.tmp",
            uuid::Uuid::new_v4()
        ));

        let write_result = (|| -> std::io::Result<()> {
            let mut opts = OpenOptions::new();
            opts.create_new(true).write(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut file = opts.open(&tmp)?;
            file.write_all(bytes)?;
            Ok(())
        })();

        if let Err(source) = write_result {
            let _ = fs::remove_file(&tmp);
            return Err(DriveError::Io { path: tmp, source });
        }

        fs::rename(&tmp, &target).map_err(|source| {
            let _ = fs::remove_file(&tmp);
            DriveError::Io {
                path: target.clone(),
                source,
            }
        })?;
        Ok(target)
    }

    /// Reads one cached 256 KiB block from `blocks/<item_id>.<block_index>.blk`, if present.
    pub fn read_block_bytes(&self, item_id: &str, block_index: u64) -> Result<Option<Vec<u8>>> {
        let target = self.paths.block_file_path(item_id, block_index)?;
        match fs::read(&target) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(source) => Err(DriveError::Io {
                path: target,
                source,
            }),
        }
    }

    /// Removes a single cached block file if present.
    pub fn remove_block_file(&self, item_id: &str, block_index: u64) -> Result<()> {
        let target = self.paths.block_file_path(item_id, block_index)?;
        remove_path_any(&target)
    }

    /// Removes orphaned `.tmp` staging files left behind by an interrupted write in
    /// `blocks/` and `offline/`.
    pub fn clean_stale_temp_files(&self) -> Result<()> {
        for dir in [&self.paths.blocks_dir, &self.paths.offline_dir] {
            let entries = match fs::read_dir(dir) {
                Ok(rd) => rd,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(source) => {
                    return Err(DriveError::Io {
                        path: dir.clone(),
                        source,
                    });
                }
            };
            for entry in entries {
                let entry = entry.map_err(|source| DriveError::Io {
                    path: dir.clone(),
                    source,
                })?;
                let name = entry.file_name();
                let name_str = name.to_string_lossy();
                if name_str.starts_with('.') && name_str.ends_with(".tmp") {
                    let _ = remove_path_any(&entry.path());
                }
            }
        }
        Ok(())
    }

    fn invalidate_blocks_for_item(&self, item_id: &str) -> Result<()> {
        validate_safe_item_filename(item_id)?;
        let entries = match fs::read_dir(&self.paths.blocks_dir) {
            Ok(rd) => rd,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(source) => {
                return Err(DriveError::Io {
                    path: self.paths.blocks_dir.clone(),
                    source,
                });
            }
        };
        let prefix = format!("{item_id}.");
        for entry in entries {
            let entry = entry.map_err(|source| DriveError::Io {
                path: self.paths.blocks_dir.clone(),
                source,
            })?;
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if name_str == item_id || name_str.starts_with(&prefix) {
                remove_path_any(&entry.path())?;
            }
        }
        Ok(())
    }
}

impl ContentStore for LocalContentStore {
    fn on_remote_item_updated(&self, item: &RemoteDriveItem) -> Result<()> {
        self.invalidate_blocks_for_item(&item.id)
    }

    fn on_remote_item_removed(&self, item_id: &str) -> Result<()> {
        self.invalidate_blocks_for_item(item_id)?;
        let offline = self.paths.offline_file_path(item_id)?;
        remove_path_any(&offline)
    }

    fn on_cache_reset(&self) -> Result<()> {
        clear_dir_contents(&self.paths.blocks_dir)
    }

    fn purge_synced_offline_bytes(&self) -> Result<()> {
        self.revoked.store(true, Ordering::SeqCst);
        let _write_guard = self
            .io_gate
            .write()
            .map_err(|_| DriveError::StorageDb("content store gate poisoned".to_string()))?;
        clear_dir_contents(&self.paths.blocks_dir)?;
        clear_dir_contents(&self.paths.offline_dir)
    }

    fn purge_all_bytes(&self) -> Result<()> {
        self.revoked.store(true, Ordering::SeqCst);
        let _write_guard = self
            .io_gate
            .write()
            .map_err(|_| DriveError::StorageDb("content store gate poisoned".to_string()))?;
        clear_dir_contents(&self.paths.blocks_dir)?;
        clear_dir_contents(&self.paths.offline_dir)
    }

    fn has_offline_bytes(&self, item_id: &str) -> Result<bool> {
        let target = self.paths.offline_file_path(item_id)?;
        Ok(target.is_file())
    }
}

/// Zero-local-cache [`ContentStore`] for platforms where the OS owns materialized file
/// hydration and eviction (Wave 2 macOS `fileproviderd`, Wave 3 Windows `CldApi.dll`).
#[derive(Debug, Default, Clone, Copy)]
pub struct OsManagedContentStore;

impl ContentStore for OsManagedContentStore {
    fn on_remote_item_updated(&self, _item: &RemoteDriveItem) -> Result<()> {
        Ok(())
    }

    fn on_remote_item_removed(&self, _item_id: &str) -> Result<()> {
        Ok(())
    }

    fn on_cache_reset(&self) -> Result<()> {
        Ok(())
    }

    fn purge_synced_offline_bytes(&self) -> Result<()> {
        Ok(())
    }

    fn purge_all_bytes(&self) -> Result<()> {
        Ok(())
    }

    fn has_offline_bytes(&self, _item_id: &str) -> Result<bool> {
        Ok(false)
    }
}

/// No-op [`OsSyncAdapter`] suitable for headless sync tests and CLI utilities.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopOsSyncAdapter;

impl OsSyncAdapter for NoopOsSyncAdapter {
    fn on_tree_reconciled(&self, _batch: &TreeChangeBatch) -> Result<()> {
        Ok(())
    }

    fn on_revocation_started(&self, _reason: Option<&str>) -> Result<()> {
        Ok(())
    }

    fn on_account_locked(&self, _reason: Option<&str>) -> Result<()> {
        Ok(())
    }

    fn on_account_wiped(&self, _reason: Option<&str>) -> Result<()> {
        Ok(())
    }

    fn on_protocol_too_old(&self, _min_revision: u32) -> Result<()> {
        Ok(())
    }
}

fn sync_dir(dir: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        let f = fs::File::open(dir).map_err(|source| DriveError::Io {
            path: dir.to_path_buf(),
            source,
        })?;
        f.sync_all().map_err(|source| DriveError::Io {
            path: dir.to_path_buf(),
            source,
        })?;
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
    }
    Ok(())
}

fn clear_dir_contents(dir: &Path) -> Result<()> {
    let entries = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(source) => {
            return Err(DriveError::Io {
                path: dir.to_path_buf(),
                source,
            });
        }
    };
    for entry in entries {
        let entry = entry.map_err(|source| DriveError::Io {
            path: dir.to_path_buf(),
            source,
        })?;
        remove_path_any(&entry.path())?;
    }
    Ok(())
}

fn remove_path_any(path: &Path) -> Result<()> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(source) => {
            return Err(DriveError::Io {
                path: path.to_path_buf(),
                source,
            });
        }
    };
    if meta.is_dir() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    }
    .map_err(|source| DriveError::Io {
        path: path.to_path_buf(),
        source,
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use crate::config::{AccountKey, InstanceUrl};
    use crate::storage::{AccountStorage, StorageRoots};

    fn test_storage() -> (tempfile::TempDir, AccountStorage) {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let key = AccountKey::new(
            InstanceUrl::parse("https://cloud.example.test").unwrap(),
            "usr_1",
        )
        .unwrap();
        let storage = AccountStorage::open(&roots, &key).unwrap();
        (tmp, storage)
    }

    #[test]
    fn local_content_store_isolates_cache_reset_from_durable_offline_and_gates_post_revocation_writes(
    ) {
        let (_tmp, storage) = test_storage();
        let store = LocalContentStore::new(storage.paths().clone());

        let blk = storage.paths().blocks_dir.join("drv_1.0.blk");
        fs::write(&blk, b"auto-cache-block").unwrap();
        store.write_offline_bytes("drv_1", b"offline-body").unwrap();
        let staged = storage.paths().staged_dir.join("pch_1.bin");
        fs::write(&staged, b"unsent-local-edit").unwrap();
        let conflict = storage.paths().conflicts_dir.join("cnf_1.bin");
        fs::write(&conflict, b"server-conflict-copy").unwrap();

        assert!(store.has_offline_bytes("drv_1").unwrap());
        assert_eq!(
            store.read_offline_bytes("drv_1").unwrap().as_deref(),
            Some(&b"offline-body"[..])
        );

        // Cache reset clears auto-cache blocks ONLY; durable offline copy survives!
        store.on_cache_reset().unwrap();
        assert!(!blk.exists());
        assert!(store.has_offline_bytes("drv_1").unwrap());

        // Lock purges synced offline bytes + blocks, keeps staged Pending Changes & conflicts,
        // and blocks late concurrent downloads from recreating offline bytes!
        fs::write(&blk, b"auto-cache-block-2").unwrap();
        store.purge_synced_offline_bytes().unwrap();
        assert!(!blk.exists());
        assert!(!store.has_offline_bytes("drv_1").unwrap());
        assert_eq!(fs::read(&staged).unwrap(), b"unsent-local-edit");
        assert_eq!(fs::read(&conflict).unwrap(), b"server-conflict-copy");

        let err = store
            .write_offline_bytes("drv_late", b"should-not-write")
            .expect_err("post-revocation write must be rejected");
        assert!(matches!(err, DriveError::ContentStoreRevoked));
        assert!(!store.has_offline_bytes("drv_late").unwrap());
    }

    #[test]
    fn os_managed_content_store_is_object_safe_and_stores_zero_duplicate_bytes() {
        let store: Box<dyn ContentStore> = Box::new(OsManagedContentStore);
        assert!(!store.has_offline_bytes("drv_1").unwrap());
        store.on_cache_reset().unwrap();
        store.purge_synced_offline_bytes().unwrap();
        store.purge_all_bytes().unwrap();
    }
}

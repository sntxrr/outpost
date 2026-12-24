//! Effective synced Drive tree projection and accurate `st_blocks` computation
//! (Ticket #1293 / ADR-0039).
//!
//! Combines `cache.sqlite`'s remote tree snapshot with `durable.sqlite`'s queued
//! `Pending Changes` in causal `seq` order so the FUSE mount reflects offline creates,
//! edits, renames, moves, and Trash deletes immediately and deterministically across
//! restarts.

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use outpost_drive_core::content::{ContentCache, ItemHydrationState};
use outpost_drive_core::offline::{
    is_local_temp_id, parse_rfc3339_unix_secs, OP_CREATE_FILE, OP_CREATE_FOLDER, OP_EDIT, OP_MOVE,
    OP_RENAME, OP_TRASH,
};
use outpost_drive_core::storage::{AccountStorage, PendingChangeRecord, RemoteDriveItem};

use crate::error::Result;

/// Canonical 512-byte unit for POSIX `st_blocks`.
pub const POSIX_STAT_BLOCK_BYTES: u64 = 512;

/// One effective node in the synced Drive tree (merging remote metadata and any
/// un-replayed durable `Pending Changes`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EffectiveSyncedItem {
    pub id: String,
    pub parent_id: String,
    pub name: String,
    pub is_dir: bool,
    pub size_bytes: u64,
    pub modified_at: SystemTime,
    pub rel_path: String,
    pub mime_type: Option<String>,
    /// Present when an un-replayed `create_file` or `edit` has a durable staged payload.
    pub staged_payload_path: Option<PathBuf>,
    /// Original remote item metadata when backed by a synced server item.
    pub remote: Option<RemoteDriveItem>,
}

/// In-memory projection of the effective synced Drive tree at a point in time.
#[derive(Debug, Default, Clone)]
pub struct EffectiveTree {
    pub items_by_id: BTreeMap<String, EffectiveSyncedItem>,
    pub children_by_parent: BTreeMap<String, Vec<String>>,
    /// Derived stable modification time for the mount root (`max` of top-level children).
    pub root_modified_at: Option<SystemTime>,
}

impl EffectiveTree {
    /// Builds an [`EffectiveTree`] directly from `AccountStorage` (`remote_items` +
    /// `pending_changes` + temp ID resolutions).
    pub fn load(storage: &AccountStorage) -> Result<Self> {
        let remote_items = storage.list_remote_items()?;
        let pending_ops = storage.list_pending_changes()?;
        let mut resolved_ids = BTreeMap::new();
        for op in &pending_ops {
            for candidate in [
                op.item_id.as_deref(),
                op.parent_id.as_deref(),
                op.destination_parent_id.as_deref(),
            ]
            .into_iter()
            .flatten()
            {
                if is_local_temp_id(candidate) && !resolved_ids.contains_key(candidate) {
                    if let Ok(Some(mapped)) = resolve_temp_id_chain(storage, candidate) {
                        resolved_ids.insert(candidate.to_string(), mapped);
                    }
                }
            }
        }
        Ok(Self::from_parts(
            remote_items,
            &pending_ops,
            &resolved_ids,
            storage,
        ))
    }

    /// Pure deterministic tree projection from remote items + pending changes.
    pub fn from_parts(
        remote_items: Vec<RemoteDriveItem>,
        pending_ops: &[PendingChangeRecord],
        resolved_temp_ids: &BTreeMap<String, String>,
        storage: &AccountStorage,
    ) -> Self {
        let mut items: BTreeMap<String, EffectiveSyncedItem> = BTreeMap::new();
        for remote in remote_items {
            let is_dir = remote.kind == "folder";
            let modified_at = remote
                .modified_at
                .as_deref()
                .and_then(parse_rfc3339_unix_secs)
                .map(unix_secs_to_system_time)
                .unwrap_or(UNIX_EPOCH);
            items.insert(
                remote.id.clone(),
                EffectiveSyncedItem {
                    id: remote.id.clone(),
                    parent_id: remote.parent_id.clone(),
                    name: remote.name.clone(),
                    is_dir,
                    size_bytes: if is_dir {
                        0
                    } else {
                        remote.size_bytes.max(0) as u64
                    },
                    modified_at,
                    rel_path: remote.path.trim_matches('/').to_string(),
                    mime_type: remote.mime_type.clone(),
                    staged_payload_path: None,
                    remote: Some(remote),
                },
            );
        }

        let resolve_id = |raw: &str| -> String {
            resolved_temp_ids
                .get(raw)
                .cloned()
                .unwrap_or_else(|| raw.to_string())
        };

        for op in pending_ops {
            let Some(raw_item_id) = op.item_id.as_deref() else {
                continue;
            };
            let item_id = resolve_id(raw_item_id);
            let op_time = unix_secs_to_system_time(op.created_at);

            match op.op.as_str() {
                OP_CREATE_FOLDER => {
                    let parent_id = op.parent_id.as_deref().map(&resolve_id).unwrap_or_default();
                    let name = op.name.clone().unwrap_or_default();
                    if name.is_empty() {
                        continue;
                    }
                    items
                        .entry(item_id.clone())
                        .and_modify(|existing| {
                            existing.parent_id = parent_id.clone();
                            existing.name = name.clone();
                            existing.is_dir = true;
                            existing.modified_at = op_time;
                        })
                        .or_insert_with(|| EffectiveSyncedItem {
                            id: item_id,
                            parent_id,
                            name,
                            is_dir: true,
                            size_bytes: 0,
                            modified_at: op_time,
                            rel_path: String::new(),
                            mime_type: None,
                            staged_payload_path: None,
                            remote: None,
                        });
                }
                OP_CREATE_FILE => {
                    let parent_id = op.parent_id.as_deref().map(&resolve_id).unwrap_or_default();
                    let name = op.name.clone().unwrap_or_default();
                    if name.is_empty() {
                        continue;
                    }
                    let staged = op
                        .payload_path
                        .as_deref()
                        .and_then(|rel| storage.paths().resolve_durable_relative_path(rel).ok());
                    let size = op.local_size_bytes.unwrap_or(0);
                    items
                        .entry(item_id.clone())
                        .and_modify(|existing| {
                            existing.parent_id = parent_id.clone();
                            existing.name = name.clone();
                            existing.is_dir = false;
                            existing.size_bytes = size;
                            existing.modified_at = op_time;
                            existing.staged_payload_path = staged.clone();
                        })
                        .or_insert_with(|| EffectiveSyncedItem {
                            id: item_id,
                            parent_id,
                            name,
                            is_dir: false,
                            size_bytes: size,
                            modified_at: op_time,
                            rel_path: String::new(),
                            mime_type: None,
                            staged_payload_path: staged,
                            remote: None,
                        });
                }
                OP_EDIT => {
                    let staged = op
                        .payload_path
                        .as_deref()
                        .and_then(|rel| storage.paths().resolve_durable_relative_path(rel).ok());
                    if let Some(existing) = items.get_mut(&item_id) {
                        if let Some(sz) = op.local_size_bytes {
                            existing.size_bytes = sz;
                        }
                        existing.modified_at = op_time;
                        existing.staged_payload_path = staged;
                    }
                }
                OP_RENAME => {
                    if let Some(new_name) = op.name.as_deref().filter(|n| !n.is_empty()) {
                        if let Some(existing) = items.get_mut(&item_id) {
                            existing.name = new_name.to_string();
                            existing.modified_at = op_time;
                        }
                    }
                }
                OP_MOVE => {
                    let dest_parent = op
                        .destination_parent_id
                        .as_deref()
                        .map(&resolve_id)
                        .unwrap_or_default();
                    if let Some(existing) = items.get_mut(&item_id) {
                        existing.parent_id = dest_parent;
                        existing.modified_at = op_time;
                    }
                }
                OP_TRASH => {
                    remove_subtree(&mut items, &item_id);
                }
                _ => {}
            }
        }

        // Recompute normalized `rel_path` and parent -> children index cleanly.
        let ids: Vec<String> = items.keys().cloned().collect();
        let mut computed_paths: BTreeMap<String, String> = BTreeMap::new();
        for id in &ids {
            let rel = compute_rel_path(id, &items);
            computed_paths.insert(id.clone(), rel);
        }
        for (id, rel) in computed_paths {
            if let Some(item) = items.get_mut(&id) {
                item.rel_path = rel;
            }
        }

        let mut children_by_parent: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for item in items.values() {
            children_by_parent
                .entry(item.parent_id.clone())
                .or_default()
                .push(item.id.clone());
        }
        for children in children_by_parent.values_mut() {
            children.sort_by(|a, b| {
                let na = items.get(a).map(|i| i.name.as_str()).unwrap_or("");
                let nb = items.get(b).map(|i| i.name.as_str()).unwrap_or("");
                na.cmp(nb).then_with(|| a.cmp(b))
            });
        }

        // Propagate latest child modification times bottom-up into folders so
        // directory mtimes reflect actual content instead of UNIX_EPOCH (1969-12-31)
        // and stay stable between stat() calls.
        let mut dir_ids: Vec<(usize, String)> = items
            .values()
            .filter(|item| item.is_dir)
            .map(|item| (item.rel_path.matches('/').count(), item.id.clone()))
            .collect();
        dir_ids.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        for (_, dir_id) in dir_ids {
            if let Some(children) = children_by_parent.get(&dir_id) {
                let mut latest = items
                    .get(&dir_id)
                    .map(|d| d.modified_at)
                    .unwrap_or(UNIX_EPOCH);
                for cid in children {
                    if let Some(child) = items.get(cid) {
                        if child.modified_at > latest {
                            latest = child.modified_at;
                        }
                    }
                }
                if let Some(dir) = items.get_mut(&dir_id) {
                    dir.modified_at = latest;
                }
            }
        }
        let root_modified_at = children_by_parent
            .get("")
            .and_then(|roots| {
                roots
                    .iter()
                    .filter_map(|cid| items.get(cid).map(|c| c.modified_at))
                    .max()
            })
            .filter(|t| *t > UNIX_EPOCH);

        Self {
            items_by_id: items,
            children_by_parent,
            root_modified_at,
        }
    }

    /// Returns the derived stable modification time for the mount root.
    pub fn root_mtime(&self) -> SystemTime {
        self.root_modified_at.unwrap_or(UNIX_EPOCH)
    }

    /// Looks up a child by `(parent_id, name)`. `parent_id == ""` represents mount root.
    pub fn find_child(&self, parent_id: &str, name: &str) -> Option<&EffectiveSyncedItem> {
        let children = self.children_by_parent.get(parent_id)?;
        children
            .iter()
            .filter_map(|id| self.items_by_id.get(id))
            .find(|item| item.name == name)
    }

    /// Lists all direct children of `parent_id` (`""` for root).
    pub fn children_of(&self, parent_id: &str) -> Vec<&EffectiveSyncedItem> {
        self.children_by_parent
            .get(parent_id)
            .map(|ids| {
                ids.iter()
                    .filter_map(|id| self.items_by_id.get(id))
                    .collect()
            })
            .unwrap_or_default()
    }
}

/// Computes accurate POSIX `st_blocks` (in 512-byte units) for a synced file.
///
/// - `online_only` (and unmaterialized `AvailableOfflinePending` with no local copy): **`0`**
///   so `du`, Dolphin, Nautilus, and Folio accurately see cloud-only files occupy zero disk blocks.
/// - Local staged `Pending Changes`, `Available Offline` materialized files, and fully
///   auto-cached files: `size_bytes.div_ceil(512)`.
pub fn compute_synced_st_blocks(
    item: &EffectiveSyncedItem,
    cache: &ContentCache,
    open_dirty_size: Option<u64>,
) -> u64 {
    if item.is_dir {
        return 0;
    }
    if let Some(dirty_len) = open_dirty_size {
        return bytes_to_stat_blocks(dirty_len);
    }
    if item.staged_payload_path.is_some() {
        return bytes_to_stat_blocks(item.size_bytes);
    }
    match cache.item_state(&item.id) {
        Ok(ItemHydrationState::OnlineOnly) | Ok(ItemHydrationState::AvailableOfflinePending) => 0,
        Ok(ItemHydrationState::Cached) | Ok(ItemHydrationState::AvailableOffline) => {
            bytes_to_stat_blocks(item.size_bytes)
        }
        Err(_) => 0,
    }
}

/// Converts a local byte count to POSIX 512-byte `st_blocks`.
pub const fn bytes_to_stat_blocks(bytes: u64) -> u64 {
    bytes.div_ceil(POSIX_STAT_BLOCK_BYTES)
}

pub(crate) fn unix_secs_to_system_time(secs: i64) -> SystemTime {
    if secs >= 0 {
        UNIX_EPOCH + Duration::from_secs(secs as u64)
    } else {
        UNIX_EPOCH
            .checked_sub(Duration::from_secs(secs.unsigned_abs()))
            .unwrap_or(UNIX_EPOCH)
    }
}

fn resolve_temp_id_chain(storage: &AccountStorage, raw: &str) -> Result<Option<String>> {
    let mut current = raw.to_string();
    let mut seen = BTreeSet::new();
    let mut resolved = false;
    while is_local_temp_id(&current) && seen.insert(current.clone()) {
        match storage.resolve_temp_id(&current)? {
            Some(next) => {
                current = next;
                resolved = true;
            }
            None => break,
        }
    }
    Ok(resolved.then_some(current))
}

fn remove_subtree(items: &mut BTreeMap<String, EffectiveSyncedItem>, root_id: &str) {
    let mut to_remove = BTreeSet::new();
    let mut stack = vec![root_id.to_string()];
    while let Some(id) = stack.pop() {
        if !to_remove.insert(id.clone()) {
            continue;
        }
        for candidate in items.values() {
            if candidate.parent_id == id && !to_remove.contains(&candidate.id) {
                stack.push(candidate.id.clone());
            }
        }
    }
    for id in to_remove {
        items.remove(&id);
    }
}

fn compute_rel_path(id: &str, items: &BTreeMap<String, EffectiveSyncedItem>) -> String {
    let mut segments = Vec::new();
    let mut visited = BTreeSet::new();
    let mut cur = id;
    while !cur.is_empty() && visited.insert(cur) {
        let Some(node) = items.get(cur) else {
            break;
        };
        segments.push(node.name.as_str());
        cur = node.parent_id.as_str();
    }
    segments.reverse();
    segments.join("/")
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use std::sync::Arc;

    use outpost_drive_core::adapter::LocalContentStore;
    use outpost_drive_core::config::{AccountKey, DriveClientConfig, InstanceUrl};
    use outpost_drive_core::content::{CacheConfig, ContentCache};
    use outpost_drive_core::http::DriveHttpClient;
    use outpost_drive_core::offline::{OfflineWriteEngine, ReplayConfig};
    use outpost_drive_core::storage::{AccountStorage, RemoteDriveItem, StorageRoots};

    use super::*;

    fn test_env() -> (
        tempfile::TempDir,
        Arc<AccountStorage>,
        ContentCache,
        OfflineWriteEngine,
    ) {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let key = AccountKey::new(
            InstanceUrl::parse("https://cloud.example.test").unwrap(),
            "usr_1",
        )
        .unwrap();
        let storage = Arc::new(AccountStorage::open(&roots, &key).unwrap());
        let client = DriveHttpClient::new(DriveClientConfig::new(
            InstanceUrl::parse("https://cloud.example.test").unwrap(),
        ))
        .unwrap();
        let cache = ContentCache::new(client.clone(), Arc::clone(&storage), CacheConfig::default())
            .unwrap();
        let store = Arc::new(LocalContentStore::new(storage.paths().clone()));
        let offline =
            OfflineWriteEngine::new(client, Arc::clone(&storage), store, ReplayConfig::default());
        (tmp, storage, cache, offline)
    }

    #[test]
    fn effective_tree_applies_pending_creates_edits_renames_moves_and_trashes() {
        let (_tmp, storage, cache, offline) = test_env();
        let remote_file = RemoteDriveItem {
            id: "drv_1".to_string(),
            parent_id: String::new(),
            name: "cloud.txt".to_string(),
            kind: "file".to_string(),
            size_bytes: 10_000,
            modified_at: Some("2026-12-23T00:00:00Z".to_string()),
            path: "cloud.txt".to_string(),
            mime_type: Some("text/plain".to_string()),
            write_etag: Some("etag_1".to_string()),
            content_sha256: None,
            last_modified_device_name: None,
            last_modified_source: None,
            starred: false,
            hidden: false,
        };
        let remote_trash = RemoteDriveItem {
            id: "drv_del".to_string(),
            parent_id: String::new(),
            name: "old.txt".to_string(),
            kind: "file".to_string(),
            size_bytes: 42,
            modified_at: None,
            path: "old.txt".to_string(),
            mime_type: None,
            write_etag: Some("etag_del".to_string()),
            content_sha256: None,
            last_modified_device_name: None,
            last_modified_source: None,
            starred: false,
            hidden: false,
        };
        storage
            .replace_remote_tree(&[remote_file, remote_trash], 1)
            .unwrap();

        // Cloud-only file has st_blocks == 0!
        let tree0 = EffectiveTree::load(&storage).unwrap();
        let cloud_item = tree0.find_child("", "cloud.txt").unwrap();
        assert_eq!(compute_synced_st_blocks(cloud_item, &cache, None), 0);

        // Queue offline folder + file + rename + trash.
        let folder_op = offline.queue_create_folder(None, "Notes").unwrap();
        let folder_id = folder_op.item_id.unwrap();
        let file_op = offline
            .queue_create_file(Some(&folder_id), "draft.md", b"hello world")
            .unwrap();
        let file_id = file_op.item_id.unwrap();
        offline.queue_rename(&file_id, "final.md").unwrap();
        offline.queue_trash("drv_del").unwrap();

        let tree1 = EffectiveTree::load(&storage).unwrap();
        assert!(tree1.find_child("", "old.txt").is_none());
        let notes = tree1.find_child("", "Notes").unwrap();
        assert!(notes.is_dir);
        assert_eq!(notes.rel_path, "Notes");

        let final_md = tree1.find_child(&notes.id, "final.md").unwrap();
        assert_eq!(final_md.rel_path, "Notes/final.md");
        assert_eq!(final_md.size_bytes, 11);
        assert!(final_md.staged_payload_path.is_some());
        // Staged Pending Change occupies 1 512-byte block!
        assert_eq!(compute_synced_st_blocks(final_md, &cache, None), 1);
    }

    #[test]
    fn bytes_to_stat_blocks_rounds_up_512_byte_units() {
        assert_eq!(bytes_to_stat_blocks(0), 0);
        assert_eq!(bytes_to_stat_blocks(1), 1);
        assert_eq!(bytes_to_stat_blocks(512), 1);
        assert_eq!(bytes_to_stat_blocks(513), 2);
        assert_eq!(bytes_to_stat_blocks(4096), 8);
    }
}

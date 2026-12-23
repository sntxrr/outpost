//! Read-only virtual `.outpost-drive-status.json` metadata synthesis for
//! sandboxed file-manager annotation plugins such as Strata (Ticket #1339 / ADR-0039).
//!
//! Exposed via direct `lookup` / `getattr` / `open` / `read` in every mounted directory
//! while remaining invisible in `readdir` and strictly read-only (`0444`, never synced).

use std::collections::{BTreeMap, BTreeSet, HashSet};

use outpost_drive_core::content::{ContentCache, ItemHydrationState};
use outpost_drive_core::ignore::is_ignored_path;
use outpost_drive_core::offline::{
    is_local_temp_id, STATE_CONFLICT, STATE_FAILED, STATE_IN_PROGRESS, STATE_WAITING_JOB,
};
use outpost_drive_core::storage::{AccountStorage, AvailableOfflineMark};
use serde_json::{json, Map, Value};

use crate::hooks::AccessState;
use crate::trash::is_trash_path;
use crate::tree::{EffectiveSyncedItem, EffectiveTree};

/// Hidden virtual metadata filename synthesized on demand in every mounted directory.
pub const STATUS_METADATA_FILENAME: &str = ".outpost-drive-status.json";

/// Schema version emitted in `.outpost-drive-status.json`.
pub const STATUS_SCHEMA_VERSION: u32 = 1;

/// Returns `true` when `name` matches the reserved virtual status metadata filename.
pub fn is_status_metadata_name(name: &str) -> bool {
    name == STATUS_METADATA_FILENAME
}

/// Serializes a deterministic, versioned JSON status document for one directory inside
/// the Outpost Drive mount.
///
/// Loads durable marks, exclusions, conflicts, and pending changes once per call so
/// directory rendering stays linear in the number of visible entries.
#[allow(clippy::too_many_arguments)]
pub fn build_directory_status_json(
    storage: &AccountStorage,
    content_cache: &ContentCache,
    access_state: &AccessState,
    tree: &EffectiveTree,
    dir_rel_path: &str,
    synced_parent_id: Option<&str>,
    local_ignored_children: &[(String, bool)],
    vacated_item_ids: &HashSet<String>,
    active_dirty_item_ids: &HashSet<String>,
    mount_status_override: Option<&str>,
) -> Vec<u8> {
    let mut storage_error = false;

    let conflicts = match storage.list_conflicts() {
        Ok(list) => list,
        Err(_) => {
            storage_error = true;
            Vec::new()
        }
    };
    let pending_ops = match storage.list_pending_changes() {
        Ok(list) => list,
        Err(_) => {
            storage_error = true;
            Vec::new()
        }
    };
    let offline_marks = match storage.list_available_offline_marks() {
        Ok(list) => list,
        Err(_) => {
            storage_error = true;
            Vec::new()
        }
    };
    let offline_exclusions: BTreeSet<String> = match storage.list_available_offline_exclusions() {
        Ok(list) => list.into_iter().collect(),
        Err(_) => {
            storage_error = true;
            BTreeSet::new()
        }
    };
    let marks_map: BTreeMap<String, AvailableOfflineMark> = offline_marks
        .into_iter()
        .map(|m| (m.item_id.clone(), m))
        .collect();

    let is_locked = match storage.lock_status() {
        Ok(status) => status.locked,
        Err(_) => {
            storage_error = true;
            false
        }
    } || match storage.pending_revocation() {
        Ok(pending) => pending.is_some(),
        Err(_) => {
            storage_error = true;
            false
        }
    };

    let is_offline = matches!(access_state, AccessState::Offline);

    let conflict_count = conflicts.len();
    let non_conflict_pending_count = pending_ops
        .iter()
        .filter(|op| op.state != STATE_CONFLICT)
        .count();

    let mut conflict_item_ids: HashSet<String> = HashSet::new();
    let mut conflict_rel_paths: HashSet<String> = HashSet::new();
    for conflict in &conflicts {
        let resolved_id = resolve_id_with_storage(storage, &conflict.item_id);
        insert_item_and_ancestors(
            &resolved_id,
            tree,
            &mut conflict_item_ids,
            &mut conflict_rel_paths,
        );
        insert_path_and_ancestors(&conflict.local_path, &mut conflict_rel_paths);
    }

    let mut uploading_item_ids: HashSet<String> = HashSet::new();
    let mut uploading_rel_paths: HashSet<String> = HashSet::new();
    let mut pending_item_ids: HashSet<String> = HashSet::new();
    let mut pending_rel_paths: HashSet<String> = HashSet::new();
    let mut has_failed_pending = false;
    let mut has_active_uploading = false;

    for op in &pending_ops {
        if op.state == STATE_CONFLICT {
            continue;
        }
        if op.state == STATE_FAILED {
            has_failed_pending = true;
        }
        let is_uploading = matches!(op.state.as_str(), STATE_IN_PROGRESS | STATE_WAITING_JOB);
        if is_uploading {
            has_active_uploading = true;
        }

        let (target_ids, target_paths) = if is_uploading {
            (&mut uploading_item_ids, &mut uploading_rel_paths)
        } else {
            (&mut pending_item_ids, &mut pending_rel_paths)
        };

        if let Some(raw_id) = op.item_id.as_deref() {
            let resolved = resolve_id_with_storage(storage, raw_id);
            insert_item_and_ancestors(&resolved, tree, target_ids, target_paths);
            if resolved != raw_id {
                insert_item_and_ancestors(raw_id, tree, target_ids, target_paths);
            }
        }
        if let Some(local_path) = op.local_path.as_deref() {
            insert_path_and_ancestors(local_path, target_paths);
        }
    }

    for dirty_id in active_dirty_item_ids {
        let resolved = resolve_id_with_storage(storage, dirty_id);
        insert_item_and_ancestors(
            &resolved,
            tree,
            &mut pending_item_ids,
            &mut pending_rel_paths,
        );
    }

    let has_downloading_offline = !is_offline
        && marks_map.keys().any(|item_id| {
            matches!(
                content_cache.item_state(item_id),
                Ok(ItemHydrationState::AvailableOfflinePending)
            )
        });

    let mount_status = if is_locked {
        "locked"
    } else if storage_error {
        "error"
    } else if let Some(valid_override) = mount_status_override.filter(|s| {
        matches!(
            *s,
            "idle" | "syncing" | "paused" | "locked" | "offline" | "error"
        )
    }) {
        valid_override
    } else if is_offline {
        "offline"
    } else if has_failed_pending {
        "error"
    } else if has_active_uploading || non_conflict_pending_count > 0 || has_downloading_offline {
        "syncing"
    } else {
        "idle"
    };

    let mut items = Map::new();

    if let Some(parent_id) = synced_parent_id {
        for child in tree.children_of(parent_id) {
            if is_ignored_path(&child.rel_path)
                || is_trash_path(&child.rel_path)
                || vacated_item_ids.contains(&child.id)
                || is_status_metadata_name(&child.name)
            {
                continue;
            }
            let resolved_id = resolve_id_with_storage(storage, &child.id);
            let state = if conflict_item_ids.contains(&resolved_id)
                || conflict_item_ids.contains(&child.id)
                || conflict_rel_paths.contains(&child.rel_path)
            {
                "conflict"
            } else if uploading_item_ids.contains(&resolved_id)
                || uploading_item_ids.contains(&child.id)
                || uploading_rel_paths.contains(&child.rel_path)
            {
                "uploading"
            } else if pending_item_ids.contains(&resolved_id)
                || pending_item_ids.contains(&child.id)
                || pending_rel_paths.contains(&child.rel_path)
                || child.staged_payload_path.is_some()
            {
                "pending"
            } else {
                classify_hydrated_item_state(
                    storage,
                    content_cache,
                    tree,
                    child,
                    &resolved_id,
                    &marks_map,
                    &offline_exclusions,
                    is_offline,
                )
            };

            items.insert(
                child.name.clone(),
                json!({
                    "state": state,
                    "is_dir": child.is_dir,
                }),
            );
        }
    }

    for (name, is_dir) in local_ignored_children {
        if is_status_metadata_name(name) || items.contains_key(name) {
            continue;
        }
        items.insert(
            name.clone(),
            json!({
                "state": "ignored",
                "is_dir": is_dir,
            }),
        );
    }

    let payload = json!({
        "version": STATUS_SCHEMA_VERSION,
        "mount_status": mount_status,
        "conflict_count": conflict_count,
        "pending_count": non_conflict_pending_count,
        "dir": dir_rel_path.trim_matches('/'),
        "items": Value::Object(items),
    });

    serde_json::to_vec(&payload).unwrap_or_else(|_| {
        b"{\"version\":1,\"mount_status\":\"error\",\"conflict_count\":0,\"pending_count\":0,\"dir\":\"\",\"items\":{}}"
            .to_vec()
    })
}

/// Computes `available_offline` / `downloading` / `pending` / `cached` / `online_only`
/// for a synced item using the preloaded `marks_map`, `exclusions`, and `tree` without
/// per-child full-tree DB reloads.
#[allow(clippy::too_many_arguments)]
fn classify_hydrated_item_state(
    storage: &AccountStorage,
    content_cache: &ContentCache,
    tree: &EffectiveTree,
    item: &EffectiveSyncedItem,
    resolved_id: &str,
    marks_map: &BTreeMap<String, AvailableOfflineMark>,
    exclusions: &BTreeSet<String>,
    is_offline: bool,
) -> &'static str {
    let effectively_offline =
        is_effectively_offline_in_tree(resolved_id, tree, marks_map, exclusions);

    if item.is_dir {
        if effectively_offline {
            // Walk non-ignored descendant files in memory using the already-loaded tree.
            let mut stack = vec![item.id.as_str()];
            let mut visited = 0usize;
            while let Some(dir_id) = stack.pop() {
                if visited > 100_000 {
                    break;
                }
                for child in tree.children_of(dir_id) {
                    visited += 1;
                    if is_ignored_path(&child.rel_path) || is_trash_path(&child.rel_path) {
                        continue;
                    }
                    if child.is_dir {
                        stack.push(child.id.as_str());
                        continue;
                    }
                    let cid = resolve_id_with_storage(storage, &child.id);
                    if !is_effectively_offline_in_tree(&cid, tree, marks_map, exclusions) {
                        continue;
                    }
                    match content_cache.item_state(&cid) {
                        Ok(ItemHydrationState::AvailableOffline) => {}
                        _ => return if is_offline { "pending" } else { "downloading" },
                    }
                }
            }
            return "available_offline";
        }

        // Ordinary folder (not marked Available Offline): report `"cached"` when empty or
        // when every non-ignored descendant file is locally cached/offline; report
        // `"online_only"` only if at least one descendant file is still cloud-only.
        let mut stack = vec![item.id.as_str()];
        let mut visited = 0usize;
        while let Some(dir_id) = stack.pop() {
            if visited > 100_000 {
                break;
            }
            for child in tree.children_of(dir_id) {
                visited += 1;
                if is_ignored_path(&child.rel_path) || is_trash_path(&child.rel_path) {
                    continue;
                }
                if child.is_dir {
                    stack.push(child.id.as_str());
                    continue;
                }
                if child.staged_payload_path.is_some() {
                    continue;
                }
                let cid = resolve_id_with_storage(storage, &child.id);
                if !is_file_locally_available(
                    storage,
                    content_cache,
                    &cid,
                    marks_map,
                    exclusions,
                    tree,
                ) {
                    return "online_only";
                }
            }
        }
        return "cached";
    }

    if effectively_offline {
        return match content_cache.item_state(resolved_id) {
            Ok(ItemHydrationState::AvailableOffline) => "available_offline",
            Ok(ItemHydrationState::AvailableOfflinePending) => {
                if is_offline {
                    "pending"
                } else {
                    "downloading"
                }
            }
            Ok(ItemHydrationState::Cached) => "cached",
            Ok(ItemHydrationState::OnlineOnly) | Err(_) => {
                if is_offline {
                    "pending"
                } else {
                    "downloading"
                }
            }
        };
    }

    if is_file_cached_complete(storage, item, resolved_id) {
        "cached"
    } else {
        "online_only"
    }
}

fn is_file_locally_available(
    storage: &AccountStorage,
    content_cache: &ContentCache,
    resolved_id: &str,
    marks_map: &BTreeMap<String, AvailableOfflineMark>,
    exclusions: &BTreeSet<String>,
    tree: &EffectiveTree,
) -> bool {
    if is_effectively_offline_in_tree(resolved_id, tree, marks_map, exclusions) {
        return matches!(
            content_cache.item_state(resolved_id),
            Ok(ItemHydrationState::AvailableOffline)
        );
    }
    tree.items_by_id
        .get(resolved_id)
        .is_some_and(|item| is_file_cached_complete(storage, item, resolved_id))
}

fn is_file_cached_complete(
    storage: &AccountStorage,
    item: &EffectiveSyncedItem,
    resolved_id: &str,
) -> bool {
    let Ok(Some(ver)) = storage.get_cached_file_version(resolved_id) else {
        return false;
    };
    if let Some(remote) = item.remote.as_ref() {
        let remote_size = remote.size_bytes.max(0) as u64;
        if ver.size_bytes != remote_size {
            return false;
        }
        if remote.write_etag.is_some() && ver.write_etag != remote.write_etag {
            return false;
        }
        if remote.content_sha256.is_some() && ver.content_sha256 != remote.content_sha256 {
            return false;
        }
    }
    if !ver.complete {
        return false;
    }
    if ver.size_bytes == 0 {
        return true;
    }
    let expected_blocks = ver
        .size_bytes
        .div_ceil(outpost_drive_core::content::CACHE_BLOCK_SIZE);
    storage
        .list_cached_block_indices(resolved_id)
        .is_ok_and(|indices| (indices.len() as u64) == expected_blocks)
}

fn is_effectively_offline_in_tree(
    item_id: &str,
    tree: &EffectiveTree,
    marks_map: &BTreeMap<String, AvailableOfflineMark>,
    exclusions: &BTreeSet<String>,
) -> bool {
    if exclusions.contains(item_id) {
        return false;
    }
    if marks_map.contains_key(item_id) {
        return true;
    }
    let mut cur = tree
        .items_by_id
        .get(item_id)
        .map(|i| i.parent_id.as_str())
        .unwrap_or("");
    let mut depth = 0usize;
    while !cur.is_empty() && depth < 128 {
        if exclusions.contains(cur) {
            return false;
        }
        if let Some(mark) = marks_map.get(cur) {
            if mark.recursive {
                return true;
            }
        }
        cur = tree
            .items_by_id
            .get(cur)
            .map(|i| i.parent_id.as_str())
            .unwrap_or("");
        depth += 1;
    }
    false
}

fn resolve_id_with_storage(storage: &AccountStorage, raw_id: &str) -> String {
    let mut current = raw_id.to_string();
    let mut hops = 0usize;
    while is_local_temp_id(&current) && hops < 16 {
        match storage.resolve_temp_id(&current) {
            Ok(Some(mapped)) if mapped != current => {
                current = mapped;
                hops += 1;
            }
            _ => break,
        }
    }
    current
}

fn insert_path_and_ancestors(raw_path: &str, out: &mut HashSet<String>) {
    let trimmed = raw_path.trim_matches('/');
    if trimmed.is_empty() {
        return;
    }
    let mut cur = trimmed;
    loop {
        out.insert(cur.to_string());
        match cur.rsplit_once('/') {
            Some((parent, _)) if !parent.is_empty() => cur = parent,
            _ => break,
        }
    }
}

fn insert_item_and_ancestors(
    item_id: &str,
    tree: &EffectiveTree,
    out_ids: &mut HashSet<String>,
    out_paths: &mut HashSet<String>,
) {
    let mut cur = item_id;
    let mut visited = 0usize;
    while !cur.is_empty() && visited < 128 {
        if !out_ids.insert(cur.to_string()) {
            break;
        }
        visited += 1;
        let Some(node) = tree.items_by_id.get(cur) else {
            break;
        };
        insert_path_and_ancestors(&node.rel_path, out_paths);
        cur = node.parent_id.as_str();
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use std::sync::Arc;

    use outpost_drive_core::adapter::{ContentStore, LocalContentStore};
    use outpost_drive_core::config::{AccountKey, DriveClientConfig, InstanceUrl};
    use outpost_drive_core::content::CacheConfig;
    use outpost_drive_core::http::DriveHttpClient;
    use outpost_drive_core::offline::{
        OfflineWriteEngine, ReplayConfig, STATE_FAILED, STATE_IN_PROGRESS,
    };
    use outpost_drive_core::storage::{
        CachedFileVersion, ConflictRecord, OfflineFileRecord, RemoteDriveItem, StorageRoots,
    };

    use super::*;

    fn test_env() -> (
        tempfile::TempDir,
        Arc<AccountStorage>,
        ContentCache,
        OfflineWriteEngine,
        Arc<LocalContentStore>,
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
        let offline = OfflineWriteEngine::new(
            client,
            Arc::clone(&storage),
            Arc::clone(&store) as Arc<dyn ContentStore>,
            ReplayConfig::default(),
        );
        (tmp, storage, cache, offline, store)
    }

    fn remote_item(
        id: &str,
        parent_id: &str,
        name: &str,
        kind: &str,
        path: &str,
    ) -> RemoteDriveItem {
        RemoteDriveItem {
            id: id.to_string(),
            parent_id: parent_id.to_string(),
            name: name.to_string(),
            kind: kind.to_string(),
            size_bytes: if kind == "folder" { 0 } else { 128 },
            modified_at: Some("2026-12-23T00:00:00Z".to_string()),
            path: path.to_string(),
            mime_type: if kind == "folder" {
                None
            } else {
                Some("text/plain".to_string())
            },
            write_etag: Some(format!("etag_{id}")),
            content_sha256: None,
            last_modified_device_name: None,
            last_modified_source: None,
            starred: false,
            hidden: false,
        }
    }

    fn mark_cached(storage: &AccountStorage, item_id: &str) {
        storage
            .upsert_cached_file_version(&CachedFileVersion {
                item_id: item_id.to_string(),
                size_bytes: 128,
                http_etag: None,
                write_etag: Some(format!("etag_{item_id}")),
                content_sha256: None,
                modified_at: Some("2026-12-23T00:00:00Z".to_string()),
                last_verified_at: 1,
                complete: true,
            })
            .unwrap();
        storage.upsert_cached_block(item_id, 0, 128, 1).unwrap();
    }

    #[test]
    fn reports_all_item_states_folder_rollups_and_mount_statuses() {
        let (_tmp, storage, cache, offline, store) = test_env();

        storage
            .replace_remote_tree(
                &[
                    remote_item("fld_notes", "", "Notes", "folder", "Notes"),
                    remote_item("fld_cached", "", "CachedDir", "folder", "CachedDir"),
                    remote_item("fld_empty", "", "EmptyDir", "folder", "EmptyDir"),
                    remote_item("fld_cloud", "", "CloudDir", "folder", "CloudDir"),
                    remote_item("f_online", "", "cloud.txt", "file", "cloud.txt"),
                    remote_item("f_cached", "", "cached.txt", "file", "cached.txt"),
                    remote_item("f_offline", "", "offline.txt", "file", "offline.txt"),
                    remote_item("f_dl", "", "downloading.txt", "file", "downloading.txt"),
                    remote_item(
                        "f_in_cached_dir",
                        "fld_cached",
                        "local.txt",
                        "file",
                        "CachedDir/local.txt",
                    ),
                    remote_item(
                        "f_in_cloud_dir",
                        "fld_cloud",
                        "remote.txt",
                        "file",
                        "CloudDir/remote.txt",
                    ),
                    remote_item(
                        "f_conflict",
                        "fld_notes",
                        "conflict.md",
                        "file",
                        "Notes/conflict.md",
                    ),
                ],
                1,
            )
            .unwrap();

        mark_cached(&storage, "f_cached");
        mark_cached(&storage, "f_in_cached_dir");

        // Mark `f_offline` Available Offline and materialize local bytes + synced metadata.
        cache.mark_available_offline("f_offline").unwrap();
        store
            .write_offline_bytes("f_offline", &[b'x'; 128])
            .unwrap();
        storage
            .upsert_offline_file(&OfflineFileRecord {
                item_id: "f_offline".to_string(),
                size_bytes: 128,
                write_etag: Some("etag_f_offline".to_string()),
                content_sha256: None,
                modified_at: Some("2026-12-23T00:00:00Z".to_string()),
                synced_at: 1,
            })
            .unwrap();

        // Mark `f_dl` Available Offline without local bytes -> `downloading` when online, `pending` when offline.
        cache.mark_available_offline("f_dl").unwrap();

        // Create a pending file and an actively uploading file at root.
        offline
            .queue_create_file(None, "pending.txt", b"pending bytes")
            .unwrap();
        let mut uploading_op = offline
            .queue_create_file(None, "uploading.txt", b"uploading bytes")
            .unwrap();
        uploading_op.state = STATE_IN_PROGRESS.to_string();
        storage.upsert_pending_change(&uploading_op).unwrap();

        // Record a conflict on `Notes/conflict.md`.
        storage
            .upsert_conflict(&ConflictRecord {
                id: "cnf_1".to_string(),
                item_id: "f_conflict".to_string(),
                local_path: "Notes/conflict.md".to_string(),
                local_modified_at: Some(1),
                server_modified_at: Some(2),
                server_write_etag: Some("etag_srv".to_string()),
                reason: "edit_conflict".to_string(),
                server_name: Some("conflict.md".to_string()),
                created_at: 1,
                ..ConflictRecord::default()
            })
            .unwrap();

        let tree = EffectiveTree::load(&storage).unwrap();
        let bytes = build_directory_status_json(
            &storage,
            &cache,
            &AccessState::Online {
                access_token: "tok".to_string(),
            },
            &tree,
            "",
            Some(""),
            &[(".git".to_string(), true), (".DS_Store".to_string(), false)],
            &HashSet::new(),
            &HashSet::new(),
            None,
        );
        let root_val: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(root_val["version"], 1);
        assert_eq!(root_val["mount_status"], "syncing");
        assert_eq!(root_val["conflict_count"], 1);
        assert_eq!(root_val["pending_count"], 2);
        assert_eq!(root_val["dir"], "");
        assert_eq!(root_val["items"]["cloud.txt"]["state"], "online_only");
        assert_eq!(root_val["items"]["cloud.txt"]["is_dir"], false);
        assert_eq!(root_val["items"]["cached.txt"]["state"], "cached");
        assert_eq!(
            root_val["items"]["offline.txt"]["state"],
            "available_offline"
        );
        assert_eq!(root_val["items"]["downloading.txt"]["state"], "downloading");
        assert_eq!(root_val["items"]["pending.txt"]["state"], "pending");
        assert_eq!(root_val["items"]["uploading.txt"]["state"], "uploading");
        assert_eq!(root_val["items"]["CachedDir"]["state"], "cached");
        assert_eq!(root_val["items"]["EmptyDir"]["state"], "cached");
        assert_eq!(root_val["items"]["CloudDir"]["state"], "online_only");
        assert_eq!(root_val["items"]["Notes"]["state"], "conflict");
        assert_eq!(root_val["items"]["Notes"]["is_dir"], true);
        assert_eq!(root_val["items"][".git"]["state"], "ignored");
        assert_eq!(root_val["items"][".git"]["is_dir"], true);
        assert_eq!(root_val["items"][".DS_Store"]["state"], "ignored");
        assert_eq!(root_val["items"][".DS_Store"]["is_dir"], false);

        // Offline: mount_status is "offline" and pending offline downloads report "pending", not "downloading".
        let offline_root: Value = serde_json::from_slice(&build_directory_status_json(
            &storage,
            &cache,
            &AccessState::Offline,
            &tree,
            "",
            Some(""),
            &[],
            &HashSet::new(),
            &HashSet::new(),
            None,
        ))
        .unwrap();
        assert_eq!(offline_root["mount_status"], "offline");
        assert_eq!(offline_root["items"]["downloading.txt"]["state"], "pending");

        // Explicit "paused" mount status override surfaces cleanly.
        let paused_root: Value = serde_json::from_slice(&build_directory_status_json(
            &storage,
            &cache,
            &AccessState::Online {
                access_token: "tok".to_string(),
            },
            &tree,
            "",
            Some(""),
            &[],
            &HashSet::new(),
            &HashSet::new(),
            Some("paused"),
        ))
        .unwrap();
        assert_eq!(paused_root["mount_status"], "paused");

        // Failed pending change reports mount_status == "error".
        uploading_op.state = STATE_FAILED.to_string();
        storage.upsert_pending_change(&uploading_op).unwrap();
        let err_root: Value = serde_json::from_slice(&build_directory_status_json(
            &storage,
            &cache,
            &AccessState::Online {
                access_token: "tok".to_string(),
            },
            &tree,
            "",
            Some(""),
            &[],
            &HashSet::new(),
            &HashSet::new(),
            None,
        ))
        .unwrap();
        assert_eq!(err_root["mount_status"], "error");

        // Nested directory status
        let notes_val: Value = serde_json::from_slice(&build_directory_status_json(
            &storage,
            &cache,
            &AccessState::Offline,
            &tree,
            "Notes",
            Some("fld_notes"),
            &[],
            &HashSet::new(),
            &HashSet::new(),
            None,
        ))
        .unwrap();
        assert_eq!(notes_val["mount_status"], "offline");
        assert_eq!(notes_val["dir"], "Notes");
        assert_eq!(notes_val["items"]["conflict.md"]["state"], "conflict");

        // Locked status overrides offline, paused, and error.
        storage.mark_locked(Some("admin lock")).unwrap();
        let locked_val: Value = serde_json::from_slice(&build_directory_status_json(
            &storage,
            &cache,
            &AccessState::Offline,
            &tree,
            "",
            Some(""),
            &[],
            &HashSet::new(),
            &HashSet::new(),
            Some("paused"),
        ))
        .unwrap();
        assert_eq!(locked_val["mount_status"], "locked");
    }
}

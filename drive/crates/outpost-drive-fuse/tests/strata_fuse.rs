//! Live Linux `/dev/fuse` integration tests for Strata file-manager support (Ticket #1339):
//! - Read-only hidden virtual `.outpost-drive-status.json` in mount root and nested subdirectories
//!   (invisible in `readdir`, `0444`, `EROFS`/`EEXIST` on write/truncate/create/unlink/rename,
//!   never synced, open-handle snapshot atomicity across concurrent state changes, accurate states
//!   for `online_only`, `cached`, `available_offline`, `downloading`, `uploading`, `pending`,
//!   `conflict`, `ignored`, folder rollups, and `mount_status` including `paused` & `error`).
//! - Cold >10 MiB Strata `bwrap ... -- prlimit ... -- /app/strata --preview-helper thumbnail-*`,
//!   STL `preview-model ...:transparent:...`, and child decoders (`dcraw`/`ffmpeg` via parent PID)
//!   return `EIO` without hydrating while explicit `preview-image` / `preview-model` bypass guard.

#![cfg(target_os = "linux")]
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::os::unix::fs::{FileExt, MetadataExt};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use outpost_drive_core::adapter::{ContentStore, LocalContentStore};
use outpost_drive_core::config::{AccountKey, DriveClientConfig, InstanceUrl};
use outpost_drive_core::content::{CacheConfig, ContentCache, CACHE_BLOCK_SIZE};
use outpost_drive_core::http::{DriveHttpClient, ThumbnailFetchResponse};
use outpost_drive_core::offline::{OfflineWriteEngine, ReplayConfig, STATE_IN_PROGRESS};
use outpost_drive_core::storage::{
    AccountStorage, CachedFileVersion, ConflictRecord, OfflineFileRecord, RemoteDriveItem,
    StorageRoots,
};
use outpost_drive_fuse::{
    mount_drive, FuseFsOptions, FuseMountConfig, ManualGuardClock, OutpostFuseFs,
    ProcessCmdlineReader, SleepGuard, StaticAccessProvider, ThumbnailFetcher, ThumbnailGuardConfig,
    ThumbnailReadGuard, TrackerIgnoreVirtualEntryProvider, STATUS_METADATA_FILENAME,
};
use serde_json::Value;

type AncestorMap = HashMap<u32, (Vec<String>, Option<u32>)>;

struct DynamicProcessTreeReader {
    default_argv: Mutex<Vec<String>>,
    default_ppid: Mutex<Option<u32>>,
    ancestors: Mutex<AncestorMap>,
}

impl DynamicProcessTreeReader {
    fn new(parts: &[&str]) -> Self {
        Self {
            default_argv: Mutex::new(parts.iter().map(|s| (*s).to_string()).collect()),
            default_ppid: Mutex::new(None),
            ancestors: Mutex::new(HashMap::new()),
        }
    }

    fn set(&self, parts: &[&str]) {
        *self.default_argv.lock().unwrap() = parts.iter().map(|s| (*s).to_string()).collect();
        *self.default_ppid.lock().unwrap() = None;
    }

    fn set_with_parent(&self, child_parts: &[&str], parent_pid: u32, parent_parts: &[&str]) {
        *self.default_argv.lock().unwrap() = child_parts.iter().map(|s| (*s).to_string()).collect();
        *self.default_ppid.lock().unwrap() = Some(parent_pid);
        let mut map = self.ancestors.lock().unwrap();
        map.insert(
            parent_pid,
            (
                parent_parts.iter().map(|s| (*s).to_string()).collect(),
                None,
            ),
        );
    }
}

impl ProcessCmdlineReader for DynamicProcessTreeReader {
    fn read_cmdline(&self, pid: u32) -> Option<Vec<String>> {
        if let Some((argv, _)) = self.ancestors.lock().unwrap().get(&pid) {
            return Some(argv.clone());
        }
        Some(self.default_argv.lock().unwrap().clone())
    }

    fn read_parent_pid(&self, pid: u32) -> Option<u32> {
        if let Some((_, ppid)) = self.ancestors.lock().unwrap().get(&pid) {
            return *ppid;
        }
        *self.default_ppid.lock().unwrap()
    }
}

struct PendingThumbnailFetcher;

impl ThumbnailFetcher for PendingThumbnailFetcher {
    fn fetch_thumbnail<'a>(
        &'a self,
        _item_id: &'a str,
        _hidden: bool,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<Output = outpost_drive_core::Result<ThumbnailFetchResponse>>
                + Send
                + 'a,
        >,
    > {
        Box::pin(async {
            std::future::pending::<()>().await;
            unreachable!()
        })
    }
}

fn remote_item(
    id: &str,
    parent_id: &str,
    name: &str,
    kind: &str,
    path: &str,
    size_bytes: i64,
    mime_type: Option<&str>,
) -> RemoteDriveItem {
    RemoteDriveItem {
        id: id.to_string(),
        parent_id: parent_id.to_string(),
        name: name.to_string(),
        kind: kind.to_string(),
        size_bytes,
        modified_at: Some("2026-12-23T00:00:00Z".to_string()),
        path: path.to_string(),
        mime_type: mime_type.map(ToOwned::to_owned),
        write_etag: Some(format!("etag_{id}")),
        content_sha256: None,
        last_modified_device_name: None,
        last_modified_source: None,
        starred: false,
        hidden: false,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn live_fuse_virtual_status_file_and_strata_bwrap_prlimit_guard() {
    if !Path::new("/dev/fuse").exists() {
        eprintln!("skipping strata_fuse live test: /dev/fuse not available");
        return;
    }

    let tmp = tempfile::tempdir().unwrap();
    let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
    let key = AccountKey::new(
        InstanceUrl::parse("http://127.0.0.1:1").unwrap(),
        "usr_strata_test",
    )
    .unwrap();
    let storage = Arc::new(AccountStorage::open(&roots, &key).unwrap());
    let client = DriveHttpClient::new(DriveClientConfig::new(
        InstanceUrl::parse("http://127.0.0.1:1").unwrap(),
    ))
    .unwrap();
    let content_cache = Arc::new(
        ContentCache::new(client.clone(), Arc::clone(&storage), CacheConfig::default()).unwrap(),
    );
    let local_store = Arc::new(LocalContentStore::new(storage.paths().clone()));
    let offline_engine = Arc::new(OfflineWriteEngine::new(
        client,
        Arc::clone(&storage),
        Arc::clone(&local_store) as Arc<dyn ContentStore>,
        ReplayConfig::default(),
    ));
    let access_provider = Arc::new(StaticAccessProvider::online("tok_test"));

    let large_size: i64 = (10 * 1024 * 1024) + (512 * 1024);
    storage
        .replace_remote_tree(
            &[
                remote_item("fld_notes", "", "Notes", "folder", "Notes", 0, None),
                remote_item(
                    "fld_cached",
                    "",
                    "CachedDir",
                    "folder",
                    "CachedDir",
                    0,
                    None,
                ),
                remote_item(
                    "f_online",
                    "",
                    "cloud.txt",
                    "file",
                    "cloud.txt",
                    2048,
                    Some("text/plain"),
                ),
                remote_item(
                    "f_cached",
                    "",
                    "cached.txt",
                    "file",
                    "cached.txt",
                    64,
                    Some("text/plain"),
                ),
                remote_item(
                    "f_offline",
                    "",
                    "offline.txt",
                    "file",
                    "offline.txt",
                    64,
                    Some("text/plain"),
                ),
                remote_item(
                    "f_dl",
                    "",
                    "downloading.txt",
                    "file",
                    "downloading.txt",
                    64,
                    Some("text/plain"),
                ),
                remote_item(
                    "f_large",
                    "",
                    "huge-photo.png",
                    "file",
                    "huge-photo.png",
                    large_size,
                    Some("image/png"),
                ),
                remote_item(
                    "f_large_raw",
                    "",
                    "huge-raw.dng",
                    "file",
                    "huge-raw.dng",
                    large_size,
                    Some("image/x-adobe-dng"),
                ),
                remote_item(
                    "f_large_stl",
                    "",
                    "huge-mesh.stl",
                    "file",
                    "huge-mesh.stl",
                    large_size,
                    Some("model/stl"),
                ),
                remote_item(
                    "f_in_cached_dir",
                    "fld_cached",
                    "done.txt",
                    "file",
                    "CachedDir/done.txt",
                    64,
                    Some("text/plain"),
                ),
                remote_item(
                    "f_nested_conflict",
                    "fld_notes",
                    "draft.md",
                    "file",
                    "Notes/draft.md",
                    128,
                    Some("text/markdown"),
                ),
                remote_item(
                    "f_nested_online",
                    "fld_notes",
                    "ref.pdf",
                    "file",
                    "Notes/ref.pdf",
                    4096,
                    Some("application/pdf"),
                ),
            ],
            1,
        )
        .unwrap();

    for id in ["f_cached", "f_in_cached_dir"] {
        storage
            .upsert_cached_file_version(&CachedFileVersion {
                item_id: id.to_string(),
                size_bytes: 64,
                http_etag: None,
                write_etag: Some(format!("etag_{id}")),
                content_sha256: None,
                modified_at: Some("2026-12-23T00:00:00Z".to_string()),
                last_verified_at: 1,
                complete: true,
            })
            .unwrap();
        storage.upsert_cached_block(id, 0, 64, 1).unwrap();
    }

    // Seed `offline.txt` as Available Offline with materialized bytes.
    content_cache.mark_available_offline("f_offline").unwrap();
    local_store
        .write_offline_bytes("f_offline", &[b'O'; 64])
        .unwrap();
    storage
        .upsert_offline_file(&OfflineFileRecord {
            item_id: "f_offline".to_string(),
            size_bytes: 64,
            write_etag: Some("etag_f_offline".to_string()),
            content_sha256: None,
            modified_at: Some("2026-12-23T00:00:00Z".to_string()),
            synced_at: 1,
        })
        .unwrap();

    // Seed `downloading.txt` as Available Offline pending download.
    content_cache.mark_available_offline("f_dl").unwrap();

    // Seed `Notes/draft.md` with an unresolved conflict.
    storage
        .upsert_conflict(&ConflictRecord {
            id: "cnf_draft".to_string(),
            item_id: "f_nested_conflict".to_string(),
            local_path: "Notes/draft.md".to_string(),
            local_modified_at: Some(1),
            server_modified_at: Some(2),
            server_write_etag: Some("etag_server".to_string()),
            reason: "edit_conflict".to_string(),
            server_name: Some("draft.md".to_string()),
            created_at: 1,
            ..ConflictRecord::default()
        })
        .unwrap();

    // Seed a queued pending file and an actively uploading file at mount root.
    offline_engine
        .queue_create_file(None, "pending.md", b"local pending edit")
        .unwrap();
    let mut uploading_op = offline_engine
        .queue_create_file(None, "uploading.md", b"uploading now")
        .unwrap();
    uploading_op.state = STATE_IN_PROGRESS.to_string();
    storage.upsert_pending_change(&uploading_op).unwrap();

    let mountpoint = tmp.path().join("Outpost Drive");
    let xdg_thumbs = tmp.path().join("xdg-thumbs");
    let cmdline_reader = Arc::new(DynamicProcessTreeReader::new(&[
        "/usr/bin/bwrap",
        "--unshare-all",
        "--die-with-parent",
        "--",
        "/usr/bin/prlimit",
        "--as=2147483648",
        "--cpu=10",
        "--fsize=67108864",
        "--",
        "/app/strata",
        "--preview-helper",
        "thumbnail-image",
        "/input.png",
        "/output/result.png",
        "256",
        "automatic",
    ]));
    let guard_clock = Arc::new(ManualGuardClock::new());
    let thumb_guard = Arc::new(ThumbnailReadGuard::new(
        ThumbnailGuardConfig::new(&mountpoint, &xdg_thumbs),
        Arc::clone(&content_cache),
        Arc::new(PendingThumbnailFetcher),
        cmdline_reader.clone(),
        guard_clock.clone(),
        tokio::runtime::Handle::current(),
    ));

    let fuse_fs = OutpostFuseFs::with_hooks(
        Arc::clone(&storage),
        Arc::clone(&content_cache),
        Arc::clone(&offline_engine),
        access_provider.clone(),
        Arc::new(SleepGuard::new()),
        thumb_guard,
        Arc::new(TrackerIgnoreVirtualEntryProvider),
        FuseFsOptions::default(),
    )
    .unwrap();

    let mut cfg = FuseMountConfig::new(&mountpoint);
    cfg.listen_prepare_for_sleep = false;
    let handle = mount_drive(fuse_fs.clone(), &cfg, tokio::runtime::Handle::current()).unwrap();

    // Create a local-ignored `.DS_Store` at mount root so we verify `"ignored"` state too.
    fs::write(mountpoint.join(".DS_Store"), b"junk").unwrap();

    // 1. Verify `.outpost-drive-status.json` is INVISIBLE in readdir (root & subfolder).
    let root_entries: Vec<String> = fs::read_dir(&mountpoint)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert!(!root_entries.contains(&STATUS_METADATA_FILENAME.to_string()));
    assert!(root_entries.contains(&"Notes".to_string()));

    let notes_entries: Vec<String> = fs::read_dir(mountpoint.join("Notes"))
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert!(!notes_entries.contains(&STATUS_METADATA_FILENAME.to_string()));
    assert!(notes_entries.contains(&"draft.md".to_string()));

    // 2. Verify direct lookup/stat/open/read in root AND nested subfolder with distinct inodes.
    let root_status_path = mountpoint.join(STATUS_METADATA_FILENAME);
    let notes_status_path = mountpoint.join("Notes").join(STATUS_METADATA_FILENAME);

    let root_meta = fs::metadata(&root_status_path).unwrap();
    let notes_meta = fs::metadata(&notes_status_path).unwrap();
    assert_eq!(root_meta.mode() & 0o777, 0o444);
    assert_eq!(notes_meta.mode() & 0o777, 0o444);
    assert_ne!(
        root_meta.ino(),
        notes_meta.ino(),
        "root and subfolder virtual status files must have distinct inodes"
    );

    let root_raw = fs::read(&root_status_path).unwrap();
    assert_eq!(root_raw.len() as u64, root_meta.len());
    let root_json: Value = serde_json::from_slice(&root_raw).unwrap();
    assert_eq!(root_json["version"], 1);
    assert_eq!(root_json["mount_status"], "syncing");
    assert_eq!(root_json["conflict_count"], 1);
    assert_eq!(root_json["pending_count"], 2);
    assert_eq!(root_json["dir"], "");
    assert_eq!(root_json["items"]["cloud.txt"]["state"], "online_only");
    assert_eq!(root_json["items"]["cached.txt"]["state"], "cached");
    assert_eq!(
        root_json["items"]["offline.txt"]["state"],
        "available_offline"
    );
    assert_eq!(
        root_json["items"]["downloading.txt"]["state"],
        "downloading"
    );
    assert_eq!(root_json["items"]["pending.md"]["state"], "pending");
    assert_eq!(root_json["items"]["uploading.md"]["state"], "uploading");
    assert_eq!(root_json["items"]["CachedDir"]["state"], "cached");
    assert_eq!(root_json["items"]["Notes"]["state"], "conflict");
    assert_eq!(root_json["items"]["Notes"]["is_dir"], true);
    assert_eq!(root_json["items"][".DS_Store"]["state"], "ignored");

    let notes_raw = fs::read(&notes_status_path).unwrap();
    assert_eq!(notes_raw.len() as u64, notes_meta.len());
    let notes_json: Value = serde_json::from_slice(&notes_raw).unwrap();
    assert_eq!(notes_json["dir"], "Notes");
    assert_eq!(notes_json["items"]["draft.md"]["state"], "conflict");
    assert_eq!(notes_json["items"]["ref.pdf"]["state"], "online_only");

    // 3. Verify strictly read-only: write, truncate, create (O_CREAT|O_EXCL and O_CREAT|O_WRONLY),
    //    unlink, rename from, and rename onto `.outpost-drive-status.json` all fail cleanly
    //    without staging any pending change.
    let pending_before = storage.list_pending_changes().unwrap().len();
    for target in [&root_status_path, &notes_status_path] {
        assert!(matches!(
            fs::OpenOptions::new()
                .write(true)
                .open(target)
                .unwrap_err()
                .raw_os_error(),
            Some(libc::EROFS | libc::EACCES)
        ));
        assert!(matches!(
            fs::OpenOptions::new()
                .write(true)
                .truncate(true)
                .open(target)
                .unwrap_err()
                .raw_os_error(),
            Some(libc::EROFS | libc::EACCES)
        ));
        assert_eq!(
            fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(target)
                .unwrap_err()
                .raw_os_error(),
            Some(libc::EEXIST)
        );
        assert!(matches!(
            fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(false)
                .open(target)
                .unwrap_err()
                .raw_os_error(),
            Some(libc::EROFS | libc::EACCES)
        ));
        assert!(matches!(
            fs::remove_file(target).unwrap_err().raw_os_error(),
            Some(libc::EROFS | libc::EACCES)
        ));
        assert!(matches!(
            fs::rename(target, mountpoint.join("stolen-status.json"))
                .unwrap_err()
                .raw_os_error(),
            Some(libc::EROFS | libc::EACCES)
        ));
        assert!(matches!(
            fs::rename(mountpoint.join(".DS_Store"), target)
                .unwrap_err()
                .raw_os_error(),
            Some(libc::EROFS | libc::EACCES)
        ));
    }
    assert_eq!(
        storage.list_pending_changes().unwrap().len(),
        pending_before,
        "mutation attempts on .outpost-drive-status.json must NEVER stage pending changes"
    );

    // 4. Verify live mount_status transitions (`paused`, `offline`, `error`) AND open-handle
    //    snapshot atomicity (mutating status while a handle is open never tears the open read).
    fuse_fs.set_mount_status_override(Some("paused"));
    {
        let mut snap_handle = fs::File::open(&root_status_path).unwrap();
        // Flip status to offline & add a new ignored file AFTER opening `snap_handle`.
        fuse_fs.set_mount_status_override(None);
        access_provider.set_offline();
        fs::write(mountpoint.join("Thumbs.db"), b"extra").unwrap();

        let mut snap_bytes = Vec::new();
        snap_handle.read_to_end(&mut snap_bytes).unwrap();
        let snap_json: Value = serde_json::from_slice(&snap_bytes).unwrap();
        assert_eq!(
            snap_json["mount_status"], "paused",
            "open handle must read its exact pre-mutation snapshot without tearing"
        );
        assert!(snap_json["items"].get("Thumbs.db").is_none());
    }
    let offline_json: Value =
        serde_json::from_slice(&fs::read(&root_status_path).unwrap()).unwrap();
    assert_eq!(offline_json["mount_status"], "offline");
    assert_eq!(offline_json["items"]["downloading.txt"]["state"], "pending");
    assert_eq!(offline_json["items"]["Thumbs.db"]["state"], "ignored");

    access_provider.set_online("tok_test");
    fuse_fs.set_mount_status_override(Some("error"));
    let err_json: Value = serde_json::from_slice(&fs::read(&root_status_path).unwrap()).unwrap();
    assert_eq!(err_json["mount_status"], "error");
    fuse_fs.set_mount_status_override(None);

    // 5. Verify Strata `bwrap ... -- prlimit ... -- /app/strata --preview-helper thumbnail-image`,
    //    child decoder (`dcraw` under parent `thumbnail-raw`), and STL `preview-model ...:transparent:...`
    //    are all guarded on >10 MiB `online_only` files past block 0 -> return EIO and NEVER hydrate!
    let large_path = mountpoint.join("huge-photo.png");
    assert_eq!(fs::metadata(&large_path).unwrap().blocks(), 0);
    {
        let large_for_thread = large_path.clone();
        let strata_thumb_thread = std::thread::spawn(move || {
            let f = fs::File::open(&large_for_thread).unwrap();
            let mut buf = [0u8; 64];
            f.read_at(&mut buf, CACHE_BLOCK_SIZE)
        });
        tokio::time::timeout(Duration::from_secs(5), guard_clock.wait_until_waiters(1))
            .await
            .expect("Strata thumbnail-image past block 0 must trigger guard wait");
        guard_clock.advance(Duration::from_secs(2));
        let thumb_res = tokio::task::spawn_blocking(move || strata_thumb_thread.join().unwrap())
            .await
            .unwrap();
        assert_eq!(
            thumb_res
                .expect_err("Strata thumbnail-image past block 0 must return EIO")
                .raw_os_error(),
            Some(libc::EIO)
        );
        assert_eq!(fs::metadata(&large_path).unwrap().blocks(), 0);
    }

    // 5B. Child decoder (`dcraw`) whose parent PID is `/app/strata --preview-helper thumbnail-raw`.
    cmdline_reader.set_with_parent(
        &["dcraw", "-c", "/input.dng"],
        9001,
        &[
            "/app/strata",
            "--preview-helper",
            "thumbnail-raw",
            "/input.dng",
            "/output/result.png",
            "256",
            "automatic",
        ],
    );
    let large_raw_path = mountpoint.join("huge-raw.dng");
    {
        let p = large_raw_path.clone();
        let t = std::thread::spawn(move || {
            let f = fs::File::open(&p).unwrap();
            let mut buf = [0u8; 64];
            f.read_at(&mut buf, CACHE_BLOCK_SIZE)
        });
        tokio::time::timeout(Duration::from_secs(5), guard_clock.wait_until_waiters(1))
            .await
            .expect("child dcraw under thumbnail-raw must trigger guard wait");
        guard_clock.advance(Duration::from_secs(2));
        let res = tokio::task::spawn_blocking(move || t.join().unwrap())
            .await
            .unwrap();
        assert_eq!(res.unwrap_err().raw_os_error(), Some(libc::EIO));
        assert_eq!(fs::metadata(&large_raw_path).unwrap().blocks(), 0);
    }

    // 5C. Strata STL thumbnail (`preview-model` with `:transparent:` surface).
    cmdline_reader.set(&[
        "/usr/bin/bwrap",
        "--unshare-all",
        "--",
        "/usr/bin/prlimit",
        "--as=2147483648",
        "--cpu=10",
        "--fsize=67108864",
        "--",
        "/app/strata",
        "--preview-helper",
        "preview-model",
        "/input.stl",
        "/output/result.png",
        "stl:256x256:cccccc:transparent:isometric",
        "software",
    ]);
    let large_stl_path = mountpoint.join("huge-mesh.stl");
    {
        let p = large_stl_path.clone();
        let t = std::thread::spawn(move || {
            let f = fs::File::open(&p).unwrap();
            let mut buf = [0u8; 64];
            f.read_at(&mut buf, CACHE_BLOCK_SIZE)
        });
        tokio::time::timeout(Duration::from_secs(5), guard_clock.wait_until_waiters(1))
            .await
            .expect("Strata STL preview-model transparent thumbnail must trigger guard wait");
        guard_clock.advance(Duration::from_secs(2));
        let res = tokio::task::spawn_blocking(move || t.join().unwrap())
            .await
            .unwrap();
        assert_eq!(res.unwrap_err().raw_os_error(), Some(libc::EIO));
        assert_eq!(fs::metadata(&large_stl_path).unwrap().blocks(), 0);
    }

    // 6. Verify explicit Strata `preview-image` and `preview-model` (with hex surface color)
    //    bypass the thumbnailer guard without registering any GuardClock wait.
    access_provider.set_offline();
    for explicit_cmd in [
        &[
            "/usr/bin/bwrap",
            "--unshare-all",
            "--",
            "/usr/bin/prlimit",
            "--as=2147483648",
            "--",
            "/app/strata",
            "--preview-helper",
            "preview-image",
            "/input.png",
            "/output/result.png",
            "800",
            "automatic",
        ][..],
        &[
            "/usr/bin/bwrap",
            "--unshare-all",
            "--",
            "/usr/bin/prlimit",
            "--as=2147483648",
            "--",
            "/app/strata",
            "--preview-helper",
            "preview-model",
            "/input.stl",
            "/output/result.png",
            "stl:800x600:cccccc:1e1e2e:isometric",
            "software",
        ][..],
    ] {
        cmdline_reader.set(explicit_cmd);
        let waiters_before = guard_clock.pending_waiters();
        {
            let preview_file = fs::File::open(&large_path).unwrap();
            let mut preview_buf = [0u8; 64];
            let err = preview_file
                .read_at(&mut preview_buf, CACHE_BLOCK_SIZE)
                .expect_err("offline uncached file fails at cache layer after bypassing guard");
            assert_eq!(err.raw_os_error(), Some(libc::EIO));
        }
        assert_eq!(
            guard_clock.pending_waiters(),
            waiters_before,
            "explicit Strata preview command must NOT enter the thumbnailer guard wait"
        );
    }

    handle.unmount().unwrap();
}

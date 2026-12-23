//! Linux `ContentStore` byte-cache backend: 256 KiB HTTP `Range` block caching,
//! dynamic 20%-of-disk cap with 1 GiB free-disk safety floor and LRU eviction,
//! online freshness verification vs. offline serving, durable `Available Offline`
//! recursive sync + prioritized `sync now [path]`, and unified `Free Up Space`
//! semantics (Ticket #1288 / ADR-0039).

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::adapter::{ContentStore, LocalContentStore, TreeChangeBatch};
use crate::error::{DriveError, Result};
use crate::http::{DriveHttpClient, RangeDownloadResponse};
use crate::ignore::is_ignored_path;
use crate::storage::{
    AccountStorage, AvailableOfflineMark, CachedFileVersion, OfflineFileRecord, RemoteDriveItem,
};

/// Fixed auto-cache block size on Linux (256 KiB, ADR-0039).
pub const CACHE_BLOCK_SIZE: u64 = 256 * 1024;

/// Default dynamic auto-cache cap percentage of `(filesystem_free + current_auto_cache)`.
pub const DEFAULT_AUTO_CACHE_CAP_PERCENT: u8 = 20;

/// Host filesystem free-space safety floor (1 GiB): auto-caching pauses below this threshold.
pub const FREE_DISK_FLOOR_BYTES: u64 = 1024 * 1024 * 1024;

/// Periodic interval for recalculating the dynamic auto-cache cap (15 minutes).
pub const DEFAULT_CAP_RECALC_INTERVAL: Duration = Duration::from_secs(15 * 60);

const MAX_VERSION_CHANGE_RETRIES: usize = 3;
const EVICTION_BATCH_SIZE: usize = 64;

/// Injectable filesystem free-space probe so disk-pressure and eviction math can be
/// verified deterministically in unit tests without depending on host disk state.
pub trait FilesystemStats: Send + Sync {
    /// Returns bytes available to unprivileged users on the filesystem containing `path`.
    fn available_bytes(&self, path: &Path) -> Result<u64>;
}

/// Real OS filesystem statistics implementation using safe `statvfs` (`rustix::fs::statvfs`,
/// zero `unsafe_code`).
#[derive(Debug, Default, Clone, Copy)]
pub struct OsFilesystemStats;

impl FilesystemStats for OsFilesystemStats {
    #[cfg(unix)]
    fn available_bytes(&self, path: &Path) -> Result<u64> {
        let probe = existing_probe_path(path);
        let stat = rustix::fs::statvfs(probe).map_err(|err| DriveError::Io {
            path: probe.to_path_buf(),
            source: std::io::Error::from_raw_os_error(err.raw_os_error()),
        })?;
        let unit = if stat.f_frsize > 0 {
            stat.f_frsize as u128
        } else {
            stat.f_bsize as u128
        };
        let avail = (stat.f_bavail as u128).saturating_mul(unit);
        Ok(avail.min(u64::MAX as u128) as u64)
    }

    #[cfg(not(unix))]
    fn available_bytes(&self, path: &Path) -> Result<u64> {
        let _ = path;
        Err(DriveError::InvalidConfig(
            "OsFilesystemStats is only implemented on Unix platforms".to_string(),
        ))
    }
}

#[cfg(unix)]
fn existing_probe_path(path: &Path) -> &Path {
    let mut cur = path;
    while !cur.exists() {
        match cur.parent() {
            Some(parent) if !parent.as_os_str().is_empty() => cur = parent,
            _ => break,
        }
    }
    cur
}

/// Injectable monotonic/wall clock seam so 15-minute cap recalculations and LRU
/// timestamps are tested deterministically with zero `sleep`.
pub trait Clock: Send + Sync {
    fn now_unix_secs(&self) -> i64;
}

/// Default wall-clock implementation backed by [`SystemTime::now`].
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now_unix_secs(&self) -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0)
    }
}

/// User-configurable auto-cache capacity mode (ADR-0039).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AutoCacheCap {
    /// Dynamic percentage (`0..=100`, default `20`) of
    /// `(filesystem_free_bytes + current_auto_cache_bytes)`.
    Percent(u8),
    /// Explicit maximum byte budget for auto-cache blocks (still bounded by the
    /// 1 GiB free-disk safety floor).
    FixedBytes(u64),
}

impl Default for AutoCacheCap {
    fn default() -> Self {
        Self::Percent(DEFAULT_AUTO_CACHE_CAP_PERCENT)
    }
}

/// Configuration for [`ContentCache`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CacheConfig {
    pub cap: AutoCacheCap,
    pub free_disk_floor_bytes: u64,
    pub cap_recalc_interval: Duration,
    pub show_hidden: bool,
}

impl Default for CacheConfig {
    fn default() -> Self {
        Self {
            cap: AutoCacheCap::default(),
            free_disk_floor_bytes: FREE_DISK_FLOOR_BYTES,
            cap_recalc_interval: DEFAULT_CAP_RECALC_INTERVAL,
            show_hidden: true,
        }
    }
}

impl CacheConfig {
    /// Validates configuration invariants (e.g., percentage must be `0..=100`).
    pub fn validate(&self) -> Result<()> {
        if let AutoCacheCap::Percent(pct) = self.cap {
            if pct > 100 {
                return Err(DriveError::InvalidConfig(format!(
                    "auto-cache percentage must be in 0..=100, got {pct}"
                )));
            }
        }
        Ok(())
    }
}

/// Computed auto-cache capacity snapshot at a point in time.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CacheCapSnapshot {
    pub computed_at: i64,
    pub filesystem_free_bytes: u64,
    pub current_auto_cache_bytes: u64,
    /// Unclamped cap before applying the 1 GiB host free-disk safety floor.
    pub raw_cap_bytes: u64,
    /// Effective auto-cache cap after applying the 1 GiB host free-disk safety floor.
    pub effective_cap_bytes: u64,
    /// `true` when host free space is at or below the safety floor and auto-caching is paused.
    pub auto_cache_paused: bool,
}

/// Pure cap and disk-floor calculation (overflow- and underflow-safe via `u128`).
pub fn compute_cache_cap(
    filesystem_free_bytes: u64,
    current_auto_cache_bytes: u64,
    cap: AutoCacheCap,
    free_disk_floor_bytes: u64,
    computed_at: i64,
) -> CacheCapSnapshot {
    let pool = (filesystem_free_bytes as u128).saturating_add(current_auto_cache_bytes as u128);
    let raw_cap_bytes = match cap {
        AutoCacheCap::Percent(pct) => {
            let clamped = u128::from(pct.min(100));
            ((pool.saturating_mul(clamped)) / 100).min(u128::from(u64::MAX)) as u64
        }
        AutoCacheCap::FixedBytes(bytes) => bytes,
    };
    let floor_limit_bytes = pool
        .saturating_sub(u128::from(free_disk_floor_bytes))
        .min(u128::from(u64::MAX)) as u64;
    let effective_cap_bytes = raw_cap_bytes.min(floor_limit_bytes);
    let auto_cache_paused = effective_cap_bytes == 0;

    CacheCapSnapshot {
        computed_at,
        filesystem_free_bytes,
        current_auto_cache_bytes,
        raw_cap_bytes,
        effective_cap_bytes,
        auto_cache_paused,
    }
}

/// Observable hydration state for a Drive item.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ItemHydrationState {
    /// Cloud-only (including files with only partial/header blocks in auto-cache).
    OnlineOnly,
    /// Every block of the file is currently present in the disposable auto-cache.
    Cached,
    /// Marked `Available Offline` (directly or via an ancestor folder) and durable
    /// bytes are synced and up to date in `$XDG_DATA_HOME/outpost-drive/<dir_key>/offline/`.
    AvailableOffline,
    /// Marked `Available Offline`, awaiting download or refresh of durable bytes.
    AvailableOfflinePending,
}

/// Network availability mode passed when opening or reading a file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReadMode<'a> {
    /// Online: verifies file metadata against the server on open and downloads
    /// missing or invalidated 256 KiB ranges transparently.
    Online { access_token: &'a str },
    /// Offline: performs zero network I/O and serves from durable `offline/` or
    /// previously cached auto-cache blocks.
    Offline,
}

/// Backing tier resolved when opening a file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenedFileSource {
    DurableOffline,
    AutoCache,
}

/// Verified open file handle (mirrors FUSE3 `open` -> `read` lifecycle).
///
/// For `DurableOffline` files, pins an open OS file descriptor so background
/// refreshes (atomic rename) or `Free Up Space` (unlink) never mix versions or
/// break in-flight reads on an already-open handle.
#[derive(Debug, Clone)]
pub struct OpenedFile {
    pub item_id: String,
    pub size_bytes: u64,
    pub write_etag: Option<String>,
    pub content_sha256: Option<String>,
    pub modified_at: Option<String>,
    pub http_etag: Option<String>,
    pub source: OpenedFileSource,
    offline_fd: Option<Arc<File>>,
}

/// Summary of an LRU eviction sweep.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EvictionReport {
    pub cap_snapshot: CacheCapSnapshot,
    pub evicted_blocks: usize,
    pub evicted_bytes: u64,
    pub remaining_auto_cache_bytes: u64,
}

/// Per-item failure recorded during an `Available Offline` sync without aborting
/// subsequent items.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OfflineSyncFailure {
    pub item_id: String,
    pub path: String,
    pub error: String,
}

/// Summary of an `Available Offline` reconciliation or `sync now [path]` run.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct OfflineSyncReport {
    /// Item IDs downloaded or refreshed, in exact execution order (priority items first).
    pub downloaded_ids: Vec<String>,
    /// Item IDs that were already present and up to date in `offline/`.
    pub already_fresh_ids: Vec<String>,
    /// Stale or deleted item IDs removed from `offline/`.
    pub pruned_ids: Vec<String>,
    /// Per-item failures that did not abort syncing of other items.
    pub failed_items: Vec<OfflineSyncFailure>,
    /// Total bytes downloaded into durable `offline/`.
    pub bytes_downloaded: u64,
}

/// Summary of a per-item, per-folder, or global `Free Up Space` operation.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct FreeUpSpaceReport {
    pub unmarked_items: usize,
    pub freed_auto_cache_bytes: u64,
    pub freed_offline_bytes: u64,
}

enum OfflineDownloadOutcome {
    Synced(OfflineFileRecord),
    CancelledByRemoval,
}

/// Linux `ContentStore` byte-cache backend owning 256 KiB Range auto-cache blocks,
/// dynamic 20% cap + 1 GiB disk-floor LRU eviction, online freshness verification,
/// durable `Available Offline` downloads, and unified `Free Up Space` semantics.
pub struct ContentCache {
    client: DriveHttpClient,
    storage: Arc<AccountStorage>,
    local_store: LocalContentStore,
    config: CacheConfig,
    fs_stats: Arc<dyn FilesystemStats>,
    clock: Arc<dyn Clock>,
    cap_state: Mutex<CacheCapSnapshot>,
    eviction_lock: Mutex<()>,
    offline_commit_lock: Mutex<()>,
    invalidation_seq: AtomicU64,
}

impl ContentCache {
    /// Creates a `ContentCache` using real OS filesystem stats (`statvfs`) and system clock,
    /// cleaning stale `.tmp` staging files and computing the initial dynamic cap on startup.
    pub fn new(
        client: DriveHttpClient,
        storage: Arc<AccountStorage>,
        config: CacheConfig,
    ) -> Result<Self> {
        Self::with_providers(
            client,
            storage,
            config,
            Arc::new(OsFilesystemStats),
            Arc::new(SystemClock),
        )
    }

    /// Creates a `ContentCache` with injected [`FilesystemStats`] and [`Clock`] providers
    /// for deterministic disk-pressure, cap-recalculation, and LRU testing.
    pub fn with_providers(
        client: DriveHttpClient,
        storage: Arc<AccountStorage>,
        config: CacheConfig,
        fs_stats: Arc<dyn FilesystemStats>,
        clock: Arc<dyn Clock>,
    ) -> Result<Self> {
        config.validate()?;
        let local_store = LocalContentStore::new(storage.paths().clone());
        local_store.clean_stale_temp_files()?;

        let initial_cap = Self::compute_cap_now(&storage, &config, &*fs_stats, &*clock)?;
        let cache = Self {
            client,
            storage,
            local_store,
            config,
            fs_stats,
            clock,
            cap_state: Mutex::new(initial_cap),
            eviction_lock: Mutex::new(()),
            offline_commit_lock: Mutex::new(()),
            invalidation_seq: AtomicU64::new(0),
        };
        // Enforce the startup cap immediately if existing auto-cache exceeds it.
        if initial_cap.current_auto_cache_bytes > initial_cap.effective_cap_bytes {
            let _ = cache.evict_auto_cache()?;
        }
        Ok(cache)
    }

    /// Re-enables writes after a locked account re-authenticates.
    pub fn clear_revoked_gate(&self) {
        self.local_store.clear_revoked_gate();
    }

    /// Returns a reference to the underlying two-tier storage.
    pub fn storage(&self) -> &Arc<AccountStorage> {
        &self.storage
    }

    /// Returns the active [`CacheConfig`].
    pub fn config(&self) -> CacheConfig {
        self.config
    }

    /// Returns the total bytes currently stored in auto-cache blocks ONLY
    /// (never counting `Available Offline` files or staged `Pending Changes`).
    pub fn auto_cache_bytes(&self) -> Result<u64> {
        self.storage.total_cached_block_bytes()
    }

    /// Returns all currently cached 256 KiB block indices for `item_id`.
    pub fn cached_block_indices(&self, item_id: &str) -> Result<Vec<u64>> {
        self.storage.list_cached_block_indices(item_id)
    }

    /// Returns the current auto-cache cap snapshot, recalculating automatically if
    /// `cap_recalc_interval` (default 15 minutes) has elapsed or the clock jumped backward.
    pub fn cap_snapshot(&self) -> Result<CacheCapSnapshot> {
        let now = self.clock.now_unix_secs();
        let interval = self.config.cap_recalc_interval.as_secs() as i64;
        let stale = {
            let guard = lock_mutex(&self.cap_state, "cap_state")?;
            now < guard.computed_at || now.saturating_sub(guard.computed_at) >= interval
        };
        if stale {
            self.recalculate_cap()
        } else {
            let guard = lock_mutex(&self.cap_state, "cap_state")?;
            Ok(*guard)
        }
    }

    /// Unconditionally recalculates the dynamic auto-cache cap from current
    /// `(filesystem_free_bytes + current_auto_cache_bytes)` and the 1 GiB free-disk floor.
    pub fn recalculate_cap(&self) -> Result<CacheCapSnapshot> {
        let snap =
            Self::compute_cap_now(&self.storage, &self.config, &*self.fs_stats, &*self.clock)?;
        let mut guard = lock_mutex(&self.cap_state, "cap_state")?;
        *guard = snap;
        Ok(snap)
    }

    fn compute_cap_now(
        storage: &AccountStorage,
        config: &CacheConfig,
        fs_stats: &dyn FilesystemStats,
        clock: &dyn Clock,
    ) -> Result<CacheCapSnapshot> {
        let fs_free = fs_stats.available_bytes(&storage.paths().blocks_dir)?;
        let current_auto_cache = storage.total_cached_block_bytes()?;
        let now = clock.now_unix_secs();
        Ok(compute_cache_cap(
            fs_free,
            current_auto_cache,
            config.cap,
            config.free_disk_floor_bytes,
            now,
        ))
    }

    /// Recalculates the dynamic cap and evicts least-recently-used blocks strictly
    /// from auto-cache until `auto_cache_bytes <= effective_cap_bytes`.
    /// Never counts or evicts `Available Offline` files or staged `Pending Changes`.
    pub fn evict_auto_cache(&self) -> Result<EvictionReport> {
        let _guard = lock_mutex(&self.eviction_lock, "eviction_lock")?;
        let snap = self.recalculate_cap()?;
        let (evicted_blocks, evicted_bytes, remaining) =
            self.evict_down_to_locked(snap.effective_cap_bytes)?;
        Ok(EvictionReport {
            cap_snapshot: snap,
            evicted_blocks,
            evicted_bytes,
            remaining_auto_cache_bytes: remaining,
        })
    }

    fn evict_down_to_locked(&self, target_bytes: u64) -> Result<(usize, u64, u64)> {
        let mut current = self.storage.total_cached_block_bytes()?;
        let mut evicted_blocks = 0usize;
        let mut evicted_bytes = 0u64;

        while current > target_bytes {
            let candidates = self.storage.list_lru_cached_blocks(EVICTION_BATCH_SIZE)?;
            if candidates.is_empty() {
                break;
            }
            for blk in candidates {
                if current <= target_bytes {
                    break;
                }
                self.local_store
                    .remove_block_file(&blk.item_id, blk.block_index)?;
                let removed = self
                    .storage
                    .delete_cached_block(&blk.item_id, blk.block_index)?
                    .unwrap_or(blk.size_bytes);
                current = current.saturating_sub(removed);
                evicted_blocks += 1;
                evicted_bytes = evicted_bytes.saturating_add(removed);
            }
        }

        Ok((evicted_blocks, evicted_bytes, current))
    }

    /// Reports the observable local hydration state of `item_id`.
    ///
    /// - A file with only header/partial blocks cached stays [`ItemHydrationState::OnlineOnly`].
    /// - A folder marked `Available Offline` derives its state from its non-ignored,
    ///   effectively-offline descendant files (`AvailableOffline` when all are synced and
    ///   up to date, `AvailableOfflinePending` if any is missing or stale).
    /// - Works for `Available Offline` files even after `$XDG_CACHE_HOME` has been wiped.
    pub fn item_state(&self, item_id: &str) -> Result<ItemHydrationState> {
        let remote = self.storage.get_remote_item(item_id)?;
        let marks = self.storage.list_available_offline_marks()?;
        let exclusions: BTreeSet<String> = self
            .storage
            .list_available_offline_exclusions()?
            .into_iter()
            .collect();
        let marks_map: BTreeMap<String, AvailableOfflineMark> =
            marks.into_iter().map(|m| (m.item_id.clone(), m)).collect();

        if let Some(remote_item) = &remote {
            if remote_item.kind == "folder" {
                let effectively_offline =
                    self.is_item_effectively_offline_fast(remote_item, &marks_map, &exclusions)?;
                if !effectively_offline {
                    return Ok(ItemHydrationState::OnlineOnly);
                }
                let all_items = self.storage.list_remote_items()?;
                let by_id: BTreeMap<String, RemoteDriveItem> = all_items
                    .iter()
                    .map(|i| (i.id.clone(), i.clone()))
                    .collect();
                let subtree_ids = collect_subtree_ids(&remote_item.id, &all_items);
                for desc_id in subtree_ids {
                    if desc_id == remote_item.id {
                        continue;
                    }
                    let Some(desc) = by_id.get(&desc_id) else {
                        continue;
                    };
                    if desc.kind != "file" {
                        continue;
                    }
                    if !is_item_effectively_offline(desc, &by_id, &marks_map, &exclusions) {
                        continue;
                    }
                    if !self.is_offline_copy_fresh(desc, marks_map.get(&desc.id))? {
                        return Ok(ItemHydrationState::AvailableOfflinePending);
                    }
                }
                return Ok(ItemHydrationState::AvailableOffline);
            }
        }

        let effectively_offline = match &remote {
            Some(item) => self.is_item_effectively_offline_fast(item, &marks_map, &exclusions)?,
            None => {
                // Even if cache.sqlite was wiped, durable marks or offline_files identify
                // materialized Available Offline files.
                marks_map.contains_key(item_id) || self.storage.get_offline_file(item_id)?.is_some()
            }
        };

        if effectively_offline {
            if self.local_store.has_offline_bytes(item_id)? {
                if let Some(remote_item) = &remote {
                    if remote_item.kind == "file" {
                        if let Some(off_rec) = self.storage.get_offline_file(item_id)? {
                            if offline_record_matches_remote(&off_rec, remote_item) {
                                return Ok(ItemHydrationState::AvailableOffline);
                            }
                            return Ok(ItemHydrationState::AvailableOfflinePending);
                        }
                        if let Some(mark) = marks_map.get(item_id) {
                            if mark_synced_matches_remote(mark, remote_item) {
                                return Ok(ItemHydrationState::AvailableOffline);
                            }
                        }
                        return Ok(ItemHydrationState::AvailableOfflinePending);
                    }
                }
                return Ok(ItemHydrationState::AvailableOffline);
            }
            return Ok(ItemHydrationState::AvailableOfflinePending);
        }

        if let Some(ver) = self.storage.get_cached_file_version(item_id)? {
            if let Some(remote_item) = &remote {
                if !cached_version_matches_remote(&ver, remote_item) {
                    return Ok(ItemHydrationState::OnlineOnly);
                }
            }
            if ver.complete {
                if ver.size_bytes == 0 {
                    return Ok(ItemHydrationState::Cached);
                }
                let expected_blocks = expected_block_count(ver.size_bytes);
                let indices = self.storage.list_cached_block_indices(item_id)?;
                if (indices.len() as u64) == expected_blocks {
                    return Ok(ItemHydrationState::Cached);
                }
            }
        }

        Ok(ItemHydrationState::OnlineOnly)
    }

    /// Returns `true` if `item_id` is marked `Available Offline` directly or via a
    /// recursively marked ancestor folder (respecting any closer per-item exclusion
    /// and built-in ignore list). Runs in O(tree depth) via parent-ID lookups.
    pub fn is_effectively_available_offline(&self, item_id: &str) -> Result<bool> {
        let marks: BTreeMap<String, AvailableOfflineMark> = self
            .storage
            .list_available_offline_marks()?
            .into_iter()
            .map(|m| (m.item_id.clone(), m))
            .collect();
        let exclusions: BTreeSet<String> = self
            .storage
            .list_available_offline_exclusions()?
            .into_iter()
            .collect();
        if let Some(item) = self.storage.get_remote_item(item_id)? {
            self.is_item_effectively_offline_fast(&item, &marks, &exclusions)
        } else {
            Ok(marks.contains_key(item_id) && !exclusions.contains(item_id))
        }
    }

    fn is_item_effectively_offline_fast(
        &self,
        item: &RemoteDriveItem,
        marks: &BTreeMap<String, AvailableOfflineMark>,
        exclusions: &BTreeSet<String>,
    ) -> Result<bool> {
        if is_ignored_path(&item.path) && !marks.contains_key(&item.id) {
            return Ok(false);
        }
        let mut visited = BTreeSet::new();
        let mut cur_id = item.id.clone();
        let mut is_self = true;

        while !cur_id.is_empty() && visited.insert(cur_id.clone()) {
            if let Some(mark) = marks.get(&cur_id) {
                if is_self || mark.recursive {
                    return Ok(true);
                }
            }
            if exclusions.contains(&cur_id) {
                return Ok(false);
            }
            let next_parent = if is_self {
                item.parent_id.clone()
            } else {
                match self.storage.get_remote_item(&cur_id)? {
                    Some(node) => node.parent_id,
                    None => break,
                }
            };
            cur_id = next_parent;
            is_self = false;
        }
        Ok(false)
    }

    /// Opens `item_id` for reading.
    ///
    /// - While **online**, verifies current server metadata (`content_sha256` / `write_etag`)
    ///   before serving cached blocks, invalidating stale auto-cache blocks or refreshing
    ///   stale `Available Offline` copies transparently.
    /// - While **offline**, performs zero network calls and resolves from durable `offline/`
    ///   (even after a complete `$XDG_CACHE_HOME` wipe) or auto-cached metadata.
    pub async fn open_file(&self, item_id: &str, mode: ReadMode<'_>) -> Result<OpenedFile> {
        match mode {
            ReadMode::Offline => self.open_file_offline(item_id),
            ReadMode::Online { access_token } => self.open_file_online(item_id, access_token).await,
        }
    }

    fn open_pinned_offline_fd(&self, item_id: &str) -> Result<Option<(Arc<File>, u64)>> {
        let path = self.storage.paths().offline_file_path(item_id)?;
        let file = match File::open(&path) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(source) => return Err(DriveError::Io { path, source }),
        };
        let meta = file.metadata().map_err(|source| DriveError::Io {
            path: path.clone(),
            source,
        })?;
        Ok(Some((Arc::new(file), meta.len())))
    }

    fn open_file_offline(&self, item_id: &str) -> Result<OpenedFile> {
        if let Some((fd, fd_len)) = self.open_pinned_offline_fd(item_id)? {
            if let Some(rec) = self.storage.get_offline_file(item_id)? {
                return Ok(OpenedFile {
                    item_id: item_id.to_string(),
                    size_bytes: fd_len,
                    write_etag: rec.write_etag,
                    content_sha256: rec.content_sha256,
                    modified_at: rec.modified_at,
                    http_etag: None,
                    source: OpenedFileSource::DurableOffline,
                    offline_fd: Some(fd),
                });
            }
            return Ok(OpenedFile {
                item_id: item_id.to_string(),
                size_bytes: fd_len,
                write_etag: None,
                content_sha256: None,
                modified_at: None,
                http_etag: None,
                source: OpenedFileSource::DurableOffline,
                offline_fd: Some(fd),
            });
        }

        if let Some(ver) = self.storage.get_cached_file_version(item_id)? {
            return Ok(OpenedFile {
                item_id: item_id.to_string(),
                size_bytes: ver.size_bytes,
                write_etag: ver.write_etag,
                content_sha256: ver.content_sha256,
                modified_at: ver.modified_at,
                http_etag: ver.http_etag,
                source: OpenedFileSource::AutoCache,
                offline_fd: None,
            });
        }

        if let Some(remote) = self.storage.get_remote_item(item_id)? {
            if remote.kind == "file" && remote.size_bytes == 0 {
                return Ok(OpenedFile {
                    item_id: remote.id,
                    size_bytes: 0,
                    write_etag: remote.write_etag,
                    content_sha256: remote.content_sha256,
                    modified_at: remote.modified_at,
                    http_etag: None,
                    source: OpenedFileSource::AutoCache,
                    offline_fd: None,
                });
            }
            return Err(DriveError::OfflineContentUnavailable {
                item_id: item_id.to_string(),
            });
        }

        Err(DriveError::OfflineContentUnavailable {
            item_id: item_id.to_string(),
        })
    }

    async fn open_file_online(&self, item_id: &str, access_token: &str) -> Result<OpenedFile> {
        let remote = match self
            .client
            .get_drive_item(access_token, item_id, self.config.show_hidden)
            .await?
        {
            Some(item) => item,
            None => {
                self.on_remote_item_removed(item_id)?;
                let _ = self.storage.delete_remote_item(item_id, None);
                return Err(DriveError::ItemNotFound {
                    item_id: item_id.to_string(),
                });
            }
        };

        if remote.kind != "file" {
            return Err(DriveError::InvalidConfig(format!(
                "cannot open non-file Drive item {item_id} (kind={})",
                remote.kind
            )));
        }

        self.storage.upsert_remote_item(&remote, None)?;

        if self.is_effectively_available_offline(&remote.id)? {
            let needs_refresh = if self.local_store.has_offline_bytes(&remote.id)? {
                match self.storage.get_offline_file(&remote.id)? {
                    Some(rec) => !offline_record_matches_remote(&rec, &remote),
                    None => true,
                }
            } else {
                true
            };

            let synced_rec = if needs_refresh {
                match self
                    .download_and_store_offline_item(access_token, &remote)
                    .await?
                {
                    OfflineDownloadOutcome::Synced(rec) => Some(rec),
                    OfflineDownloadOutcome::CancelledByRemoval => None,
                }
            } else {
                Some(
                    self.storage
                        .get_offline_file(&remote.id)?
                        .unwrap_or(OfflineFileRecord {
                            item_id: remote.id.clone(),
                            size_bytes: remote.size_bytes.max(0) as u64,
                            write_etag: remote.write_etag.clone(),
                            content_sha256: remote.content_sha256.clone(),
                            modified_at: remote.modified_at.clone(),
                            synced_at: self.clock.now_unix_secs(),
                        }),
                )
            };

            if let Some(rec) = synced_rec {
                if let Some((fd, fd_len)) = self.open_pinned_offline_fd(&remote.id)? {
                    return Ok(OpenedFile {
                        item_id: remote.id,
                        size_bytes: fd_len,
                        write_etag: rec.write_etag,
                        content_sha256: rec.content_sha256,
                        modified_at: rec.modified_at,
                        http_etag: None,
                        source: OpenedFileSource::DurableOffline,
                        offline_fd: Some(fd),
                    });
                }
            }
        }

        let now = self.clock.now_unix_secs();
        let mut http_etag = None;
        {
            let _guard = lock_mutex(&self.eviction_lock, "eviction_lock")?;
            if let Some(mut cached) = self.storage.get_cached_file_version(&remote.id)? {
                if cached_version_matches_remote(&cached, &remote) {
                    if cached.write_etag != remote.write_etag {
                        cached.write_etag = remote.write_etag.clone();
                        cached.http_etag = None;
                    }
                    if cached.content_sha256.is_none() && remote.content_sha256.is_some() {
                        cached.content_sha256 = remote.content_sha256.clone();
                    }
                    cached.modified_at = remote.modified_at.clone();
                    cached.last_verified_at = now;
                    http_etag = cached.http_etag.clone();
                    self.storage.upsert_cached_file_version(&cached)?;
                } else {
                    // Server version changed -> invalidate stale blocks transparently.
                    self.invalidate_auto_cache_item_locked(&remote.id, true)?;
                }
            }
        }

        Ok(OpenedFile {
            item_id: remote.id,
            size_bytes: remote.size_bytes.max(0) as u64,
            write_etag: remote.write_etag,
            content_sha256: remote.content_sha256,
            modified_at: remote.modified_at,
            http_etag,
            source: OpenedFileSource::AutoCache,
            offline_fd: None,
        })
    }

    /// Opens `item_id` (verifying freshness when online) and reads `[offset..offset+len]`.
    pub async fn read_range(
        &self,
        item_id: &str,
        offset: u64,
        len: usize,
        mode: ReadMode<'_>,
    ) -> Result<Vec<u8>> {
        let mut opened = self.open_file(item_id, mode).await?;
        self.read_opened_range(&mut opened, offset, len, mode).await
    }

    /// Reads `[offset..offset+len]` from an already-opened [`OpenedFile`] handle.
    ///
    /// - Serves durable `Available Offline` files directly from `offline/<item_id>`.
    /// - Fetches missing 256 KiB blocks via HTTP `Range`, pinning multi-block reads
    ///   with `If-Match`/`ETag` and transparently invalidating + retrying on `412`.
    /// - Handles `200 OK` fallback and 0-byte files cleanly.
    pub async fn read_opened_range(
        &self,
        opened: &mut OpenedFile,
        offset: u64,
        len: usize,
        mode: ReadMode<'_>,
    ) -> Result<Vec<u8>> {
        if len == 0 {
            return Ok(Vec::new());
        }

        if opened.source == OpenedFileSource::DurableOffline {
            return self.read_pinned_offline_slice(opened, offset, len);
        }

        if opened.size_bytes == 0 {
            if matches!(mode, ReadMode::Online { .. }) {
                let _ = self.record_zero_byte_cached(opened);
            }
            return Ok(Vec::new());
        }

        if offset >= opened.size_bytes {
            return Ok(Vec::new());
        }

        'retry: for attempt in 0..=MAX_VERSION_CHANGE_RETRIES {
            if opened.size_bytes == 0 || offset >= opened.size_bytes {
                return Ok(Vec::new());
            }

            let read_end_inclusive = offset
                .saturating_add(len as u64)
                .saturating_sub(1)
                .min(opened.size_bytes - 1);
            let expected_out_len = (read_end_inclusive - offset + 1) as usize;
            let start_block = offset / CACHE_BLOCK_SIZE;
            let end_block = read_end_inclusive / CACHE_BLOCK_SIZE;

            let mut out = Vec::with_capacity(expected_out_len);

            for block_idx in start_block..=end_block {
                let blk_start = block_idx.saturating_mul(CACHE_BLOCK_SIZE);
                let blk_end = blk_start
                    .saturating_add(CACHE_BLOCK_SIZE - 1)
                    .min(opened.size_bytes - 1);
                let expected_blk_len = (blk_end - blk_start + 1) as usize;

                if let Some(blk_bytes) =
                    self.try_read_cached_block(opened, block_idx, expected_blk_len)?
                {
                    append_block_slice(&mut out, &blk_bytes, blk_start, offset, read_end_inclusive);
                    continue;
                }

                let access_token = match mode {
                    ReadMode::Online { access_token } => access_token,
                    ReadMode::Offline => {
                        return Err(DriveError::OfflineContentUnavailable {
                            item_id: opened.item_id.clone(),
                        });
                    }
                };

                let gen_before_fetch = self.invalidation_seq.load(Ordering::SeqCst);
                let resp = self
                    .client
                    .download_item_range(
                        access_token,
                        &opened.item_id,
                        blk_start,
                        blk_end,
                        opened.http_etag.as_deref(),
                        self.config.show_hidden,
                    )
                    .await;

                match resp {
                    Ok(RangeDownloadResponse::Partial {
                        end_inclusive,
                        total_size,
                        http_etag,
                        write_etag,
                        bytes,
                        ..
                    }) => {
                        let version_drifted = total_size.is_some_and(|t| t != opened.size_bytes)
                            || end_inclusive != blk_end
                            || etag_drifted(opened.http_etag.as_deref(), http_etag.as_deref())
                            || etag_drifted(opened.write_etag.as_deref(), write_etag.as_deref());

                        if version_drifted {
                            if attempt == MAX_VERSION_CHANGE_RETRIES {
                                return Err(DriveError::PreconditionFailed {
                                    item_id: opened.item_id.clone(),
                                    message: "remote file version changed repeatedly during multi-block read".to_string(),
                                });
                            }
                            self.refresh_opened_after_version_change(opened, access_token)
                                .await?;
                            continue 'retry;
                        }

                        if opened.http_etag.is_none() && http_etag.is_some() {
                            opened.http_etag = http_etag;
                        }
                        if opened.write_etag.is_none() && write_etag.is_some() {
                            opened.write_etag = write_etag;
                        }

                        // Best-effort block caching: never fail an already-succeeded read on
                        // cache disk/SQLite/statvfs errors (only propagate revocation).
                        if let Err(err) = self.try_store_auto_cache_block(
                            opened,
                            block_idx,
                            &bytes,
                            gen_before_fetch,
                        ) {
                            if matches!(err, DriveError::ContentStoreRevoked) {
                                return Err(err);
                            }
                        }
                        append_block_slice(&mut out, &bytes, blk_start, offset, read_end_inclusive);
                    }
                    Ok(RangeDownloadResponse::Full {
                        http_etag,
                        write_etag,
                        bytes,
                    }) => {
                        let version_drifted = (bytes.len() as u64) != opened.size_bytes
                            || etag_drifted(opened.http_etag.as_deref(), http_etag.as_deref())
                            || etag_drifted(opened.write_etag.as_deref(), write_etag.as_deref());

                        if version_drifted {
                            if attempt == MAX_VERSION_CHANGE_RETRIES {
                                return Err(DriveError::PreconditionFailed {
                                    item_id: opened.item_id.clone(),
                                    message: "remote file version changed repeatedly during full-fallback read".to_string(),
                                });
                            }
                            self.refresh_opened_after_version_change(opened, access_token)
                                .await?;
                            continue 'retry;
                        }

                        if opened.http_etag.is_none() && http_etag.is_some() {
                            opened.http_etag = http_etag;
                        }
                        if opened.write_etag.is_none() && write_etag.is_some() {
                            opened.write_etag = write_etag;
                        }

                        // Cache ONLY the requested blocks so a header/partial read on 200 OK
                        // fallback still leaves `online_only` files in `online_only` state.
                        for req_idx in block_idx..=end_block {
                            let s = (req_idx * CACHE_BLOCK_SIZE) as usize;
                            let e =
                                ((req_idx + 1) * CACHE_BLOCK_SIZE).min(opened.size_bytes) as usize;
                            if s < bytes.len() && e <= bytes.len() {
                                if let Err(err) = self.try_store_auto_cache_block(
                                    opened,
                                    req_idx,
                                    &bytes[s..e],
                                    gen_before_fetch,
                                ) {
                                    if matches!(err, DriveError::ContentStoreRevoked) {
                                        return Err(err);
                                    }
                                }
                                append_block_slice(
                                    &mut out,
                                    &bytes[s..e],
                                    s as u64,
                                    offset,
                                    read_end_inclusive,
                                );
                            }
                        }
                        return Ok(out);
                    }
                    Err(DriveError::PreconditionFailed { .. })
                    | Err(DriveError::RangeNotSatisfiable { .. }) => {
                        if attempt == MAX_VERSION_CHANGE_RETRIES {
                            return Err(DriveError::PreconditionFailed {
                                item_id: opened.item_id.clone(),
                                message: "remote file changed concurrently while reading blocks"
                                    .to_string(),
                            });
                        }
                        self.refresh_opened_after_version_change(opened, access_token)
                            .await?;
                        continue 'retry;
                    }
                    Err(err) => return Err(err),
                }
            }

            return Ok(out);
        }

        Err(DriveError::PreconditionFailed {
            item_id: opened.item_id.clone(),
            message: "exhausted retries reading changing remote file".to_string(),
        })
    }

    async fn refresh_opened_after_version_change(
        &self,
        opened: &mut OpenedFile,
        access_token: &str,
    ) -> Result<()> {
        self.invalidate_auto_cache_item(&opened.item_id)?;
        let Some(fresh) = self
            .client
            .get_drive_item(access_token, &opened.item_id, self.config.show_hidden)
            .await?
        else {
            self.on_remote_item_removed(&opened.item_id)?;
            let _ = self.storage.delete_remote_item(&opened.item_id, None);
            return Err(DriveError::ItemNotFound {
                item_id: opened.item_id.clone(),
            });
        };
        self.storage.upsert_remote_item(&fresh, None)?;
        opened.size_bytes = fresh.size_bytes.max(0) as u64;
        opened.write_etag = fresh.write_etag;
        opened.content_sha256 = fresh.content_sha256;
        opened.modified_at = fresh.modified_at;
        opened.http_etag = None;
        Ok(())
    }

    fn read_pinned_offline_slice(
        &self,
        opened: &OpenedFile,
        offset: u64,
        len: usize,
    ) -> Result<Vec<u8>> {
        let path = self.storage.paths().offline_file_path(&opened.item_id)?;
        let fd = match &opened.offline_fd {
            Some(f) => Arc::clone(f),
            None => {
                let (f, _) = self
                    .open_pinned_offline_fd(&opened.item_id)?
                    .ok_or_else(|| DriveError::OfflineContentUnavailable {
                        item_id: opened.item_id.clone(),
                    })?;
                f
            }
        };
        let meta = fd.metadata().map_err(|source| DriveError::Io {
            path: path.clone(),
            source,
        })?;
        let size = meta.len();
        if offset >= size {
            return Ok(Vec::new());
        }
        let to_read = (size - offset).min(len as u64) as usize;
        let mut buf = vec![0u8; to_read];
        let mut filled = 0usize;
        #[cfg(unix)]
        {
            use std::os::unix::fs::FileExt;
            while filled < to_read {
                let n = fd
                    .read_at(&mut buf[filled..], offset.saturating_add(filled as u64))
                    .map_err(|source| DriveError::Io {
                        path: path.clone(),
                        source,
                    })?;
                if n == 0 {
                    break;
                }
                filled += n;
            }
        }
        #[cfg(not(unix))]
        {
            use std::io::{Read, Seek, SeekFrom};
            let mut cloned = fd.try_clone().map_err(|source| DriveError::Io {
                path: path.clone(),
                source,
            })?;
            cloned
                .seek(SeekFrom::Start(offset))
                .map_err(|source| DriveError::Io {
                    path: path.clone(),
                    source,
                })?;
            while filled < to_read {
                let n = cloned
                    .read(&mut buf[filled..])
                    .map_err(|source| DriveError::Io {
                        path: path.clone(),
                        source,
                    })?;
                if n == 0 {
                    break;
                }
                filled += n;
            }
        }
        buf.truncate(filled);
        Ok(buf)
    }

    fn try_read_cached_block(
        &self,
        opened: &OpenedFile,
        block_index: u64,
        expected_len: usize,
    ) -> Result<Option<Vec<u8>>> {
        let _guard = lock_mutex(&self.eviction_lock, "eviction_lock")?;

        // Tie every cached block read to the handle's exact file version so concurrent
        // opens on a newer same-size edit can NEVER mix bytes across versions.
        let Some(stored_ver) = self.storage.get_cached_file_version(&opened.item_id)? else {
            return Ok(None);
        };
        if !cached_version_matches_opened(&stored_ver, opened) {
            return Ok(None);
        }

        let Some(bytes) = self
            .local_store
            .read_block_bytes(&opened.item_id, block_index)?
        else {
            // Reconcile stale SQLite row if file vanished from blocks/.
            let _ = self
                .storage
                .delete_cached_block(&opened.item_id, block_index);
            return Ok(None);
        };
        if bytes.len() != expected_len {
            let _ = self
                .local_store
                .remove_block_file(&opened.item_id, block_index);
            let _ = self
                .storage
                .delete_cached_block(&opened.item_id, block_index);
            return Ok(None);
        }
        let now = self.clock.now_unix_secs();
        let tracked = self
            .storage
            .touch_cached_block(&opened.item_id, block_index, now)?;
        if !tracked {
            // Untracked block file (e.g. from crash): ignore and refetch cleanly.
            let _ = self
                .local_store
                .remove_block_file(&opened.item_id, block_index);
            return Ok(None);
        }
        Ok(Some(bytes))
    }

    fn record_zero_byte_cached(&self, opened: &OpenedFile) -> Result<()> {
        let _guard = lock_mutex(&self.eviction_lock, "eviction_lock")?;
        let now = self.clock.now_unix_secs();
        let ver = CachedFileVersion {
            item_id: opened.item_id.clone(),
            size_bytes: 0,
            http_etag: opened.http_etag.clone(),
            write_etag: opened.write_etag.clone(),
            content_sha256: opened.content_sha256.clone(),
            modified_at: opened.modified_at.clone(),
            last_verified_at: now,
            complete: true,
        };
        self.storage.upsert_cached_file_version(&ver)
    }

    fn try_store_auto_cache_block(
        &self,
        opened: &OpenedFile,
        block_index: u64,
        bytes: &[u8],
        gen_before_fetch: u64,
    ) -> Result<bool> {
        let _guard = lock_mutex(&self.eviction_lock, "eviction_lock")?;

        // Never resurrect stale blocks if an invalidation raced this download OR if
        // another handle has already cached blocks for a newer version of the file.
        if self.invalidation_seq.load(Ordering::SeqCst) != gen_before_fetch {
            return Ok(false);
        }
        if let Some(existing_ver) = self.storage.get_cached_file_version(&opened.item_id)? {
            if !cached_version_matches_opened(&existing_ver, opened) {
                return Ok(false);
            }
        }

        let block_len = bytes.len() as u64;
        let mut snap = self.cap_snapshot()?;
        let current_bytes = self.storage.total_cached_block_bytes()?;

        // Check live host free disk before every block write so the 1 GiB free-disk
        // safety floor is enforced immediately even inside the 15-minute cap window.
        let live_free = self
            .fs_stats
            .available_bytes(&self.storage.paths().blocks_dir)?;
        let near_disk_floor =
            live_free.saturating_sub(block_len) < self.config.free_disk_floor_bytes;

        if near_disk_floor
            || current_bytes.saturating_add(block_len) > snap.effective_cap_bytes
            || snap.auto_cache_paused
        {
            snap = self.recalculate_cap()?;
        }

        // Always enforce current effective cap (including 1 GiB free-disk floor).
        if current_bytes > snap.effective_cap_bytes {
            let _ = self.evict_down_to_locked(snap.effective_cap_bytes)?;
        }

        // If the block itself cannot fit under the effective cap (e.g. disk below 1 GiB floor
        // or cap == 0), pause auto-caching cleanly while letting the caller's read succeed.
        if snap.auto_cache_paused || block_len > snap.effective_cap_bytes {
            return Ok(false);
        }

        let target_before_insert = snap.effective_cap_bytes.saturating_sub(block_len);
        let _ = self.evict_down_to_locked(target_before_insert)?;

        self.local_store
            .write_block_bytes(&opened.item_id, block_index, bytes)?;

        let now = self.clock.now_unix_secs();
        self.storage
            .upsert_cached_block(&opened.item_id, block_index, block_len, now)?;

        let cached_count = self
            .storage
            .list_cached_block_indices(&opened.item_id)?
            .len() as u64;
        let expected_count = expected_block_count(opened.size_bytes);
        let complete = cached_count == expected_count;

        let ver = CachedFileVersion {
            item_id: opened.item_id.clone(),
            size_bytes: opened.size_bytes,
            http_etag: opened.http_etag.clone(),
            write_etag: opened.write_etag.clone(),
            content_sha256: opened.content_sha256.clone(),
            modified_at: opened.modified_at.clone(),
            last_verified_at: now,
            complete,
        };
        self.storage.upsert_cached_file_version(&ver)?;
        Ok(true)
    }

    fn invalidate_auto_cache_item(&self, item_id: &str) -> Result<u64> {
        let _guard = lock_mutex(&self.eviction_lock, "eviction_lock")?;
        self.invalidate_auto_cache_item_locked(item_id, true)
    }

    fn invalidate_auto_cache_item_locked(
        &self,
        item_id: &str,
        scan_stray_files: bool,
    ) -> Result<u64> {
        self.invalidation_seq.fetch_add(1, Ordering::SeqCst);
        let (indices, removed_bytes) = self.storage.delete_cached_file_and_blocks(item_id)?;
        for idx in indices {
            self.local_store.remove_block_file(item_id, idx)?;
        }
        if scan_stray_files {
            // Also remove any stray block files for this item on disk.
            self.local_store.on_remote_item_updated(&RemoteDriveItem {
                id: item_id.to_string(),
                parent_id: String::new(),
                name: String::new(),
                kind: "file".to_string(),
                size_bytes: 0,
                modified_at: None,
                path: String::new(),
                mime_type: None,
                write_etag: None,
                content_sha256: None,
                last_modified_device_name: None,
                last_modified_source: None,
                starred: false,
                hidden: false,
            })?;
        }
        Ok(removed_bytes)
    }

    /// Marks an item or folder `Available Offline` in `durable.sqlite`.
    ///
    /// Folder marks apply recursively (`recursive = true`) to existing and newly
    /// added children. Also clears any prior per-item exclusions on the item/subtree.
    pub fn mark_available_offline(&self, item_id: &str) -> Result<AvailableOfflineMark> {
        let item =
            self.storage
                .get_remote_item(item_id)?
                .ok_or_else(|| DriveError::ItemNotFound {
                    item_id: item_id.to_string(),
                })?;
        let recursive = item.kind == "folder";
        let now = self.clock.now_unix_secs();

        // Clear any prior exclusion on this item (and descendants if marking a folder).
        self.storage.remove_available_offline_exclusion(&item.id)?;
        if recursive {
            let all_items = self.storage.list_remote_items()?;
            for desc_id in collect_subtree_ids(&item.id, &all_items) {
                self.storage.remove_available_offline_exclusion(&desc_id)?;
            }
        }

        let existing_offline = self.storage.get_offline_file(&item.id)?;
        let mark = AvailableOfflineMark {
            item_id: item.id,
            marked_at: now,
            recursive,
            synced_write_etag: existing_offline.as_ref().and_then(|r| r.write_etag.clone()),
            synced_content_sha256: existing_offline
                .as_ref()
                .and_then(|r| r.content_sha256.clone()),
        };
        self.storage.set_available_offline_mark(&mark)?;
        Ok(mark)
    }

    /// Marks an item or folder `Available Offline` by its relative Drive path.
    pub fn mark_available_offline_by_path(&self, rel_path: &str) -> Result<AvailableOfflineMark> {
        let normalized = normalize_rel_path(rel_path);
        let item = self
            .storage
            .get_remote_item_by_path(&normalized)?
            .ok_or_else(|| DriveError::ItemNotFound {
                item_id: normalized,
            })?;
        self.mark_available_offline(&item.id)
    }

    /// Reconciles all `Available Offline` items against the current `remote_items` tree:
    /// downloads missing or stale marked files (including recursive folder children),
    /// refreshes updated files, and prunes stale/deleted offline files (including after
    /// `410 sync_cursor_expired` gaps).
    pub async fn reconcile_available_offline(
        &self,
        access_token: &str,
    ) -> Result<OfflineSyncReport> {
        self.sync_now(access_token, None).await
    }

    /// Proactively reconciles `Available Offline` items after a [`TreeChangeBatch`]
    /// from [`crate::sync::SyncEngine`] (handles both incremental delta/SSE updates
    /// and post-`410` full snapshots).
    pub async fn reconcile_after_tree_sync(
        &self,
        access_token: &str,
        batch: &TreeChangeBatch,
    ) -> Result<OfflineSyncReport> {
        if batch.full_snapshot {
            return self.reconcile_available_offline(access_token).await;
        }
        // Incremental updates may add new files into a marked folder, move subtrees into
        // or out of a marked folder, or update an existing marked file. Full metadata
        // reconciliation over SQLite is O(N) in memory and only downloads items that are
        // actually missing or whose version changed.
        self.reconcile_available_offline(access_token).await
    }

    /// Prioritized `sync now [path]`:
    /// 1. Prunes stale/deleted offline copies when a full tree snapshot is present.
    /// 2. If `priority_path` is provided, downloads missing/stale `Available Offline`
    ///    items under `priority_path` FIRST.
    /// 3. Downloads any remaining missing/stale `Available Offline` items across the account.
    pub async fn sync_now(
        &self,
        access_token: &str,
        priority_path: Option<&str>,
    ) -> Result<OfflineSyncReport> {
        let status = self.storage.lock_status()?;
        if status.locked {
            return Err(DriveError::AccountLocked {
                reason: status.reason,
            });
        }

        let all_items = self.storage.list_remote_items()?;
        let items_by_id: BTreeMap<String, RemoteDriveItem> = all_items
            .iter()
            .map(|i| (i.id.clone(), i.clone()))
            .collect();

        let priority_ids: BTreeSet<String> = match priority_path {
            Some(raw) => {
                let normalized = normalize_rel_path(raw);
                let target = all_items
                    .iter()
                    .find(|i| normalize_rel_path(&i.path) == normalized)
                    .ok_or_else(|| DriveError::ItemNotFound {
                        item_id: normalized,
                    })?;
                collect_subtree_ids(&target.id, &all_items)
                    .into_iter()
                    .collect()
            }
            None => BTreeSet::new(),
        };

        let marks_list = self.storage.list_available_offline_marks()?;
        let marks_map: BTreeMap<String, AvailableOfflineMark> = marks_list
            .iter()
            .map(|m| (m.item_id.clone(), m.clone()))
            .collect();
        let exclusions: BTreeSet<String> = self
            .storage
            .list_available_offline_exclusions()?
            .into_iter()
            .collect();

        let mut effective_files: Vec<RemoteDriveItem> = Vec::new();
        let mut effective_file_ids: BTreeSet<String> = BTreeSet::new();

        for item in &all_items {
            if item.kind != "file" {
                continue;
            }
            if !is_item_effectively_offline(item, &items_by_id, &marks_map, &exclusions) {
                continue;
            }
            effective_file_ids.insert(item.id.clone());
            effective_files.push(item.clone());
        }

        let mut report = OfflineSyncReport::default();

        // Prune stale/deleted offline files (including items deleted during a 410 gap)
        // once a complete snapshot exists.
        if self.storage.sync_state()?.snapshot_complete {
            let mut stored_offline_ids: BTreeSet<String> = self
                .local_store
                .list_offline_item_ids()?
                .into_iter()
                .collect();
            for rec in self.storage.list_offline_files()? {
                stored_offline_ids.insert(rec.item_id);
            }

            for stale_id in stored_offline_ids {
                if !effective_file_ids.contains(&stale_id) {
                    let _ = self.local_store.remove_offline_bytes(&stale_id)?;
                    self.storage.remove_offline_file(&stale_id)?;
                    report.pruned_ids.push(stale_id);
                }
            }

            // Clean direct marks/exclusions pointing to items that were deleted on the server
            // (preserving any item still referenced by Pending Changes).
            let pending_ids = pending_change_referenced_ids(&self.storage)?;
            for mark in &marks_list {
                if !items_by_id.contains_key(&mark.item_id) && !pending_ids.contains(&mark.item_id)
                {
                    self.storage.remove_available_offline_mark(&mark.item_id)?;
                }
            }
            for excl_id in &exclusions {
                if !items_by_id.contains_key(excl_id) && !pending_ids.contains(excl_id) {
                    self.storage.remove_available_offline_exclusion(excl_id)?;
                }
            }
        }

        // Order downloads: priority_path subtree first (sorted by path), then remaining items.
        effective_files.sort_by(|a, b| {
            let a_prio = priority_ids.contains(&a.id);
            let b_prio = priority_ids.contains(&b.id);
            b_prio
                .cmp(&a_prio)
                .then_with(|| a.path.cmp(&b.path))
                .then_with(|| a.id.cmp(&b.id))
        });

        for item in effective_files {
            if self.is_offline_copy_fresh(&item, marks_map.get(&item.id))? {
                report.already_fresh_ids.push(item.id);
                continue;
            }
            match self
                .download_and_store_offline_item(access_token, &item)
                .await
            {
                Ok(OfflineDownloadOutcome::Synced(rec)) => {
                    report.bytes_downloaded =
                        report.bytes_downloaded.saturating_add(rec.size_bytes);
                    report.downloaded_ids.push(item.id);
                }
                Ok(OfflineDownloadOutcome::CancelledByRemoval) => {
                    // Item was Freed Up or removed remotely while downloading.
                }
                Err(DriveError::ItemNotFound { .. }) => {
                    // Item was deleted on the server mid-sync: clean up and continue!
                    self.on_remote_item_removed(&item.id)?;
                    let _ = self.storage.delete_remote_item(&item.id, None);
                    report.pruned_ids.push(item.id);
                }
                Err(err) if is_fatal_sync_error(&err) => {
                    return Err(err);
                }
                Err(err) => {
                    report.failed_items.push(OfflineSyncFailure {
                        item_id: item.id,
                        path: item.path,
                        error: err.to_string(),
                    });
                }
            }
        }

        Ok(report)
    }

    fn is_offline_copy_fresh(
        &self,
        remote: &RemoteDriveItem,
        direct_mark: Option<&AvailableOfflineMark>,
    ) -> Result<bool> {
        if !self.local_store.has_offline_bytes(&remote.id)? {
            return Ok(false);
        }
        if let Some(rec) = self.storage.get_offline_file(&remote.id)? {
            return Ok(offline_record_matches_remote(&rec, remote));
        }
        if let Some(mark) = direct_mark {
            if mark_synced_matches_remote(mark, remote) {
                let rec = OfflineFileRecord {
                    item_id: remote.id.clone(),
                    size_bytes: remote.size_bytes.max(0) as u64,
                    write_etag: remote.write_etag.clone().or(mark.synced_write_etag.clone()),
                    content_sha256: remote
                        .content_sha256
                        .clone()
                        .or(mark.synced_content_sha256.clone()),
                    modified_at: remote.modified_at.clone(),
                    synced_at: self.clock.now_unix_secs(),
                };
                self.storage.upsert_offline_file(&rec)?;
                return Ok(true);
            }
        }
        Ok(false)
    }

    async fn download_and_store_offline_item(
        &self,
        access_token: &str,
        initial_remote: &RemoteDriveItem,
    ) -> Result<OfflineDownloadOutcome> {
        let mut current = initial_remote.clone();

        for attempt in 0..=MAX_VERSION_CHANGE_RETRIES {
            let (tmp_path, tmp_file) = self.local_store.create_offline_temp_file(&current.id)?;
            let mut writer = BufWriter::new(tmp_file);

            let dl_res = self
                .client
                .download_item_to_writer(
                    access_token,
                    &current.id,
                    None,
                    self.config.show_hidden,
                    &mut writer,
                    &tmp_path,
                )
                .await;

            let dl = match dl_res {
                Ok(meta) => meta,
                Err(err) => {
                    drop(writer);
                    let _ = fs::remove_file(&tmp_path);
                    return Err(err);
                }
            };

            let flush_sync_res = (|| -> std::io::Result<()> {
                writer.flush()?;
                let file = writer.into_inner().map_err(|e| e.into_error())?;
                file.sync_all()?;
                Ok(())
            })();
            if let Err(source) = flush_sync_res {
                let _ = fs::remove_file(&tmp_path);
                return Err(DriveError::Io {
                    path: tmp_path,
                    source,
                });
            }

            let sha_mismatch = current
                .content_sha256
                .as_deref()
                .filter(|s| !s.is_empty())
                .is_some_and(|expected| expected != dl.sha256_hex);
            let etag_mismatch =
                etag_drifted(current.write_etag.as_deref(), dl.write_etag.as_deref());

            if sha_mismatch || etag_mismatch {
                let _ = fs::remove_file(&tmp_path);
                if attempt == MAX_VERSION_CHANGE_RETRIES {
                    return Err(DriveError::PreconditionFailed {
                        item_id: current.id.clone(),
                        message: "remote file changed repeatedly during Available Offline download"
                            .to_string(),
                    });
                }
                let Some(fresh) = self
                    .client
                    .get_drive_item(access_token, &current.id, self.config.show_hidden)
                    .await?
                else {
                    self.on_remote_item_removed(&current.id)?;
                    let _ = self.storage.delete_remote_item(&current.id, None);
                    return Err(DriveError::ItemNotFound {
                        item_id: current.id,
                    });
                };
                self.storage.upsert_remote_item(&fresh, None)?;
                current = fresh;
                continue;
            }

            // Recheck under `offline_commit_lock` so a concurrent Free Up Space or remote
            // delete can NEVER be undone by an in-flight download finishing late.
            let record = {
                let _commit_guard = lock_mutex(&self.offline_commit_lock, "offline_commit_lock")?;
                let still_wanted = self.storage.get_remote_item(&current.id)?.is_some()
                    && self.is_effectively_available_offline(&current.id)?;
                if !still_wanted {
                    let _ = fs::remove_file(&tmp_path);
                    return Ok(OfflineDownloadOutcome::CancelledByRemoval);
                }

                // Atomic rename + directory fsync under revocation gate.
                self.local_store
                    .commit_offline_temp_file(&current.id, &tmp_path)?;

                let write_etag = dl.write_etag.or(current.write_etag.clone());
                let record = OfflineFileRecord {
                    item_id: current.id.clone(),
                    size_bytes: dl.bytes_written,
                    write_etag: write_etag.clone(),
                    content_sha256: Some(dl.sha256_hex.clone()),
                    modified_at: current.modified_at.clone(),
                    synced_at: self.clock.now_unix_secs(),
                };
                self.storage.upsert_offline_file(&record)?;
                self.storage.update_available_offline_mark_synced(
                    &current.id,
                    write_etag.as_deref(),
                    Some(&dl.sha256_hex),
                )?;
                record
            };

            // Drop any redundant auto-cache blocks for this file so we don't duplicate bytes.
            let _ = self.invalidate_auto_cache_item(&current.id)?;
            return Ok(OfflineDownloadOutcome::Synced(record));
        }

        Err(DriveError::PreconditionFailed {
            item_id: current.id,
            message: "exhausted retries downloading Available Offline file".to_string(),
        })
    }

    /// Per-item / per-folder `Free Up Space`:
    /// - Refuses atomically (in one `durable.sqlite` transaction) if any unsent
    ///   `Pending Changes` or unresolved conflicts exist on the item or its subtree.
    /// - Unmarks `Available Offline` (recursively for folders; records an exclusion if an
    ///   ancestor folder remains recursively marked so the item genuinely stays `online_only`).
    /// - Evicts all auto-cache blocks and durable `offline/` bytes back to `online_only`.
    pub fn free_up_space_item(&self, item_id: &str) -> Result<FreeUpSpaceReport> {
        let _commit_guard = lock_mutex(&self.offline_commit_lock, "offline_commit_lock")?;
        let all_items = self.storage.list_remote_items()?;
        let items_by_id: BTreeMap<String, RemoteDriveItem> = all_items
            .iter()
            .map(|i| (i.id.clone(), i.clone()))
            .collect();
        let target = items_by_id
            .get(item_id)
            .ok_or_else(|| DriveError::ItemNotFound {
                item_id: item_id.to_string(),
            })?;

        let subtree_ids = collect_subtree_ids(&target.id, &all_items);
        let target_path = normalize_rel_path(&target.path);

        // Check whether an ancestor folder above `target` is recursively marked Available Offline
        // BEFORE removing subtree records.
        let marks_map: BTreeMap<String, AvailableOfflineMark> = self
            .storage
            .list_available_offline_marks()?
            .into_iter()
            .map(|m| (m.item_id.clone(), m))
            .collect();
        let exclusions: BTreeSet<String> = self
            .storage
            .list_available_offline_exclusions()?
            .into_iter()
            .collect();
        let has_marked_ancestor =
            has_effective_offline_ancestor(target, &items_by_id, &marks_map, &exclusions);
        let exclude_ts = has_marked_ancestor.then(|| self.clock.now_unix_secs());

        // Single atomic transaction checking pending_changes + conflicts, removing subtree
        // marks/exclusions/offline_files, and inserting any ancestor exclusion.
        let unmarked_items = self.storage.atomic_free_up_space_durable(
            &target.id,
            &target_path,
            target.kind == "folder",
            &subtree_ids,
            exclude_ts,
        )?;

        let mut freed_auto_cache_bytes = 0u64;
        let mut freed_offline_bytes = 0u64;
        {
            let _evict_guard = lock_mutex(&self.eviction_lock, "eviction_lock")?;
            for id in &subtree_ids {
                freed_auto_cache_bytes = freed_auto_cache_bytes
                    .saturating_add(self.invalidate_auto_cache_item_locked(id, false)?);
                freed_offline_bytes =
                    freed_offline_bytes.saturating_add(self.local_store.remove_offline_bytes(id)?);
            }
        }

        Ok(FreeUpSpaceReport {
            unmarked_items,
            freed_auto_cache_bytes,
            freed_offline_bytes,
        })
    }

    /// Per-item / per-folder `Free Up Space` by relative Drive path.
    pub fn free_up_space_path(&self, rel_path: &str) -> Result<FreeUpSpaceReport> {
        let normalized = normalize_rel_path(rel_path);
        let item = self
            .storage
            .get_remote_item_by_path(&normalized)?
            .ok_or_else(|| DriveError::ItemNotFound {
                item_id: normalized,
            })?;
        self.free_up_space_item(&item.id)
    }

    /// Global `Free Up Space`: clears disposable auto-cache blocks ONLY and strictly
    /// preserves all `Available Offline` marks and bytes (and staged `Pending Changes`).
    pub fn free_up_space_global(&self) -> Result<FreeUpSpaceReport> {
        let _guard = lock_mutex(&self.eviction_lock, "eviction_lock")?;
        self.invalidation_seq.fetch_add(1, Ordering::SeqCst);
        let freed_auto_cache_bytes = self.storage.clear_all_cached_blocks()?;
        self.local_store.on_cache_reset()?;
        Ok(FreeUpSpaceReport {
            unmarked_items: 0,
            freed_auto_cache_bytes,
            freed_offline_bytes: 0,
        })
    }
}

impl ContentStore for ContentCache {
    fn on_remote_item_updated(&self, item: &RemoteDriveItem) -> Result<()> {
        let _ = self.invalidate_auto_cache_item(&item.id)?;
        Ok(())
    }

    fn on_remote_item_removed(&self, item_id: &str) -> Result<()> {
        let _commit_guard = lock_mutex(&self.offline_commit_lock, "offline_commit_lock")?;
        let _ = self.invalidate_auto_cache_item(item_id)?;
        let _ = self.local_store.remove_offline_bytes(item_id)?;
        self.storage.remove_offline_file(item_id)?;
        // Preserve marks/exclusions if an unsent Pending Change still references this item.
        if !self.storage.is_item_referenced_by_pending_change(item_id)? {
            self.storage.remove_available_offline_mark(item_id)?;
            self.storage.remove_available_offline_exclusion(item_id)?;
        }
        Ok(())
    }

    fn on_cache_reset(&self) -> Result<()> {
        let _guard = lock_mutex(&self.eviction_lock, "eviction_lock")?;
        self.invalidation_seq.fetch_add(1, Ordering::SeqCst);
        self.local_store.on_cache_reset()?;
        let _ = self.storage.clear_all_cached_blocks()?;
        Ok(())
    }

    fn purge_synced_offline_bytes(&self) -> Result<()> {
        let _commit_guard = lock_mutex(&self.offline_commit_lock, "offline_commit_lock")?;
        let _guard = lock_mutex(&self.eviction_lock, "eviction_lock")?;
        self.invalidation_seq.fetch_add(1, Ordering::SeqCst);
        self.local_store.purge_synced_offline_bytes()?;
        let _ = self.storage.clear_all_cached_blocks();
        self.storage.clear_offline_files()?;
        Ok(())
    }

    fn purge_all_bytes(&self) -> Result<()> {
        let _commit_guard = lock_mutex(&self.offline_commit_lock, "offline_commit_lock")?;
        let _guard = lock_mutex(&self.eviction_lock, "eviction_lock")?;
        self.invalidation_seq.fetch_add(1, Ordering::SeqCst);
        self.local_store.purge_all_bytes()?;
        let _ = self.storage.clear_all_cached_blocks();
        let _ = self.storage.clear_offline_files();
        Ok(())
    }

    fn has_offline_bytes(&self, item_id: &str) -> Result<bool> {
        self.local_store.has_offline_bytes(item_id)
    }
}

fn expected_block_count(size_bytes: u64) -> u64 {
    if size_bytes == 0 {
        0
    } else {
        size_bytes.div_ceil(CACHE_BLOCK_SIZE)
    }
}

fn append_block_slice(
    out: &mut Vec<u8>,
    block_bytes: &[u8],
    block_start: u64,
    read_offset: u64,
    read_end_inclusive: u64,
) {
    let block_end_inclusive =
        block_start.saturating_add(block_bytes.len().saturating_sub(1) as u64);
    let slice_start = read_offset.max(block_start);
    let slice_end = read_end_inclusive.min(block_end_inclusive);
    if slice_start <= slice_end {
        let rel_start = (slice_start - block_start) as usize;
        let rel_end = (slice_end - block_start) as usize;
        out.extend_from_slice(&block_bytes[rel_start..=rel_end]);
    }
}

fn etag_drifted(expected: Option<&str>, actual: Option<&str>) -> bool {
    match (
        expected.map(str::trim).filter(|s| !s.is_empty()),
        actual.map(str::trim).filter(|s| !s.is_empty()),
    ) {
        (Some(a), Some(b)) => a != b,
        _ => false,
    }
}

fn version_matches(
    cached_size: u64,
    cached_sha256: Option<&str>,
    cached_write_etag: Option<&str>,
    cached_modified_at: Option<&str>,
    remote: &RemoteDriveItem,
) -> bool {
    let remote_size = remote.size_bytes.max(0) as u64;
    if cached_size != remote_size {
        return false;
    }
    if let (Some(a), Some(b)) = (
        cached_sha256.filter(|s| !s.is_empty()),
        remote.content_sha256.as_deref().filter(|s| !s.is_empty()),
    ) {
        return a == b;
    }
    if let (Some(a), Some(b)) = (
        cached_write_etag.filter(|s| !s.is_empty()),
        remote.write_etag.as_deref().filter(|s| !s.is_empty()),
    ) {
        return a == b;
    }
    match (
        cached_modified_at.filter(|s| !s.is_empty()),
        remote.modified_at.as_deref().filter(|s| !s.is_empty()),
    ) {
        (Some(a), Some(b)) => a == b,
        _ => false,
    }
}

fn cached_version_matches_remote(cached: &CachedFileVersion, remote: &RemoteDriveItem) -> bool {
    version_matches(
        cached.size_bytes,
        cached.content_sha256.as_deref(),
        cached.write_etag.as_deref(),
        cached.modified_at.as_deref(),
        remote,
    )
}

fn offline_record_matches_remote(rec: &OfflineFileRecord, remote: &RemoteDriveItem) -> bool {
    version_matches(
        rec.size_bytes,
        rec.content_sha256.as_deref(),
        rec.write_etag.as_deref(),
        rec.modified_at.as_deref(),
        remote,
    )
}

fn mark_synced_matches_remote(mark: &AvailableOfflineMark, remote: &RemoteDriveItem) -> bool {
    if let (Some(a), Some(b)) = (
        mark.synced_content_sha256
            .as_deref()
            .filter(|s| !s.is_empty()),
        remote.content_sha256.as_deref().filter(|s| !s.is_empty()),
    ) {
        return a == b;
    }
    if let (Some(a), Some(b)) = (
        mark.synced_write_etag.as_deref().filter(|s| !s.is_empty()),
        remote.write_etag.as_deref().filter(|s| !s.is_empty()),
    ) {
        return a == b;
    }
    false
}

fn cached_version_matches_opened(cached: &CachedFileVersion, opened: &OpenedFile) -> bool {
    if cached.size_bytes != opened.size_bytes {
        return false;
    }
    if let (Some(a), Some(b)) = (
        cached.content_sha256.as_deref().filter(|s| !s.is_empty()),
        opened.content_sha256.as_deref().filter(|s| !s.is_empty()),
    ) {
        return a == b;
    }
    if let (Some(a), Some(b)) = (
        cached.write_etag.as_deref().filter(|s| !s.is_empty()),
        opened.write_etag.as_deref().filter(|s| !s.is_empty()),
    ) {
        return a == b;
    }
    if let (Some(a), Some(b)) = (
        cached.http_etag.as_deref().filter(|s| !s.is_empty()),
        opened.http_etag.as_deref().filter(|s| !s.is_empty()),
    ) {
        return a == b;
    }
    match (
        cached.modified_at.as_deref().filter(|s| !s.is_empty()),
        opened.modified_at.as_deref().filter(|s| !s.is_empty()),
    ) {
        (Some(a), Some(b)) => a == b,
        _ => false,
    }
}

fn is_fatal_sync_error(err: &DriveError) -> bool {
    matches!(
        err,
        DriveError::ProtocolTooOld { .. }
            | DriveError::AccountLocked { .. }
            | DriveError::ContentStoreRevoked
            | DriveError::OAuthInvalidGrant { .. }
            | DriveError::ApiError {
                status: 401 | 403,
                ..
            }
    )
}

fn is_item_effectively_offline(
    item: &RemoteDriveItem,
    by_id: &BTreeMap<String, RemoteDriveItem>,
    marks: &BTreeMap<String, AvailableOfflineMark>,
    exclusions: &BTreeSet<String>,
) -> bool {
    if is_ignored_path(&item.path) && !marks.contains_key(&item.id) {
        return false;
    }
    let mut visited = BTreeSet::new();
    let mut cur_id = item.id.as_str();
    let mut is_self = true;

    while !cur_id.is_empty() && visited.insert(cur_id.to_string()) {
        if let Some(mark) = marks.get(cur_id) {
            if is_self || mark.recursive {
                return true;
            }
        }
        if exclusions.contains(cur_id) {
            return false;
        }
        match by_id.get(cur_id) {
            Some(node) => {
                cur_id = node.parent_id.as_str();
                is_self = false;
            }
            None => break,
        }
    }
    false
}

fn has_effective_offline_ancestor(
    item: &RemoteDriveItem,
    by_id: &BTreeMap<String, RemoteDriveItem>,
    marks: &BTreeMap<String, AvailableOfflineMark>,
    exclusions: &BTreeSet<String>,
) -> bool {
    let mut visited = BTreeSet::new();
    visited.insert(item.id.clone());
    let mut cur_id = item.parent_id.as_str();
    while !cur_id.is_empty() && visited.insert(cur_id.to_string()) {
        if let Some(mark) = marks.get(cur_id) {
            if mark.recursive {
                return true;
            }
        }
        if exclusions.contains(cur_id) {
            return false;
        }
        match by_id.get(cur_id) {
            Some(node) => cur_id = node.parent_id.as_str(),
            None => break,
        }
    }
    false
}

fn collect_subtree_ids(root_id: &str, all_items: &[RemoteDriveItem]) -> Vec<String> {
    let mut children_by_parent: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for item in all_items {
        children_by_parent
            .entry(item.parent_id.as_str())
            .or_default()
            .push(item.id.as_str());
    }

    let mut out = Vec::new();
    let mut seen = BTreeSet::new();
    let mut queue = VecDeque::new();
    seen.insert(root_id.to_string());
    queue.push_back(root_id);

    while let Some(cur) = queue.pop_front() {
        out.push(cur.to_string());
        if let Some(children) = children_by_parent.get(cur) {
            for &child in children {
                if seen.insert(child.to_string()) {
                    queue.push_back(child);
                }
            }
        }
    }
    out
}

fn pending_change_referenced_ids(storage: &AccountStorage) -> Result<BTreeSet<String>> {
    let mut ids = BTreeSet::new();
    for rec in storage.list_pending_changes()? {
        if let Some(id) = rec.item_id {
            ids.insert(id);
        }
        if let Some(pid) = rec.parent_id {
            ids.insert(pid);
        }
    }
    Ok(ids)
}

fn normalize_rel_path(path: &str) -> String {
    path.trim().trim_matches('/').to_string()
}

fn lock_mutex<'a, T>(mutex: &'a Mutex<T>, label: &str) -> Result<std::sync::MutexGuard<'a, T>> {
    mutex
        .lock()
        .map_err(|_| DriveError::StorageDb(format!("content cache mutex poisoned ({label})")))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};
    use std::fs;
    use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use crate::config::{AccountKey, DriveClientConfig, InstanceUrl};
    use crate::storage::{ConflictRecord, PendingChangeRecord, StorageRoots};

    fn sha256_hex(bytes: &[u8]) -> String {
        let digest = Sha256::digest(bytes);
        let mut out = String::with_capacity(64);
        for b in digest {
            use std::fmt::Write as _;
            let _ = write!(&mut out, "{b:02x}");
        }
        out
    }

    struct MockFsStats {
        free_bytes: AtomicU64,
    }

    impl MockFsStats {
        fn new(free_bytes: u64) -> Self {
            Self {
                free_bytes: AtomicU64::new(free_bytes),
            }
        }

        fn set(&self, free_bytes: u64) {
            self.free_bytes.store(free_bytes, Ordering::SeqCst);
        }
    }

    impl FilesystemStats for MockFsStats {
        fn available_bytes(&self, _path: &Path) -> Result<u64> {
            Ok(self.free_bytes.load(Ordering::SeqCst))
        }
    }

    struct MockClock {
        now: AtomicI64,
    }

    impl MockClock {
        fn new(now: i64) -> Self {
            Self {
                now: AtomicI64::new(now),
            }
        }

        fn advance(&self, secs: i64) {
            self.now.fetch_add(secs, Ordering::SeqCst);
        }
    }

    impl Clock for MockClock {
        fn now_unix_secs(&self) -> i64 {
            self.now.load(Ordering::SeqCst)
        }
    }

    #[derive(Clone)]
    struct MockRemoteFile {
        item: RemoteDriveItem,
        http_etag: String,
        bytes: Vec<u8>,
        force_200_fallback: bool,
    }

    struct MockDriveServer {
        base_url: String,
        state: Arc<Mutex<MockServerState>>,
    }

    #[derive(Default)]
    struct MockServerState {
        files: BTreeMap<String, MockRemoteFile>,
        requests: Vec<String>,
        /// Optional one-shot hook: after serving this many download requests for an item,
        /// mutate the item to this newer version so the NEXT block's `If-Match` gets `412`!
        mutate_after_download: Option<(String, usize, MockRemoteFile)>,
        download_counts: BTreeMap<String, usize>,
    }

    impl MockDriveServer {
        async fn start() -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let state = Arc::new(Mutex::new(MockServerState::default()));
            let state_clone = Arc::clone(&state);

            tokio::spawn(async move {
                while let Ok((mut stream, _)) = listener.accept().await {
                    let st = Arc::clone(&state_clone);
                    tokio::spawn(async move {
                        let mut buf = vec![0u8; 8192];
                        let n = match stream.read(&mut buf).await {
                            Ok(n) if n > 0 => n,
                            _ => return,
                        };
                        let req = String::from_utf8_lossy(&buf[..n]).to_string();
                        let mut lines = req.lines();
                        let req_line = lines.next().unwrap_or("").to_string();
                        let mut headers = BTreeMap::new();
                        for line in lines {
                            if line.is_empty() {
                                break;
                            }
                            if let Some((k, v)) = line.split_once(':') {
                                headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
                            }
                        }

                        let response = handle_mock_request(&st, &req_line, &headers);
                        let _ = stream.write_all(&response).await;
                        let _ = stream.shutdown().await;
                    });
                }
            });

            Self {
                base_url: format!("http://{addr}"),
                state,
            }
        }

        #[allow(clippy::too_many_arguments)]
        fn put_file(
            &self,
            id: &str,
            parent_id: &str,
            name: &str,
            path: &str,
            write_etag: &str,
            http_etag: &str,
            bytes: Vec<u8>,
        ) -> RemoteDriveItem {
            let sha = sha256_hex(&bytes);
            let item = RemoteDriveItem {
                id: id.to_string(),
                parent_id: parent_id.to_string(),
                name: name.to_string(),
                kind: "file".to_string(),
                size_bytes: bytes.len() as i64,
                modified_at: Some("2026-12-23T00:00:00Z".to_string()),
                path: path.to_string(),
                mime_type: Some("application/octet-stream".to_string()),
                write_etag: Some(write_etag.to_string()),
                content_sha256: Some(sha),
                last_modified_device_name: Some("Test".to_string()),
                last_modified_source: Some("drive".to_string()),
                starred: false,
                hidden: name.starts_with('.'),
            };
            self.state.lock().unwrap().files.insert(
                id.to_string(),
                MockRemoteFile {
                    item: item.clone(),
                    http_etag: http_etag.to_string(),
                    bytes,
                    force_200_fallback: false,
                },
            );
            item
        }

        fn set_force_200(&self, id: &str, force: bool) {
            if let Some(f) = self.state.lock().unwrap().files.get_mut(id) {
                f.force_200_fallback = force;
            }
        }

        fn mutate_after_first_download(
            &self,
            id: &str,
            new_write_etag: &str,
            new_http_etag: &str,
            new_bytes: Vec<u8>,
        ) {
            let mut st = self.state.lock().unwrap();
            let orig = st.files.get(id).unwrap().item.clone();
            let mut updated = orig;
            updated.size_bytes = new_bytes.len() as i64;
            updated.write_etag = Some(new_write_etag.to_string());
            updated.content_sha256 = Some(sha256_hex(&new_bytes));
            st.mutate_after_download = Some((
                id.to_string(),
                1,
                MockRemoteFile {
                    item: updated,
                    http_etag: new_http_etag.to_string(),
                    bytes: new_bytes,
                    force_200_fallback: false,
                },
            ));
        }

        fn requests(&self) -> Vec<String> {
            self.state.lock().unwrap().requests.clone()
        }

        fn clear_requests(&self) {
            self.state.lock().unwrap().requests.clear();
        }
    }

    fn handle_mock_request(
        state: &Arc<Mutex<MockServerState>>,
        req_line: &str,
        headers: &BTreeMap<String, String>,
    ) -> Vec<u8> {
        let mut st = state.lock().unwrap();
        let path_and_query = req_line.split_whitespace().nth(1).unwrap_or("");
        let path = path_and_query.split('?').next().unwrap_or("");
        let range_hdr = headers.get("range").cloned();
        let if_match_hdr = headers.get("if-match").cloned();
        st.requests.push(format!(
            "{req_line} range={:?} if_match={:?}",
            range_hdr, if_match_hdr
        ));

        let prefix = "/api/v1/drive/items/";
        let Some(rest) = path.strip_prefix(prefix) else {
            return http_resp("404 Not Found", &[], br#"{"code":"not_found"}"#);
        };

        if let Some(id) = rest.strip_suffix("/download") {
            let Some(file) = st.files.get(id).cloned() else {
                return http_resp(
                    "404 Not Found",
                    &[("Content-Type", "application/json")],
                    br#"{"code":"not_found","detail":"missing"}"#,
                );
            };

            if let Some(im) = if_match_hdr.as_deref() {
                if im != file.http_etag {
                    return http_resp(
                        "412 Precondition Failed",
                        &[("Content-Type", "application/json")],
                        br#"{"code":"version_conflict","detail":"file changed"}"#,
                    );
                }
            }

            let count = st.download_counts.entry(id.to_string()).or_insert(0);
            *count += 1;
            let current_count = *count;
            if let Some((ref target_id, trigger_at, ref next_ver)) = st.mutate_after_download {
                if target_id == id && current_count == trigger_at {
                    let next_clone = next_ver.clone();
                    st.files.insert(id.to_string(), next_clone);
                    st.mutate_after_download = None;
                }
            }

            let write_etag = file.item.write_etag.clone().unwrap_or_default();
            if !file.force_200_fallback {
                if let Some(range) = range_hdr.as_deref().and_then(|r| r.strip_prefix("bytes=")) {
                    if let Some((s, e)) = range.split_once('-') {
                        let start: usize = s.parse().unwrap();
                        let end: usize = e.parse().unwrap();
                        if file.bytes.is_empty() || start >= file.bytes.len() {
                            let cr = format!("bytes */{}", file.bytes.len());
                            return http_resp(
                                "416 Range Not Satisfiable",
                                &[("Content-Range", &cr)],
                                br#"{"code":"range_not_satisfiable"}"#,
                            );
                        }
                        let clamped_end = end.min(file.bytes.len() - 1);
                        let slice = &file.bytes[start..=clamped_end];
                        let cr = format!("bytes {start}-{clamped_end}/{}", file.bytes.len());
                        return http_resp(
                            "206 Partial Content",
                            &[
                                ("Content-Range", &cr),
                                ("ETag", &file.http_etag),
                                ("X-Outpost-Write-ETag", &write_etag),
                            ],
                            slice,
                        );
                    }
                }
            }

            return http_resp(
                "200 OK",
                &[
                    ("ETag", &file.http_etag),
                    ("X-Outpost-Write-ETag", &write_etag),
                ],
                &file.bytes,
            );
        }

        // Single item metadata GET /api/v1/drive/items/{id}
        let id = rest;
        let Some(file) = st.files.get(id) else {
            return http_resp(
                "404 Not Found",
                &[("Content-Type", "application/json")],
                br#"{"code":"not_found","detail":"missing"}"#,
            );
        };
        let body = serde_json::to_vec(&file.item).unwrap();
        http_resp("200 OK", &[("Content-Type", "application/json")], &body)
    }

    fn http_resp(status: &str, headers: &[(&str, &str)], body: &[u8]) -> Vec<u8> {
        let mut head = format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n",
            body.len()
        );
        for (k, v) in headers {
            head.push_str(&format!("{k}: {v}\r\n"));
        }
        head.push_str("\r\n");
        let mut out = head.into_bytes();
        out.extend_from_slice(body);
        out
    }

    fn patterned_bytes(len: usize, seed: u8) -> Vec<u8> {
        (0..len)
            .map(|i| seed.wrapping_add((i % 251) as u8))
            .collect()
    }

    fn make_cache(
        base_url: &str,
        config: CacheConfig,
        free_bytes: u64,
        start_time: i64,
    ) -> (
        tempfile::TempDir,
        StorageRoots,
        AccountKey,
        Arc<AccountStorage>,
        Arc<MockFsStats>,
        Arc<MockClock>,
        ContentCache,
    ) {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let url = InstanceUrl::parse(base_url).unwrap();
        let key = AccountKey::new(url.clone(), "usr_1").unwrap();
        let storage = Arc::new(AccountStorage::open(&roots, &key).unwrap());
        let client = DriveHttpClient::new(DriveClientConfig::new(url)).unwrap();
        let fs_stats = Arc::new(MockFsStats::new(free_bytes));
        let clock = Arc::new(MockClock::new(start_time));
        let cache = ContentCache::with_providers(
            client,
            Arc::clone(&storage),
            config,
            fs_stats.clone(),
            clock.clone(),
        )
        .unwrap();
        (tmp, roots, key, storage, fs_stats, clock, cache)
    }

    #[test]
    fn cap_math_scales_on_free_plus_cache_and_enforces_1gib_floor() {
        let gib = FREE_DISK_FLOOR_BYTES;
        // 100 GiB free + 0 cache -> 20 GiB cap
        let s1 = compute_cache_cap(100 * gib, 0, AutoCacheCap::Percent(20), gib, 1000);
        assert_eq!(s1.raw_cap_bytes, 20 * gib);
        assert_eq!(s1.effective_cap_bytes, 20 * gib);
        assert!(!s1.auto_cache_paused);

        // Cache grows to 10 GiB (free drops to 90 GiB): cap MUST stay 20 GiB!
        let s2 = compute_cache_cap(90 * gib, 10 * gib, AutoCacheCap::Percent(20), gib, 1000);
        assert_eq!(s2.effective_cap_bytes, 20 * gib);

        // Tight disk: 1.1 GiB free + 0 cache -> floor allows only 0.1 GiB (not 0.22 GiB)
        let mib = 1024 * 1024;
        let s3 = compute_cache_cap(1124 * mib, 0, AutoCacheCap::Percent(20), gib, 1000);
        assert_eq!(s3.effective_cap_bytes, 100 * mib);
        assert!(!s3.auto_cache_paused);

        // Below 1 GiB floor with 0 cache -> effective cap 0, auto-caching paused
        let s4 = compute_cache_cap(900 * mib, 0, AutoCacheCap::Percent(20), gib, 1000);
        assert_eq!(s4.effective_cap_bytes, 0);
        assert!(s4.auto_cache_paused);

        // Below 1 GiB floor (900 MiB free) with 200 MiB cache -> pool 1100 MiB -> floor_limit 76 MiB
        let s5 = compute_cache_cap(900 * mib, 200 * mib, AutoCacheCap::Percent(20), gib, 1000);
        assert_eq!(s5.effective_cap_bytes, 76 * mib);

        // FixedBytes cap still respects 1 GiB safety floor!
        let s6 = compute_cache_cap(
            1200 * mib,
            0,
            AutoCacheCap::FixedBytes(500 * mib),
            gib,
            1000,
        );
        assert_eq!(s6.raw_cap_bytes, 500 * mib);
        assert_eq!(s6.effective_cap_bytes, 176 * mib);
    }

    #[tokio::test]
    async fn sparse_256k_range_reads_leave_partial_files_online_only_and_handle_200_fallback_and_zero_byte(
    ) {
        let srv = MockDriveServer::start().await;
        let data = patterned_bytes((CACHE_BLOCK_SIZE as usize) * 2 + 1234, 7);
        let item = srv.put_file(
            "drv_big",
            "",
            "big.bin",
            "big.bin",
            "\"w-1\"",
            "\"h-1\"",
            data.clone(),
        );
        let fallback_data = patterned_bytes((CACHE_BLOCK_SIZE as usize) * 2 + 50, 19);
        let fallback_item = srv.put_file(
            "drv_200",
            "",
            "fallback.bin",
            "fallback.bin",
            "\"w-200\"",
            "\"h-200\"",
            fallback_data.clone(),
        );
        srv.set_force_200("drv_200", true);
        let empty_item = srv.put_file(
            "drv_empty",
            "",
            "empty.txt",
            "empty.txt",
            "\"w-0\"",
            "\"h-0\"",
            Vec::new(),
        );

        let (_tmp, _roots, _key, storage, _fs, _clk, cache) = make_cache(
            &srv.base_url,
            CacheConfig::default(),
            50 * FREE_DISK_FLOOR_BYTES,
            1000,
        );
        storage
            .replace_remote_tree(&[item, fallback_item, empty_item], 1)
            .unwrap();

        // 1. Read ONLY the first 64-byte header of a 3-block file:
        //    downloads block 0 via 256 KiB Range, caches block 0, and LEAVES file OnlineOnly!
        let header = cache
            .read_range(
                "drv_big",
                0,
                64,
                ReadMode::Online {
                    access_token: "tok",
                },
            )
            .await
            .unwrap();
        assert_eq!(header, data[0..64]);
        assert_eq!(cache.cached_block_indices("drv_big").unwrap(), vec![0]);
        assert_eq!(
            cache.item_state("drv_big").unwrap(),
            ItemHydrationState::OnlineOnly
        );

        // Verify Range header was exact 256 KiB block 0 (0-262143)
        let reqs = srv.requests();
        assert!(
            reqs.iter().any(|r| r.contains("bytes=0-262143")),
            "expected 256 KiB Range request, got: {reqs:?}"
        );

        // 2. Read remaining blocks 1 and 2 -> file transitions to Cached!
        let rest = cache
            .read_range(
                "drv_big",
                CACHE_BLOCK_SIZE,
                (CACHE_BLOCK_SIZE as usize) + 1234,
                ReadMode::Online {
                    access_token: "tok",
                },
            )
            .await
            .unwrap();
        assert_eq!(rest, data[CACHE_BLOCK_SIZE as usize..]);
        assert_eq!(
            cache.cached_block_indices("drv_big").unwrap(),
            vec![0, 1, 2]
        );
        assert_eq!(
            cache.item_state("drv_big").unwrap(),
            ItemHydrationState::Cached
        );

        // 3. 200 OK fallback on partial header read slices requested block ONLY and stays OnlineOnly!
        let f_hdr = cache
            .read_range(
                "drv_200",
                0,
                32,
                ReadMode::Online {
                    access_token: "tok",
                },
            )
            .await
            .unwrap();
        assert_eq!(f_hdr, fallback_data[0..32]);
        assert_eq!(cache.cached_block_indices("drv_200").unwrap(), vec![0]);
        assert_eq!(
            cache.item_state("drv_200").unwrap(),
            ItemHydrationState::OnlineOnly
        );

        // 4. 0-byte file succeeds online & offline with zero Range requests!
        srv.clear_requests();
        let z_online = cache
            .read_range(
                "drv_empty",
                0,
                100,
                ReadMode::Online {
                    access_token: "tok",
                },
            )
            .await
            .unwrap();
        assert!(z_online.is_empty());
        assert!(
            !srv.requests().iter().any(|r| r.contains("/download")),
            "0-byte file must not issue Range download requests"
        );
        let z_offline = cache
            .read_range("drv_empty", 0, 100, ReadMode::Offline)
            .await
            .unwrap();
        assert!(z_offline.is_empty());
    }

    #[tokio::test]
    async fn multi_block_read_detects_if_match_412_invalidates_and_retries_cleanly() {
        let srv = MockDriveServer::start().await;
        let v1 = patterned_bytes((CACHE_BLOCK_SIZE as usize) * 2 + 100, 1);
        let v2 = patterned_bytes((CACHE_BLOCK_SIZE as usize) * 2 + 200, 99);
        let item = srv.put_file(
            "drv_race", "", "race.bin", "race.bin", "\"w-v1\"", "\"h-v1\"", v1,
        );
        srv.mutate_after_first_download("drv_race", "\"w-v2\"", "\"h-v2\"", v2.clone());

        let (_tmp, _roots, _key, storage, _fs, _clk, cache) = make_cache(
            &srv.base_url,
            CacheConfig::default(),
            50 * FREE_DISK_FLOOR_BYTES,
            1000,
        );
        storage.replace_remote_tree(&[item], 1).unwrap();

        // Reading across blocks 0..2: block 0 returns v1 (with ETag "h-v1"), then server mutates
        // to v2 so block 1's If-Match: "h-v1" gets 412 -> cache invalidates block 0 and retries
        // cleanly on v2 without mixing bytes from v1 and v2!
        let got = cache
            .read_range(
                "drv_race",
                0,
                v2.len(),
                ReadMode::Online {
                    access_token: "tok",
                },
            )
            .await
            .unwrap();
        assert_eq!(got, v2);
        assert!(
            srv.requests()
                .iter()
                .any(|r| r.contains("if_match=Some(\"\\\"h-v1\\\"\")")),
            "block 1 must pin If-Match to block 0's HTTP ETag: {:?}",
            srv.requests()
        );
    }

    #[tokio::test]
    async fn dynamic_cap_recalculates_every_15_min_enforces_lru_and_disk_floor_never_evicting_offline_or_pending(
    ) {
        let srv = MockDriveServer::start().await;
        let blk_size = CACHE_BLOCK_SIZE as usize;
        let f1 = srv.put_file(
            "drv_1",
            "",
            "1.bin",
            "1.bin",
            "\"w1\"",
            "\"h1\"",
            patterned_bytes(blk_size, 1),
        );
        let f2 = srv.put_file(
            "drv_2",
            "",
            "2.bin",
            "2.bin",
            "\"w2\"",
            "\"h2\"",
            patterned_bytes(blk_size, 2),
        );
        let f3 = srv.put_file(
            "drv_3",
            "",
            "3.bin",
            "3.bin",
            "\"w3\"",
            "\"h3\"",
            patterned_bytes(blk_size, 3),
        );
        let f_off = srv.put_file(
            "drv_off",
            "",
            "off.bin",
            "off.bin",
            "\"wo\"",
            "\"ho\"",
            patterned_bytes(blk_size * 2, 4),
        );

        // Configure FixedBytes cap = exactly 2 blocks (512 KiB), plenty of free disk above 1 GiB.
        let cfg = CacheConfig {
            cap: AutoCacheCap::FixedBytes(CACHE_BLOCK_SIZE * 2),
            free_disk_floor_bytes: FREE_DISK_FLOOR_BYTES,
            cap_recalc_interval: DEFAULT_CAP_RECALC_INTERVAL,
            show_hidden: true,
        };
        let (_tmp, _roots, _key, storage, fs_stats, clock, cache) =
            make_cache(&srv.base_url, cfg, 10 * FREE_DISK_FLOOR_BYTES, 1_000);
        storage
            .replace_remote_tree(&[f1, f2, f3, f_off], 1)
            .unwrap();

        // Sync an Available Offline file (512 KiB) + stage a Pending Change payload:
        // NEITHER may count toward the 512 KiB auto-cache cap or be evicted!
        cache.mark_available_offline("drv_off").unwrap();
        cache.reconcile_available_offline("tok").await.unwrap();
        let staged = storage.paths().staged_dir.join("pch_1.bin");
        fs::write(&staged, patterned_bytes(blk_size, 8)).unwrap();
        assert_eq!(cache.auto_cache_bytes().unwrap(), 0);

        // Cache drv_1 (t=1000) and drv_2 (t=1001) -> fills 512 KiB cap exactly.
        cache
            .read_range(
                "drv_1",
                0,
                blk_size,
                ReadMode::Online {
                    access_token: "tok",
                },
            )
            .await
            .unwrap();
        clock.advance(1);
        cache
            .read_range(
                "drv_2",
                0,
                blk_size,
                ReadMode::Online {
                    access_token: "tok",
                },
            )
            .await
            .unwrap();
        assert_eq!(cache.auto_cache_bytes().unwrap(), CACHE_BLOCK_SIZE * 2);

        // Touch drv_1 (t=1002) so drv_2 becomes least-recently-used!
        clock.advance(1);
        cache
            .read_range("drv_1", 0, 16, ReadMode::Offline)
            .await
            .unwrap();

        // Reading drv_3 must evict drv_2 (LRU), keeping drv_1, drv_3, drv_off, and staged!
        clock.advance(1);
        cache
            .read_range(
                "drv_3",
                0,
                blk_size,
                ReadMode::Online {
                    access_token: "tok",
                },
            )
            .await
            .unwrap();
        assert_eq!(cache.auto_cache_bytes().unwrap(), CACHE_BLOCK_SIZE * 2);
        assert!(cache.cached_block_indices("drv_2").unwrap().is_empty());
        assert_eq!(cache.cached_block_indices("drv_1").unwrap(), vec![0]);
        assert_eq!(cache.cached_block_indices("drv_3").unwrap(), vec![0]);
        assert!(cache.has_offline_bytes("drv_off").unwrap());
        assert!(staged.is_file());

        // 15-minute cap recalculation via MockClock (zero sleep!) + 1 GiB disk-floor pause:
        // Drop free disk below 1 GiB floor (500 MiB).
        fs_stats.set(500 * 1024 * 1024);
        // Before 15 minutes have elapsed, cached cap_snapshot still holds prior value.
        clock.advance(14 * 60);
        assert!(!cache.cap_snapshot().unwrap().auto_cache_paused);
        // At 15 minutes, cap_snapshot recalculates automatically -> paused!
        clock.advance(60);
        let snap = cache.cap_snapshot().unwrap();
        assert!(snap.auto_cache_paused);
        assert_eq!(snap.effective_cap_bytes, 0);

        // Eviction sweep clears auto-cache to 0, leaves Available Offline & Pending Changes intact.
        let ev = cache.evict_auto_cache().unwrap();
        assert_eq!(ev.remaining_auto_cache_bytes, 0);
        assert!(cache.has_offline_bytes("drv_off").unwrap());
        assert!(staged.is_file());

        // While paused (< 1 GiB free), reading drv_2 online STILL succeeds in memory without caching!
        let got = cache
            .read_range(
                "drv_2",
                0,
                64,
                ReadMode::Online {
                    access_token: "tok",
                },
            )
            .await
            .unwrap();
        assert_eq!(got.len(), 64);
        assert_eq!(cache.auto_cache_bytes().unwrap(), 0);
        assert_eq!(
            cache.item_state("drv_2").unwrap(),
            ItemHydrationState::OnlineOnly
        );
    }

    #[tokio::test]
    async fn online_open_verifies_freshness_while_offline_serves_last_cached_version() {
        let srv = MockDriveServer::start().await;
        let v1 = b"version-one-content".to_vec();
        let v2 = b"version-two-updated-content".to_vec();
        let item = srv.put_file(
            "drv_f",
            "",
            "note.md",
            "note.md",
            "\"w1\"",
            "\"h1\"",
            v1.clone(),
        );

        let (_tmp, _roots, _key, storage, _fs, _clk, cache) = make_cache(
            &srv.base_url,
            CacheConfig::default(),
            20 * FREE_DISK_FLOOR_BYTES,
            1000,
        );
        storage.replace_remote_tree(&[item], 1).unwrap();

        // Populate auto-cache online with v1.
        assert_eq!(
            cache
                .read_range(
                    "drv_f",
                    0,
                    100,
                    ReadMode::Online {
                        access_token: "tok"
                    }
                )
                .await
                .unwrap(),
            v1
        );

        // Re-opening online while unchanged verifies metadata only (ZERO /download calls!).
        srv.clear_requests();
        assert_eq!(
            cache
                .read_range(
                    "drv_f",
                    0,
                    100,
                    ReadMode::Online {
                        access_token: "tok"
                    }
                )
                .await
                .unwrap(),
            v1
        );
        assert!(!srv.requests().iter().any(|r| r.contains("/download")));

        // Server updates note.md to v2.
        srv.put_file(
            "drv_f",
            "",
            "note.md",
            "note.md",
            "\"w2\"",
            "\"h2\"",
            v2.clone(),
        );

        // While OFFLINE, serves last cached version (v1) with ZERO network requests!
        srv.clear_requests();
        assert_eq!(
            cache
                .read_range("drv_f", 0, 100, ReadMode::Offline)
                .await
                .unwrap(),
            v1
        );
        assert!(srv.requests().is_empty());

        // While ONLINE, opening verifies metadata, invalidates stale blocks, and transparently serves v2!
        assert_eq!(
            cache
                .read_range(
                    "drv_f",
                    0,
                    100,
                    ReadMode::Online {
                        access_token: "tok"
                    }
                )
                .await
                .unwrap(),
            v2
        );
    }

    #[tokio::test]
    async fn available_offline_survives_cache_wipe_syncs_recursively_prioritizes_sync_now_and_enforces_free_up_space(
    ) {
        let srv = MockDriveServer::start().await;
        let folder_a = RemoteDriveItem {
            id: "fld_a".to_string(),
            parent_id: String::new(),
            name: "FolderA".to_string(),
            kind: "folder".to_string(),
            size_bytes: 0,
            modified_at: None,
            path: "FolderA".to_string(),
            mime_type: None,
            write_etag: None,
            content_sha256: None,
            last_modified_device_name: None,
            last_modified_source: None,
            starred: false,
            hidden: false,
        };
        let folder_b = RemoteDriveItem {
            id: "fld_b".to_string(),
            parent_id: String::new(),
            name: "FolderB".to_string(),
            kind: "folder".to_string(),
            size_bytes: 0,
            modified_at: None,
            path: "FolderB".to_string(),
            mime_type: None,
            write_etag: None,
            content_sha256: None,
            last_modified_device_name: None,
            last_modified_source: None,
            starred: false,
            hidden: false,
        };
        let f_a1 = srv.put_file(
            "drv_a1",
            "fld_a",
            "a1.md",
            "FolderA/a1.md",
            "\"wa1\"",
            "\"ha1\"",
            b"alpha-1".to_vec(),
        );
        let f_b1 = srv.put_file(
            "drv_b1",
            "fld_b",
            "b1.md",
            "FolderB/b1.md",
            "\"wb1\"",
            "\"hb1\"",
            b"beta-1".to_vec(),
        );
        let f_git = srv.put_file(
            "drv_git",
            "fld_a",
            "HEAD",
            "FolderA/.git/HEAD",
            "\"wg\"",
            "\"hg\"",
            b"ref: refs/heads/main".to_vec(),
        );
        let f_obs = srv.put_file(
            "drv_obs",
            "fld_a",
            "app.json",
            "FolderA/.obsidian/app.json",
            "\"wo\"",
            "\"ho\"",
            br#"{"vim":true}"#.to_vec(),
        );
        let f_auto = srv.put_file(
            "drv_auto",
            "",
            "auto.txt",
            "auto.txt",
            "\"wau\"",
            "\"hau\"",
            b"auto-cached".to_vec(),
        );

        let (_tmp, roots, key, storage, fs_stats, clock, cache) = make_cache(
            &srv.base_url,
            CacheConfig::default(),
            20 * FREE_DISK_FLOOR_BYTES,
            1000,
        );
        storage
            .replace_remote_tree(
                &[
                    folder_a.clone(),
                    folder_b.clone(),
                    f_a1.clone(),
                    f_b1.clone(),
                    f_git,
                    f_obs.clone(),
                    f_auto.clone(),
                ],
                1,
            )
            .unwrap();

        // Mark BOTH FolderA and FolderB Available Offline, then run prioritized `sync now FolderB`:
        // FolderB/b1.md MUST download BEFORE FolderA/*, .obsidian/app.json MUST sync, and .git/HEAD MUST be skipped!
        cache.mark_available_offline_by_path("FolderA").unwrap();
        cache.mark_available_offline_by_path("FolderB").unwrap();

        let report = cache.sync_now("tok", Some("FolderB")).await.unwrap();
        assert_eq!(report.downloaded_ids[0], "drv_b1");
        assert!(report.downloaded_ids.contains(&"drv_a1".to_string()));
        assert!(report.downloaded_ids.contains(&"drv_obs".to_string()));
        assert!(!report.downloaded_ids.contains(&"drv_git".to_string()));
        assert!(cache.has_offline_bytes("drv_a1").unwrap());
        assert!(cache.has_offline_bytes("drv_obs").unwrap());
        assert!(!cache.has_offline_bytes("drv_git").unwrap());

        // Populate an auto-cached file too.
        cache
            .read_range(
                "drv_auto",
                0,
                100,
                ReadMode::Online {
                    access_token: "tok",
                },
            )
            .await
            .unwrap();
        assert_eq!(
            cache.item_state("drv_auto").unwrap(),
            ItemHydrationState::Cached
        );

        // Global Free Up Space clears auto-cache ONLY, preserving ALL Available Offline marks & bytes!
        let global = cache.free_up_space_global().unwrap();
        assert!(global.freed_auto_cache_bytes > 0);
        assert_eq!(global.freed_offline_bytes, 0);
        assert_eq!(
            cache.item_state("drv_auto").unwrap(),
            ItemHydrationState::OnlineOnly
        );
        assert!(cache.has_offline_bytes("drv_a1").unwrap());
        assert!(cache.has_offline_bytes("drv_b1").unwrap());

        // Complete $XDG_CACHE_HOME wipe: Available Offline files MUST still be readable offline!
        fs::remove_dir_all(&roots.cache_root).unwrap();
        let reopened_storage = Arc::new(AccountStorage::open(&roots, &key).unwrap());
        let reopened_client = DriveHttpClient::new(DriveClientConfig::new(
            InstanceUrl::parse(&srv.base_url).unwrap(),
        ))
        .unwrap();
        let reopened_cache = ContentCache::with_providers(
            reopened_client,
            Arc::clone(&reopened_storage),
            CacheConfig::default(),
            fs_stats,
            clock,
        )
        .unwrap();
        assert_eq!(
            reopened_cache
                .read_range("drv_a1", 0, 100, ReadMode::Offline)
                .await
                .unwrap(),
            b"alpha-1"
        );
        assert_eq!(
            reopened_cache.item_state("drv_a1").unwrap(),
            ItemHydrationState::AvailableOffline
        );

        // Restore tree snapshot (simulating post-410 resync where drv_b1 was deleted remotely
        // and drv_a2 was added inside FolderA): reconcile MUST delete stale drv_b1 and download drv_a2!
        let f_a2 = srv.put_file(
            "drv_a2",
            "fld_a",
            "a2.md",
            "FolderA/a2.md",
            "\"wa2\"",
            "\"ha2\"",
            b"alpha-2".to_vec(),
        );
        reopened_storage
            .replace_remote_tree(&[folder_a, folder_b, f_a1, f_a2, f_obs], 10)
            .unwrap();
        let post_410 = reopened_cache
            .reconcile_available_offline("tok")
            .await
            .unwrap();
        assert!(post_410.pruned_ids.contains(&"drv_b1".to_string()));
        assert!(!reopened_cache.has_offline_bytes("drv_b1").unwrap());
        assert!(post_410.downloaded_ids.contains(&"drv_a2".to_string()));
        assert_eq!(
            reopened_cache
                .read_range("drv_a2", 0, 100, ReadMode::Offline)
                .await
                .unwrap(),
            b"alpha-2"
        );

        // Per-child Free Up Space on drv_a1 inside recursively marked FolderA stays OnlineOnly
        // even after another sync_now!
        let freed_child = reopened_cache.free_up_space_path("FolderA/a1.md").unwrap();
        assert_eq!(freed_child.freed_offline_bytes, 7);
        assert_eq!(
            reopened_cache.item_state("drv_a1").unwrap(),
            ItemHydrationState::OnlineOnly
        );
        reopened_cache.sync_now("tok", None).await.unwrap();
        assert_eq!(
            reopened_cache.item_state("drv_a1").unwrap(),
            ItemHydrationState::OnlineOnly
        );

        // Per-folder Free Up Space MUST refuse atomically if a Pending Change or Conflict exists!
        reopened_storage
            .upsert_pending_change(&PendingChangeRecord {
                id: "pch_block".to_string(),
                item_id: None,
                parent_id: Some("fld_a".to_string()),
                op: "upload".to_string(),
                payload_path: Some("staged/new.bin".to_string()),
                expected_write_etag: None,
                idempotency_key: Some("idem-1".to_string()),
                created_at: 100,
                state: "queued".to_string(),
                last_error: None,
                ..Default::default()
            })
            .unwrap();
        let blocked = reopened_cache
            .free_up_space_path("FolderA")
            .expect_err("Pending Changes in subtree must block Free Up Space");
        assert!(matches!(
            blocked,
            DriveError::FreeUpSpaceBlocked {
                pending_changes: 1,
                conflicts: 0,
                ..
            }
        ));
        assert!(reopened_cache.has_offline_bytes("drv_a2").unwrap());

        // Clear Pending Change, add unresolved Conflict -> still refuses!
        reopened_storage.delete_durable_tier().unwrap();
        let reopened_storage2 = Arc::new(AccountStorage::open(&roots, &key).unwrap());
        reopened_storage2
            .replace_remote_tree(
                &[
                    RemoteDriveItem {
                        id: "fld_c".to_string(),
                        parent_id: String::new(),
                        name: "FolderC".to_string(),
                        kind: "folder".to_string(),
                        size_bytes: 0,
                        modified_at: None,
                        path: "FolderC".to_string(),
                        mime_type: None,
                        write_etag: None,
                        content_sha256: None,
                        last_modified_device_name: None,
                        last_modified_source: None,
                        starred: false,
                        hidden: false,
                    },
                    srv.put_file(
                        "drv_c1",
                        "fld_c",
                        "c1.md",
                        "FolderC/c1.md",
                        "\"wc1\"",
                        "\"hc1\"",
                        b"gamma".to_vec(),
                    ),
                ],
                1,
            )
            .unwrap();
        let cache2 = ContentCache::with_providers(
            DriveHttpClient::new(DriveClientConfig::new(
                InstanceUrl::parse(&srv.base_url).unwrap(),
            ))
            .unwrap(),
            Arc::clone(&reopened_storage2),
            CacheConfig::default(),
            Arc::new(MockFsStats::new(20 * FREE_DISK_FLOOR_BYTES)),
            Arc::new(MockClock::new(2000)),
        )
        .unwrap();
        cache2.mark_available_offline("fld_c").unwrap();
        cache2.reconcile_available_offline("tok").await.unwrap();
        reopened_storage2
            .upsert_conflict(&ConflictRecord {
                id: "cnf_1".to_string(),
                item_id: "drv_c1".to_string(),
                local_path: "FolderC/c1.md".to_string(),
                server_copy_path: None,
                local_modified_at: None,
                server_modified_at: None,
                server_write_etag: None,
                server_content_sha256: None,
                server_device_name: None,
                server_source: None,
                reason: "version_conflict".to_string(),
                created_at: 2001,
                ..Default::default()
            })
            .unwrap();
        let blocked_conflict = cache2
            .free_up_space_item("fld_c")
            .expect_err("unresolved conflict in subtree must block Free Up Space");
        assert!(matches!(
            blocked_conflict,
            DriveError::FreeUpSpaceBlocked {
                pending_changes: 0,
                conflicts: 1,
                ..
            }
        ));
        assert!(cache2.has_offline_bytes("drv_c1").unwrap());
    }

    #[test]
    fn os_filesystem_stats_reports_positive_available_bytes_even_for_missing_leaf_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let nested = tmp.path().join("not_created_yet").join("blocks");
        let free = OsFilesystemStats.available_bytes(&nested).unwrap();
        assert!(
            free > 0,
            "real filesystem should report positive free bytes"
        );
    }

    #[tokio::test]
    async fn online_freshness_invalidates_by_write_etag_when_content_sha256_is_absent() {
        let srv = MockDriveServer::start().await;
        let v1 = b"s3-version-1".to_vec();
        let v2 = b"s3-version-2-longer".to_vec();
        let mut item = srv.put_file(
            "drv_s3",
            "",
            "s3.bin",
            "s3.bin",
            "\"w1\"",
            "\"h1\"",
            v1.clone(),
        );
        item.content_sha256 = None;
        srv.state
            .lock()
            .unwrap()
            .files
            .get_mut("drv_s3")
            .unwrap()
            .item
            .content_sha256 = None;

        let (_tmp, _roots, _key, storage, _fs, _clk, cache) = make_cache(
            &srv.base_url,
            CacheConfig::default(),
            20 * FREE_DISK_FLOOR_BYTES,
            1000,
        );
        storage.replace_remote_tree(&[item], 1).unwrap();

        assert_eq!(
            cache
                .read_range(
                    "drv_s3",
                    0,
                    100,
                    ReadMode::Online {
                        access_token: "tok"
                    }
                )
                .await
                .unwrap(),
            v1
        );

        // Update on S3 without content_sha256 (write_etag changes from w1 -> w2).
        srv.put_file(
            "drv_s3",
            "",
            "s3.bin",
            "s3.bin",
            "\"w2\"",
            "\"h2\"",
            v2.clone(),
        );
        srv.state
            .lock()
            .unwrap()
            .files
            .get_mut("drv_s3")
            .unwrap()
            .item
            .content_sha256 = None;

        assert_eq!(
            cache
                .read_range(
                    "drv_s3",
                    0,
                    100,
                    ReadMode::Online {
                        access_token: "tok"
                    }
                )
                .await
                .unwrap(),
            v2
        );
    }

    #[tokio::test]
    async fn concurrent_handles_with_same_size_edit_never_mix_versions_or_poison_cache() {
        let srv = MockDriveServer::start().await;
        let len = (CACHE_BLOCK_SIZE as usize) * 2;
        let v_a = patterned_bytes(len, 11);
        let v_b = patterned_bytes(len, 77);
        let item_a = srv.put_file(
            "drv_same",
            "",
            "same.bin",
            "same.bin",
            "\"w-a\"",
            "\"h-a\"",
            v_a.clone(),
        );

        let (_tmp, _roots, _key, storage, _fs, _clk, cache) = make_cache(
            &srv.base_url,
            CacheConfig::default(),
            20 * FREE_DISK_FLOOR_BYTES,
            1000,
        );
        storage.replace_remote_tree(&[item_a], 1).unwrap();

        // Handle 1 opens version A and reads block 0.
        let mut h1 = cache
            .open_file(
                "drv_same",
                ReadMode::Online {
                    access_token: "tok",
                },
            )
            .await
            .unwrap();
        let h1_b0 = cache
            .read_opened_range(
                &mut h1,
                0,
                CACHE_BLOCK_SIZE as usize,
                ReadMode::Online {
                    access_token: "tok",
                },
            )
            .await
            .unwrap();
        assert_eq!(h1_b0, v_a[..CACHE_BLOCK_SIZE as usize]);

        // Server moves to SAME-SIZE version B; Handle 2 opens B (invalidating A) and caches B's block 1.
        srv.put_file(
            "drv_same",
            "",
            "same.bin",
            "same.bin",
            "\"w-b\"",
            "\"h-b\"",
            v_b.clone(),
        );
        let mut h2 = cache
            .open_file(
                "drv_same",
                ReadMode::Online {
                    access_token: "tok",
                },
            )
            .await
            .unwrap();
        let h2_b1 = cache
            .read_opened_range(
                &mut h2,
                CACHE_BLOCK_SIZE,
                CACHE_BLOCK_SIZE as usize,
                ReadMode::Online {
                    access_token: "tok",
                },
            )
            .await
            .unwrap();
        assert_eq!(h2_b1, v_b[CACHE_BLOCK_SIZE as usize..]);

        // Handle 1 (still on A) tries to read block 1: MUST NOT get a cache hit on B's block 1
        // while staying labeled as A! It misses cache, sends If-Match "h-a", gets 412, and
        // updates h1 cleanly to version B!
        let h1_b1 = cache
            .read_opened_range(
                &mut h1,
                CACHE_BLOCK_SIZE,
                CACHE_BLOCK_SIZE as usize,
                ReadMode::Online {
                    access_token: "tok",
                },
            )
            .await
            .unwrap();
        assert_eq!(h1_b1, v_b[CACHE_BLOCK_SIZE as usize..]);
        assert_eq!(h1.write_etag.as_deref(), Some("\"w-b\""));

        // Late store after invalidation: simulate an in-flight download of A finishing AFTER
        // invalidation -> try_store_auto_cache_block MUST skip storing A's block!
        let stale_gen = cache.invalidation_seq.load(Ordering::SeqCst);
        cache.invalidate_auto_cache_item("drv_same").unwrap();
        let stale_handle = OpenedFile {
            item_id: "drv_same".to_string(),
            size_bytes: len as u64,
            write_etag: Some("\"w-a\"".to_string()),
            content_sha256: Some(sha256_hex(&v_a)),
            modified_at: None,
            http_etag: Some("\"h-a\"".to_string()),
            source: OpenedFileSource::AutoCache,
            offline_fd: None,
        };
        let stored = cache
            .try_store_auto_cache_block(
                &stale_handle,
                0,
                &v_a[..CACHE_BLOCK_SIZE as usize],
                stale_gen,
            )
            .unwrap();
        assert!(
            !stored,
            "late stale block store after invalidation must be skipped"
        );
        assert!(cache.cached_block_indices("drv_same").unwrap().is_empty());
    }

    #[tokio::test]
    async fn sync_now_isolates_per_item_404_and_pinned_offline_fd_survives_free_up_space() {
        let srv = MockDriveServer::start().await;
        let f_gone = srv.put_file(
            "drv_gone",
            "",
            "a-gone.md",
            "a-gone.md",
            "\"wg\"",
            "\"hg\"",
            b"gone".to_vec(),
        );
        let f_ok = srv.put_file(
            "drv_ok",
            "",
            "b-ok.md",
            "b-ok.md",
            "\"wo\"",
            "\"ho\"",
            b"survives-offline".to_vec(),
        );

        let (_tmp, _roots, _key, storage, _fs, _clk, cache) = make_cache(
            &srv.base_url,
            CacheConfig::default(),
            20 * FREE_DISK_FLOOR_BYTES,
            1000,
        );
        storage.replace_remote_tree(&[f_gone, f_ok], 1).unwrap();
        cache.mark_available_offline("drv_gone").unwrap();
        cache.mark_available_offline("drv_ok").unwrap();

        // Remove drv_gone on server right before sync_now -> 404 on drv_gone must NOT stop drv_ok!
        srv.state.lock().unwrap().files.remove("drv_gone");
        let rep = cache.sync_now("tok", None).await.unwrap();
        assert!(rep.pruned_ids.contains(&"drv_gone".to_string()));
        assert!(rep.downloaded_ids.contains(&"drv_ok".to_string()));
        assert!(storage.get_remote_item("drv_gone").unwrap().is_none());

        // Open drv_ok offline, then immediately Free Up Space on drv_ok:
        // pinned OS file descriptor MUST keep serving the original bytes cleanly!
        let mut opened = cache.open_file("drv_ok", ReadMode::Offline).await.unwrap();
        cache.free_up_space_item("drv_ok").unwrap();
        assert!(!cache.has_offline_bytes("drv_ok").unwrap());
        let bytes = cache
            .read_opened_range(&mut opened, 0, 100, ReadMode::Offline)
            .await
            .unwrap();
        assert_eq!(bytes, b"survives-offline");
    }

    #[tokio::test]
    async fn disk_floor_enforced_immediately_within_15m_window_and_cache_write_error_does_not_fail_read(
    ) {
        struct FailingFsStats;
        impl FilesystemStats for FailingFsStats {
            fn available_bytes(&self, _path: &Path) -> Result<u64> {
                Err(DriveError::Io {
                    path: std::path::PathBuf::from("/"),
                    source: std::io::Error::other("simulated statvfs failure"),
                })
            }
        }

        let srv = MockDriveServer::start().await;
        let data = patterned_bytes(CACHE_BLOCK_SIZE as usize, 5);
        let item = srv.put_file(
            "drv_fl",
            "",
            "fl.bin",
            "fl.bin",
            "\"w1\"",
            "\"h1\"",
            data.clone(),
        );

        let (_tmp, _roots, _key, storage, fs_stats, _clk, cache) = make_cache(
            &srv.base_url,
            CacheConfig::default(),
            20 * FREE_DISK_FLOOR_BYTES,
            1000,
        );
        storage
            .replace_remote_tree(std::slice::from_ref(&item), 1)
            .unwrap();

        // Drop free disk below 1 GiB WITHOUT advancing the 15-minute clock!
        fs_stats.set(500 * 1024 * 1024);
        let got = cache
            .read_range(
                "drv_fl",
                0,
                64,
                ReadMode::Online {
                    access_token: "tok",
                },
            )
            .await
            .unwrap();
        assert_eq!(got, data[..64]);
        assert_eq!(
            cache.auto_cache_bytes().unwrap(),
            0,
            "1 GiB disk floor must pause caching immediately even inside the 15m cap window"
        );

        // Even if statvfs fails on block write, online read still succeeds with downloaded bytes!
        let tmp2 = tempfile::tempdir().unwrap();
        let roots2 =
            StorageRoots::from_xdg_dirs(tmp2.path().join("cache"), tmp2.path().join("data"));
        let url2 = InstanceUrl::parse(&srv.base_url).unwrap();
        let key2 = AccountKey::new(url2.clone(), "usr_fail").unwrap();
        let storage2 = Arc::new(AccountStorage::open(&roots2, &key2).unwrap());
        storage2.replace_remote_tree(&[item], 1).unwrap();
        // Start with working stats so startup succeeds, then swap to failing during read via a toggle.
        struct ToggleFsStats(std::sync::atomic::AtomicBool);
        impl FilesystemStats for ToggleFsStats {
            fn available_bytes(&self, path: &Path) -> Result<u64> {
                if self.0.load(Ordering::SeqCst) {
                    FailingFsStats.available_bytes(path)
                } else {
                    Ok(20 * FREE_DISK_FLOOR_BYTES)
                }
            }
        }
        let toggle = Arc::new(ToggleFsStats(std::sync::atomic::AtomicBool::new(false)));
        let cache2 = ContentCache::with_providers(
            DriveHttpClient::new(DriveClientConfig::new(url2)).unwrap(),
            storage2,
            CacheConfig::default(),
            toggle.clone(),
            Arc::new(MockClock::new(1000)),
        )
        .unwrap();
        toggle.0.store(true, Ordering::SeqCst);
        let got2 = cache2
            .read_range(
                "drv_fl",
                0,
                64,
                ReadMode::Online {
                    access_token: "tok",
                },
            )
            .await
            .unwrap();
        assert_eq!(got2, data[..64]);
        assert_eq!(cache2.auto_cache_bytes().unwrap(), 0);
    }

    #[tokio::test]
    async fn folder_item_state_tracks_non_ignored_children_and_ignored_files_stay_online_only() {
        let srv = MockDriveServer::start().await;
        let folder = RemoteDriveItem {
            id: "fld_proj".to_string(),
            parent_id: String::new(),
            name: "Proj".to_string(),
            kind: "folder".to_string(),
            size_bytes: 0,
            modified_at: None,
            path: "Proj".to_string(),
            mime_type: None,
            write_etag: None,
            content_sha256: None,
            last_modified_device_name: None,
            last_modified_source: None,
            starred: false,
            hidden: false,
        };
        let doc = srv.put_file(
            "drv_doc",
            "fld_proj",
            "doc.md",
            "Proj/doc.md",
            "\"wd\"",
            "\"hd\"",
            b"hello".to_vec(),
        );
        let junk = srv.put_file(
            "drv_ds",
            "fld_proj",
            ".DS_Store",
            "Proj/.DS_Store",
            "\"wj\"",
            "\"hj\"",
            b"junk".to_vec(),
        );

        let (_tmp, _roots, _key, storage, _fs, _clk, cache) = make_cache(
            &srv.base_url,
            CacheConfig::default(),
            20 * FREE_DISK_FLOOR_BYTES,
            1000,
        );
        storage
            .replace_remote_tree(&[folder, doc, junk], 1)
            .unwrap();

        cache.mark_available_offline("fld_proj").unwrap();
        // Before sync: folder is AvailableOfflinePending, ignored .DS_Store is OnlineOnly!
        assert_eq!(
            cache.item_state("fld_proj").unwrap(),
            ItemHydrationState::AvailableOfflinePending
        );
        assert_eq!(
            cache.item_state("drv_ds").unwrap(),
            ItemHydrationState::OnlineOnly
        );

        // Opening ignored .DS_Store online must NOT materialize it into durable offline/!
        let _ = cache
            .read_range(
                "drv_ds",
                0,
                10,
                ReadMode::Online {
                    access_token: "tok",
                },
            )
            .await
            .unwrap();
        assert!(!cache.has_offline_bytes("drv_ds").unwrap());

        // After sync_now: doc.md is synced -> folder transitions cleanly to AvailableOffline!
        cache.sync_now("tok", None).await.unwrap();
        assert_eq!(
            cache.item_state("fld_proj").unwrap(),
            ItemHydrationState::AvailableOffline
        );
    }
}

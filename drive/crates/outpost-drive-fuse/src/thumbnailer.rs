//! Proactive XDG thumbnail pre-population and full-cmdline cold large-file
//! thumbnailer guard for Linux FUSE3 mounts (Ticket #1294 / ADR-0039).
//!
//! Responsibilities:
//! - On `readdir` of folders containing `online_only` media files, proactively fetch
//!   `/api/v1/drive/items/{id}/thumbnail` in a bounded background pool (deduplicated
//!   per `(item_id, rel_path, mtime, size)`) and atomically write FreeDesktop-compliant
//!   PNGs into `$XDG_CACHE_HOME/thumbnails/{normal,large}/<md5(file://...)>.png`
//!   (`0700` dirs / `0600` files) with plain uncompressed `tEXt` chunks
//!   (`Thumb::URI`, `Thumb::MTime`, `Thumb::Size`).
//! - On `read` past block 0 (`>= 256 KiB`) of an `online_only` file `> 10 MiB` by a
//!   full-cmdline-matched thumbnailer, wait up to 2 seconds (on an injectable clock)
//!   for the server thumbnail; if not ready, atomically write a file-type fallback
//!   icon PNG into `$XDG_CACHE_HOME/thumbnails/{normal,large}/` while keeping the real
//!   server fetch running so it atomically replaces the fallback PNG when it arrives,
//!   and return `EIO` — **never** returning fake file bytes.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::fs::{self, OpenOptions};
use std::future::Future;
use std::io::{self, Write};
use std::path::{Component, Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use outpost_drive_core::content::{ContentCache, ItemHydrationState, CACHE_BLOCK_SIZE};
use outpost_drive_core::http::{DriveHttpClient, ThumbnailFetchResponse};
use outpost_drive_core::offline::parse_rfc3339_unix_secs;
use outpost_drive_core::storage::RemoteDriveItem;
use outpost_drive_core::DriveError;
use tokio::runtime::Handle;
use tokio::sync::{oneshot, Notify, Semaphore};

use crate::cmdline::{is_thumbnailer_cmdline, ProcessCmdlineReader};
use crate::error::{FuseError, Result};
use crate::hooks::{AccessProvider, AccessState, ReadGuard, ReadGuardContext, ReadGuardDecision};
use crate::png::{
    md5_hex, parse_png_summary, render_fallback_icon_png, server_thumbnail_to_xdg_png,
    FallbackIconCategory, ThumbnailMetadata, THUMB_TEXT_MTIME, THUMB_TEXT_SIZE, THUMB_TEXT_URI,
};

/// Files strictly larger than 10 MiB are protected from cold deep thumbnailer reads.
pub const LARGE_FILE_THUMBNAIL_GUARD_THRESHOLD: u64 = 10 * 1024 * 1024;

/// Default maximum wait for a cold server thumbnail before writing a fallback icon PNG
/// and returning `EIO` to the thumbnailer's in-flight FUSE read.
pub const DEFAULT_COLD_THUMBNAIL_WAIT: Duration = Duration::from_secs(2);

/// Default maximum number of concurrent background `/thumbnail` HTTP requests.
pub const DEFAULT_MAX_CONCURRENT_THUMBNAIL_FETCHES: usize = 4;

/// Default maximum number of cached completed/failed job states retained in memory.
pub const DEFAULT_MAX_TRACKED_JOBS: usize = 1024;

/// POSIX `EIO` error code returned to guarded thumbnailer reads (zero fake bytes).
pub const THUMBNAIL_GUARD_ERRNO_EIO: i32 = 5;

/// Converts an absolute POSIX path to a canonical FreeDesktop `file://` URI using
/// GLib's `g_filename_to_uri` percent-encoding rules (uppercase `%XX` hex, spaces
/// encoded as `%20`, e.g. `file:///home/alice/Outpost%20Drive/photo.jpg`).
pub fn file_uri_for_path(abs_path: &Path) -> Result<String> {
    if !abs_path.is_absolute() {
        return Err(FuseError::InvalidConfig {
            detail: format!(
                "thumbnail file URI requires an absolute path: {}",
                abs_path.display()
            ),
        });
    }

    let normalized = normalize_absolute_path(abs_path)?;
    let bytes = path_bytes(&normalized);

    let mut uri = String::with_capacity("file://".len() + bytes.len() + 16);
    uri.push_str("file://");
    for &b in bytes {
        if is_glib_uri_path_unencoded(b) {
            uri.push(char::from(b));
        } else {
            use std::fmt::Write as _;
            let _ = write!(&mut uri, "%{b:02X}");
        }
    }
    Ok(uri)
}

/// Computes the 32-char lowercase hex MD5 filename stem for a canonical `file://` URI.
pub fn thumbnail_hash_for_uri(uri: &str) -> String {
    md5_hex(uri.as_bytes())
}

fn is_glib_uri_path_unencoded(b: u8) -> bool {
    matches!(
        b,
        b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'/'
            | b'-'
            | b'.'
            | b'_'
            | b'~'
            | b'!'
            | b'$'
            | b'&'
            | b'\''
            | b'('
            | b')'
            | b'*'
            | b'+'
            | b','
            | b':'
            | b'='
            | b'@'
    )
}

fn normalize_absolute_path(path: &Path) -> Result<PathBuf> {
    let mut normalized = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::RootDir => normalized.push("/"),
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            Component::Normal(seg) => normalized.push(seg),
            Component::Prefix(_) => {
                return Err(FuseError::InvalidConfig {
                    detail: format!("unsupported path prefix in {}", path.display()),
                });
            }
        }
    }
    Ok(normalized)
}

#[cfg(unix)]
fn path_bytes(path: &Path) -> &[u8] {
    use std::os::unix::ffi::OsStrExt;
    path.as_os_str().as_bytes()
}

#[cfg(not(unix))]
fn path_bytes(path: &Path) -> &[u8] {
    path.to_str().map(str::as_bytes).unwrap_or(&[])
}

/// FreeDesktop Thumbnail Managing Standard disk cache rooted at `$XDG_CACHE_HOME/thumbnails/`.
#[derive(Debug, Clone)]
pub struct XdgThumbnailCache {
    thumbnails_root: PathBuf,
}

impl XdgThumbnailCache {
    /// Creates an [`XdgThumbnailCache`] under `<xdg_cache_home>/thumbnails`.
    pub fn new(xdg_cache_home: impl Into<PathBuf>) -> Self {
        Self {
            thumbnails_root: xdg_cache_home.into().join("thumbnails"),
        }
    }

    /// Resolves `$XDG_CACHE_HOME` (falling back to `$HOME/.cache`) per the XDG spec.
    pub fn from_xdg_env() -> Result<Self> {
        let home = std::env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from);
        let xdg_cache = std::env::var_os("XDG_CACHE_HOME");
        Self::from_env_values(xdg_cache.as_deref(), home.as_deref())
    }

    /// Deterministic helper resolving `XDG_CACHE_HOME` from explicit values.
    pub fn from_env_values(xdg_cache_home: Option<&OsStr>, home: Option<&Path>) -> Result<Self> {
        if let Some(raw) = xdg_cache_home {
            let p = Path::new(raw);
            if !raw.is_empty() && p.is_absolute() {
                return Ok(Self::new(p));
            }
        }
        let home = home.filter(|p| p.is_absolute()).ok_or_else(|| {
            FuseError::InvalidConfig {
                detail:
                    "cannot resolve XDG_CACHE_HOME: neither absolute XDG_CACHE_HOME nor absolute HOME is set"
                        .to_string(),
            }
        })?;
        Ok(Self::new(home.join(".cache")))
    }

    /// Returns `$XDG_CACHE_HOME/thumbnails/normal`.
    pub fn normal_dir(&self) -> PathBuf {
        self.thumbnails_root.join("normal")
    }

    /// Returns `$XDG_CACHE_HOME/thumbnails/large`.
    pub fn large_dir(&self) -> PathBuf {
        self.thumbnails_root.join("large")
    }

    /// Returns `$XDG_CACHE_HOME/thumbnails/normal/<md5(uri)>.png`.
    pub fn normal_path(&self, uri: &str) -> PathBuf {
        self.normal_dir()
            .join(format!("{}.png", thumbnail_hash_for_uri(uri)))
    }

    /// Returns `$XDG_CACHE_HOME/thumbnails/large/<md5(uri)>.png`.
    pub fn large_path(&self, uri: &str) -> PathBuf {
        self.large_dir()
            .join(format!("{}.png", thumbnail_hash_for_uri(uri)))
    }

    /// Atomically writes `png_bytes` to both `normal/<md5>.png` and `large/<md5>.png`
    /// with `0700` directories and `0600` files per the FreeDesktop Thumbnail Managing Standard.
    pub fn write_atomic_both(&self, uri: &str, png_bytes: &[u8]) -> Result<(PathBuf, PathBuf)> {
        ensure_dir_0700(&self.thumbnails_root)?;
        let normal_dir = self.normal_dir();
        let large_dir = self.large_dir();
        ensure_dir_0700(&normal_dir)?;
        ensure_dir_0700(&large_dir)?;

        let filename = format!("{}.png", thumbnail_hash_for_uri(uri));
        let normal_dest = normal_dir.join(&filename);
        let large_dest = large_dir.join(&filename);

        write_atomic_file_0600(&normal_dir, &normal_dest, png_bytes)?;
        write_atomic_file_0600(&large_dir, &large_dest, png_bytes)?;
        Ok((normal_dest, large_dest))
    }

    /// Returns `true` when both `normal/<md5>.png` and `large/<md5>.png` exist, are valid
    /// PNGs with zero compressed `Thumb::*` chunks, and match `meta`'s `Thumb::URI`,
    /// `Thumb::MTime`, and `Thumb::Size`.
    pub fn has_valid_cached_thumbnail(&self, meta: &ThumbnailMetadata) -> bool {
        let normal = self.normal_path(&meta.uri);
        let large = self.large_path(&meta.uri);
        png_matches_metadata(&normal, meta) && png_matches_metadata(&large, meta)
    }
}

fn png_matches_metadata(path: &Path, meta: &ThumbnailMetadata) -> bool {
    let Ok(bytes) = fs::read(path) else {
        return false;
    };
    let Ok(summary) = parse_png_summary(&bytes) else {
        return false;
    };
    if summary.has_compressed_thumb_chunks {
        return false;
    }
    let mtime_str = meta.mtime_secs.to_string();
    let size_str = meta.size_bytes.to_string();
    summary.text_chunks.get(THUMB_TEXT_URI).map(String::as_str) == Some(meta.uri.as_str())
        && summary
            .text_chunks
            .get(THUMB_TEXT_MTIME)
            .map(String::as_str)
            == Some(mtime_str.as_str())
        && summary.text_chunks.get(THUMB_TEXT_SIZE).map(String::as_str) == Some(size_str.as_str())
}

fn ensure_dir_0700(dir: &Path) -> Result<()> {
    fs::create_dir_all(dir).map_err(|source| FuseError::Io {
        path: dir.to_path_buf(),
        source,
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(|source| {
            FuseError::Io {
                path: dir.to_path_buf(),
                source,
            }
        })?;
    }
    Ok(())
}

fn write_atomic_file_0600(dir: &Path, dest: &Path, bytes: &[u8]) -> Result<()> {
    let tmp_path = dir.join(format!(".outpost-thumb-{}.tmp", uuid::Uuid::new_v4()));
    let write_res = (|| -> io::Result<()> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp_path)?;
        file.write_all(bytes)?;
        file.flush()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        Ok(())
    })();
    if let Err(source) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(FuseError::Io {
            path: tmp_path,
            source,
        });
    }
    if let Err(source) = fs::rename(&tmp_path, dest) {
        let _ = fs::remove_file(&tmp_path);
        return Err(FuseError::Io {
            path: dest.to_path_buf(),
            source,
        });
    }
    Ok(())
}

/// Returns `true` when `item` is an Outpost thumbnail-capable media file (images other
/// than SVG, videos, or PDFs) with positive byte size.
pub fn is_thumbnail_eligible_item(item: &RemoteDriveItem) -> bool {
    if item.kind != "file" || item.size_bytes <= 0 {
        return false;
    }
    if let Some(mime) = item.mime_type.as_deref().map(str::trim) {
        let lower = mime.to_ascii_lowercase();
        if lower == "image/svg+xml" {
            return false;
        }
        if lower.starts_with("image/") || lower.starts_with("video/") || lower == "application/pdf"
        {
            return true;
        }
    }
    let ext = item
        .name
        .rsplit('.')
        .next()
        .filter(|_| item.name.contains('.'))
        .map(|e| e.to_ascii_lowercase());
    matches!(
        ext.as_deref(),
        Some(
            "png"
                | "jpg"
                | "jpeg"
                | "gif"
                | "webp"
                | "avif"
                | "bmp"
                | "tif"
                | "tiff"
                | "heic"
                | "heif"
                | "dng"
                | "cr2"
                | "cr3"
                | "nef"
                | "arw"
                | "pdf"
                | "mp4"
                | "m4v"
                | "mov"
                | "webm"
                | "mkv"
                | "avi"
                | "ogv"
        )
    )
}

/// Returns `true` when a read `(offset, len)` touches any byte at or past `block_zero_limit`
/// (default `256 KiB` = `CACHE_BLOCK_SIZE`).
pub fn is_past_block_zero(offset: u64, len: u32, block_zero_limit: u64) -> bool {
    offset >= block_zero_limit || offset.saturating_add(u64::from(len)) > block_zero_limit
}

/// Injectable thumbnail fetcher wrapping `GET /api/v1/drive/items/{id}/thumbnail`.
pub trait ThumbnailFetcher: Send + Sync {
    fn fetch_thumbnail<'a>(
        &'a self,
        item_id: &'a str,
        show_hidden: bool,
    ) -> Pin<Box<dyn Future<Output = outpost_drive_core::Result<ThumbnailFetchResponse>> + Send + 'a>>;
}

/// Production [`ThumbnailFetcher`] backed by [`DriveHttpClient`] + [`AccessProvider`].
#[derive(Clone)]
pub struct HttpThumbnailFetcher {
    client: DriveHttpClient,
    access_provider: Arc<dyn AccessProvider>,
}

impl HttpThumbnailFetcher {
    pub fn new(client: DriveHttpClient, access_provider: Arc<dyn AccessProvider>) -> Self {
        Self {
            client,
            access_provider,
        }
    }
}

impl ThumbnailFetcher for HttpThumbnailFetcher {
    fn fetch_thumbnail<'a>(
        &'a self,
        item_id: &'a str,
        show_hidden: bool,
    ) -> Pin<Box<dyn Future<Output = outpost_drive_core::Result<ThumbnailFetchResponse>> + Send + 'a>>
    {
        Box::pin(async move {
            let token = match self.access_provider.current_access() {
                AccessState::Online { access_token } => access_token,
                AccessState::Offline => {
                    return Err(DriveError::OfflineContentUnavailable {
                        item_id: item_id.to_string(),
                    });
                }
            };
            self.client
                .fetch_item_thumbnail(&token, item_id, show_hidden, None)
                .await
        })
    }
}

/// Injectable clock abstraction so the 2-second cold thumbnailer wait and `202` retry
/// delays execute deterministically in tests with zero wall-clock sleeps.
pub trait GuardClock: Send + Sync {
    fn sleep(&self, duration: Duration) -> Pin<Box<dyn Future<Output = ()> + Send>>;
}

/// Production [`GuardClock`] backed by `tokio::time::sleep`.
#[derive(Debug, Default, Clone, Copy)]
pub struct TokioGuardClock;

impl GuardClock for TokioGuardClock {
    fn sleep(&self, duration: Duration) -> Pin<Box<dyn Future<Output = ()> + Send>> {
        Box::pin(tokio::time::sleep(duration))
    }
}

struct ManualClockState {
    now: Duration,
    waiters: Vec<(Duration, oneshot::Sender<()>)>,
}

/// Deterministic controllable [`GuardClock`] for unit and live-FUSE tests (zero wall-clock sleeps).
pub struct ManualGuardClock {
    state: Mutex<ManualClockState>,
    waiter_added: Notify,
}

impl Default for ManualGuardClock {
    fn default() -> Self {
        Self::new()
    }
}

impl ManualGuardClock {
    /// Creates a new manual clock at virtual time `0`.
    pub fn new() -> Self {
        Self {
            state: Mutex::new(ManualClockState {
                now: Duration::ZERO,
                waiters: Vec::new(),
            }),
            waiter_added: Notify::new(),
        }
    }

    /// Returns the number of currently pending sleep waiters.
    pub fn pending_waiters(&self) -> usize {
        self.state
            .lock()
            .map(|mut s| {
                s.waiters.retain(|(_, tx)| !tx.is_closed());
                s.waiters.len()
            })
            .unwrap_or(0)
    }

    /// Waits deterministically (zero polling sleeps!) until at least `count` callers
    /// have registered a `sleep(...)` future on this clock.
    pub async fn wait_until_waiters(&self, count: usize) {
        loop {
            let notified = self.waiter_added.notified();
            if self.pending_waiters() >= count {
                return;
            }
            notified.await;
        }
    }

    /// Advances virtual time by `delta` and immediately wakes every waiter whose
    /// deadline is `<= now`.
    pub fn advance(&self, delta: Duration) {
        let ready: Vec<oneshot::Sender<()>> = {
            let Ok(mut state) = self.state.lock() else {
                return;
            };
            state.now = state.now.saturating_add(delta);
            let now = state.now;
            let mut due = Vec::new();
            let mut keep = Vec::new();
            for (wake_at, tx) in state.waiters.drain(..) {
                if tx.is_closed() {
                    continue;
                }
                if wake_at <= now {
                    due.push(tx);
                } else {
                    keep.push((wake_at, tx));
                }
            }
            state.waiters = keep;
            due
        };
        for tx in ready {
            let _ = tx.send(());
        }
    }
}

impl GuardClock for ManualGuardClock {
    fn sleep(&self, duration: Duration) -> Pin<Box<dyn Future<Output = ()> + Send>> {
        if duration.is_zero() {
            return Box::pin(async {});
        }
        let (tx, rx) = oneshot::channel();
        if let Ok(mut state) = self.state.lock() {
            let wake_at = state.now.saturating_add(duration);
            state.waiters.push((wake_at, tx));
        }
        self.waiter_added.notify_waiters();
        Box::pin(async move {
            let _ = rx.await;
        })
    }
}

/// Configuration for [`ThumbnailReadGuard`].
#[derive(Debug, Clone)]
pub struct ThumbnailGuardConfig {
    /// Absolute path of the mounted FUSE directory (used to construct canonical `file://` URIs).
    pub mountpoint: PathBuf,
    /// `$XDG_CACHE_HOME` directory (thumbnails written under `<xdg_cache_home>/thumbnails/{normal,large}/`).
    pub xdg_cache_home: PathBuf,
    /// Bounded concurrency limit for background `/thumbnail` HTTP fetches.
    pub max_concurrent_fetches: usize,
    /// Maximum number of completed/failed job state entries kept in memory before pruning.
    pub max_tracked_jobs: usize,
    /// Files strictly larger than this size trigger the cold thumbnailer guard past block 0.
    pub large_file_threshold_bytes: u64,
    /// Reads touching bytes at or past this offset count as "past block 0".
    pub block_zero_limit_bytes: u64,
    /// Maximum wait for an in-flight server thumbnail before writing a fallback icon PNG
    /// and returning `EIO` to the thumbnailer.
    pub cold_wait_timeout: Duration,
    /// Maximum retries when the server responds `202 Accepted` or `503 Service Unavailable`.
    pub max_pending_retries: usize,
}

impl ThumbnailGuardConfig {
    /// Creates a production default configuration for `mountpoint` and `xdg_cache_home`.
    pub fn new(mountpoint: impl Into<PathBuf>, xdg_cache_home: impl Into<PathBuf>) -> Self {
        Self {
            mountpoint: mountpoint.into(),
            xdg_cache_home: xdg_cache_home.into(),
            max_concurrent_fetches: DEFAULT_MAX_CONCURRENT_THUMBNAIL_FETCHES,
            max_tracked_jobs: DEFAULT_MAX_TRACKED_JOBS,
            large_file_threshold_bytes: LARGE_FILE_THUMBNAIL_GUARD_THRESHOLD,
            block_zero_limit_bytes: CACHE_BLOCK_SIZE,
            cold_wait_timeout: DEFAULT_COLD_THUMBNAIL_WAIT,
            max_pending_retries: 4,
        }
    }
}

/// Deduplication key per item version and mount path (so renames, edits, or size changes
/// produce fresh XDG thumbnails).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ThumbnailVersionKey {
    pub item_id: String,
    pub rel_path: String,
    pub mtime_secs: i64,
    pub size_bytes: u64,
}

/// Observable lifecycle state of one thumbnail pre-population job.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThumbnailJobState {
    /// Background server thumbnail fetch is running; no PNG written yet.
    Pending,
    /// Background server thumbnail fetch is still running; fallback icon PNG was written
    /// after the 2-second wait and will be atomically replaced when the real PNG arrives.
    FallbackWritten,
    /// Real server thumbnail PNG has been atomically written to `normal/` and `large/`.
    RealReady,
    /// Server reported the file cannot be thumbnailed (`415`/`413`) or returned an
    /// unsupported format for this version.
    Unsupported,
    /// Transient fetch failure (offline/network/5xx); eligible for retry later.
    Failed,
}

impl ThumbnailJobState {
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::RealReady | Self::Unsupported | Self::Failed)
    }
}

struct ThumbnailJob {
    /// Serializes fallback icon writes against real server thumbnail writes for the same
    /// key so a fallback icon PNG can NEVER overwrite a real server thumbnail.
    disk_write_lock: Mutex<()>,
    state: Mutex<ThumbnailJobState>,
    settled: Notify,
}

impl ThumbnailJob {
    fn new_pending() -> Self {
        Self {
            disk_write_lock: Mutex::new(()),
            state: Mutex::new(ThumbnailJobState::Pending),
            settled: Notify::new(),
        }
    }

    fn current_state(&self) -> ThumbnailJobState {
        self.state
            .lock()
            .map(|g| *g)
            .unwrap_or(ThumbnailJobState::Failed)
    }
}

/// Production [`ReadGuard`] combining:
/// 1. Bounded, deduplicated proactive XDG thumbnail pre-population on `readdir`, and
/// 2. Full-cmdline (`/proc/<pid>/cmdline`) cold large-file thumbnailer protection with
///    2-second wait, fallback icon PNG + atomic real-thumbnail upgrade, and `EIO` denial
///    (zero fake bytes ever returned).
pub struct ThumbnailReadGuard {
    config: ThumbnailGuardConfig,
    cache: XdgThumbnailCache,
    content_cache: Arc<ContentCache>,
    fetcher: Arc<dyn ThumbnailFetcher>,
    cmdline_reader: Arc<dyn ProcessCmdlineReader>,
    clock: Arc<dyn GuardClock>,
    runtime_handle: Handle,
    fetch_semaphore: Arc<Semaphore>,
    jobs: Arc<Mutex<HashMap<ThumbnailVersionKey, Arc<ThumbnailJob>>>>,
}

impl ThumbnailReadGuard {
    /// Constructs a [`ThumbnailReadGuard`] with explicit injectable dependencies.
    pub fn new(
        config: ThumbnailGuardConfig,
        content_cache: Arc<ContentCache>,
        fetcher: Arc<dyn ThumbnailFetcher>,
        cmdline_reader: Arc<dyn ProcessCmdlineReader>,
        clock: Arc<dyn GuardClock>,
        runtime_handle: Handle,
    ) -> Self {
        let concurrency = config.max_concurrent_fetches.max(1);
        let cache = XdgThumbnailCache::new(&config.xdg_cache_home);
        Self {
            config,
            cache,
            content_cache,
            fetcher,
            cmdline_reader,
            clock,
            runtime_handle,
            fetch_semaphore: Arc::new(Semaphore::new(concurrency)),
            jobs: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Returns the underlying [`XdgThumbnailCache`].
    pub fn xdg_cache(&self) -> &XdgThumbnailCache {
        &self.cache
    }

    /// Computes the canonical `file://` URI for a Drive-relative path on this mount.
    pub fn uri_for_rel_path(&self, rel_path: &str) -> Result<String> {
        let trimmed = rel_path.trim_matches('/');
        let abs = if trimmed.is_empty() {
            self.config.mountpoint.clone()
        } else {
            self.config.mountpoint.join(trimmed)
        };
        file_uri_for_path(&abs)
    }

    /// Returns the current tracked state for `item_id` (most recent version key), if any.
    pub fn job_state_for_item(&self, item_id: &str) -> Option<ThumbnailJobState> {
        let jobs = self.jobs.lock().ok()?;
        jobs.iter()
            .find(|(k, _)| k.item_id == item_id)
            .map(|(_, job)| job.current_state())
    }

    /// Event-driven helper (zero polling sleeps!) that awaits settlement (`RealReady`,
    /// `Unsupported`, or `Failed`) of a tracked thumbnail job for `item_id`.
    pub async fn wait_for_item_settled(&self, item_id: &str) -> Option<ThumbnailJobState> {
        let job = {
            let jobs = self.jobs.lock().ok()?;
            jobs.iter()
                .find(|(k, _)| k.item_id == item_id)
                .map(|(_, j)| Arc::clone(j))
        }?;
        loop {
            let notified = job.settled.notified();
            let st = job.current_state();
            if st.is_terminal() {
                return Some(st);
            }
            notified.await;
        }
    }

    fn ensure_job_started(
        &self,
        key: ThumbnailVersionKey,
        meta: ThumbnailMetadata,
        show_hidden: bool,
    ) -> Arc<ThumbnailJob> {
        let job = {
            let Ok(mut jobs) = self.jobs.lock() else {
                return Arc::new(ThumbnailJob::new_pending());
            };
            if let Some(existing) = jobs.get(&key) {
                let st = existing.current_state();
                if st != ThumbnailJobState::Failed {
                    return Arc::clone(existing);
                }
            }
            // Bound in-memory tracking map without ever dropping in-flight jobs.
            if jobs.len() >= self.config.max_tracked_jobs {
                jobs.retain(|_, j| !j.current_state().is_terminal());
            }
            let fresh = Arc::new(ThumbnailJob::new_pending());
            jobs.insert(key.clone(), Arc::clone(&fresh));
            fresh
        };

        let fetcher = Arc::clone(&self.fetcher);
        let clock = Arc::clone(&self.clock);
        let cache = self.cache.clone();
        let semaphore = Arc::clone(&self.fetch_semaphore);
        let job_bg = Arc::clone(&job);
        let max_retries = self.config.max_pending_retries;

        self.runtime_handle.spawn(async move {
            run_thumbnail_fetch_job(
                key,
                meta,
                show_hidden,
                fetcher,
                clock,
                cache,
                semaphore,
                job_bg,
                max_retries,
            )
            .await;
        });

        job
    }

    fn write_fallback_if_not_real(
        &self,
        job: &ThumbnailJob,
        category: FallbackIconCategory,
        meta: &ThumbnailMetadata,
    ) {
        let Ok(_disk_guard) = job.disk_write_lock.lock() else {
            return;
        };
        let current = job.current_state();
        if matches!(
            current,
            ThumbnailJobState::RealReady | ThumbnailJobState::FallbackWritten
        ) {
            return;
        }
        if let Ok(fallback_png) = render_fallback_icon_png(category, meta) {
            if self
                .cache
                .write_atomic_both(&meta.uri, &fallback_png)
                .is_ok()
            {
                if let Ok(mut st) = job.state.lock() {
                    if *st == ThumbnailJobState::Pending {
                        *st = ThumbnailJobState::FallbackWritten;
                    }
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_thumbnail_fetch_job(
    key: ThumbnailVersionKey,
    meta: ThumbnailMetadata,
    show_hidden: bool,
    fetcher: Arc<dyn ThumbnailFetcher>,
    clock: Arc<dyn GuardClock>,
    cache: XdgThumbnailCache,
    semaphore: Arc<Semaphore>,
    job: Arc<ThumbnailJob>,
    max_pending_retries: usize,
) {
    let mut attempt = 0usize;
    loop {
        let Ok(permit) = semaphore.clone().acquire_owned().await else {
            finish_job_without_real(&job, ThumbnailJobState::Failed);
            return;
        };

        let fetch_res = fetcher.fetch_thumbnail(&key.item_id, show_hidden).await;
        drop(permit);

        match fetch_res {
            Ok(ThumbnailFetchResponse::Ready {
                bytes, media_type, ..
            }) => match server_thumbnail_to_xdg_png(&bytes, &media_type, &meta) {
                Ok(xdg_png) => {
                    let write_ok = {
                        let Ok(_disk_guard) = job.disk_write_lock.lock() else {
                            finish_job_without_real(&job, ThumbnailJobState::Failed);
                            return;
                        };
                        let res = cache.write_atomic_both(&meta.uri, &xdg_png);
                        if res.is_ok() {
                            if let Ok(mut st) = job.state.lock() {
                                *st = ThumbnailJobState::RealReady;
                            }
                        }
                        res.is_ok()
                    };
                    if !write_ok {
                        finish_job_without_real(&job, ThumbnailJobState::Failed);
                    } else {
                        job.settled.notify_waiters();
                    }
                    return;
                }
                Err(_) => {
                    finish_job_without_real(&job, ThumbnailJobState::Unsupported);
                    return;
                }
            },
            Ok(ThumbnailFetchResponse::Pending { retry_after }) => {
                if attempt >= max_pending_retries {
                    finish_job_without_real(&job, ThumbnailJobState::Failed);
                    return;
                }
                attempt += 1;
                clock.sleep(retry_after).await;
            }
            Ok(ThumbnailFetchResponse::Unsupported) => {
                finish_job_without_real(&job, ThumbnailJobState::Unsupported);
                return;
            }
            Err(_) => {
                finish_job_without_real(&job, ThumbnailJobState::Failed);
                return;
            }
        }
    }
}

fn finish_job_without_real(job: &ThumbnailJob, terminal: ThumbnailJobState) {
    if let Ok(mut st) = job.state.lock() {
        if *st != ThumbnailJobState::RealReady {
            *st = terminal;
        }
    }
    job.settled.notify_waiters();
}

impl ReadGuard for ThumbnailReadGuard {
    fn check_read<'a>(
        &'a self,
        ctx: ReadGuardContext<'a>,
    ) -> Pin<Box<dyn Future<Output = ReadGuardDecision> + Send + 'a>> {
        Box::pin(async move {
            // Only guard unmaterialized cloud-only files.
            if !matches!(
                ctx.hydration_state,
                ItemHydrationState::OnlineOnly | ItemHydrationState::AvailableOfflinePending
            ) {
                return ReadGuardDecision::Allow;
            }

            // Only guard files strictly larger than 10 MiB.
            if ctx.size_bytes <= self.config.large_file_threshold_bytes {
                return ReadGuardDecision::Allow;
            }

            // Identify thumbnailer readers strictly by full /proc/<pid>/cmdline.
            let Some(argv) = self.cmdline_reader.read_cmdline(ctx.pid) else {
                return ReadGuardDecision::Allow;
            };
            if !is_thumbnailer_cmdline(&argv) {
                return ReadGuardDecision::Allow;
            }

            let Ok(uri) = self.uri_for_rel_path(ctx.rel_path) else {
                return ReadGuardDecision::Allow;
            };
            let meta = ThumbnailMetadata {
                uri,
                mtime_secs: ctx.modified_at_secs,
                size_bytes: ctx.size_bytes,
            };
            let key = ThumbnailVersionKey {
                item_id: ctx.item_id.to_string(),
                rel_path: ctx.rel_path.trim_matches('/').to_string(),
                mtime_secs: ctx.modified_at_secs,
                size_bytes: ctx.size_bytes,
            };

            // Reads strictly inside block 0 (first 256 KiB) are allowed so MIME sniffers
            // and header parsers work, while opportunistically warming the thumbnail.
            if !is_past_block_zero(ctx.offset, ctx.len, self.config.block_zero_limit_bytes) {
                if !self.cache.has_valid_cached_thumbnail(&meta) {
                    let _ = self.ensure_job_started(key, meta, ctx.hidden);
                }
                return ReadGuardDecision::Allow;
            }

            // Past block 0 on a > 10 MiB online_only file from a matched thumbnailer:
            // NEVER return fake file bytes and NEVER hydrate the large file!
            let existing_job = self
                .jobs
                .lock()
                .ok()
                .and_then(|jobs| jobs.get(&key).cloned());
            if let Some(ref job) = existing_job {
                if job.current_state() == ThumbnailJobState::RealReady {
                    return ReadGuardDecision::Deny(THUMBNAIL_GUARD_ERRNO_EIO);
                }
            } else if self.cache.has_valid_cached_thumbnail(&meta) {
                // Valid thumbnail already persisted on disk from an earlier session.
                return ReadGuardDecision::Deny(THUMBNAIL_GUARD_ERRNO_EIO);
            }

            let job = self.ensure_job_started(key, meta.clone(), ctx.hidden);

            // Register waiter BEFORE inspecting state to avoid lost-wakeup races.
            let settled_fut = job.settled.notified();
            tokio::pin!(settled_fut);

            let state_before_wait = job.current_state();
            if state_before_wait == ThumbnailJobState::Pending {
                let timeout_fut = self.clock.sleep(self.config.cold_wait_timeout);
                tokio::pin!(timeout_fut);
                tokio::select! {
                    biased;
                    () = &mut settled_fut => {}
                    () = &mut timeout_fut => {}
                }
            }

            // If real thumbnail did not arrive within the 2-second wait, atomically write a
            // plain file-type icon PNG (which the still-running background fetch will
            // atomically replace once the real server thumbnail arrives) and return EIO!
            if job.current_state() != ThumbnailJobState::RealReady {
                let category = FallbackIconCategory::from_metadata(ctx.rel_path, ctx.mime_type);
                self.write_fallback_if_not_real(&job, category, &meta);
            }

            ReadGuardDecision::Deny(THUMBNAIL_GUARD_ERRNO_EIO)
        })
    }

    fn on_readdir(&self, folder_rel_path: &str, items: &[RemoteDriveItem]) {
        for item in items {
            if !is_thumbnail_eligible_item(item) {
                continue;
            }
            let hydration = self
                .content_cache
                .item_state(&item.id)
                .unwrap_or(ItemHydrationState::OnlineOnly);
            if !matches!(
                hydration,
                ItemHydrationState::OnlineOnly | ItemHydrationState::AvailableOfflinePending
            ) {
                continue;
            }

            let rel_path = {
                let from_item = item.path.trim_matches('/');
                if !from_item.is_empty() {
                    from_item.to_string()
                } else {
                    let parent = folder_rel_path.trim_matches('/');
                    if parent.is_empty() {
                        item.name.clone()
                    } else {
                        format!("{parent}/{}", item.name)
                    }
                }
            };

            let Ok(uri) = self.uri_for_rel_path(&rel_path) else {
                continue;
            };
            let mtime_secs = item
                .modified_at
                .as_deref()
                .and_then(parse_rfc3339_unix_secs)
                .unwrap_or(0);
            let size_bytes = u64::try_from(item.size_bytes.max(0)).unwrap_or(0);
            let meta = ThumbnailMetadata {
                uri,
                mtime_secs,
                size_bytes,
            };
            if self.cache.has_valid_cached_thumbnail(&meta) {
                continue;
            }

            let key = ThumbnailVersionKey {
                item_id: item.id.clone(),
                rel_path,
                mtime_secs,
                size_bytes,
            };
            let _ = self.ensure_job_started(key, meta, item.hidden);
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use outpost_drive_core::config::{AccountKey, DriveClientConfig, InstanceUrl};
    use outpost_drive_core::content::CacheConfig;
    use outpost_drive_core::storage::{AccountStorage, StorageRoots};

    use crate::png::encode_rgba_png;

    struct MapCmdlineReader {
        entries: Mutex<HashMap<u32, Vec<String>>>,
    }

    impl MapCmdlineReader {
        fn new() -> Self {
            Self {
                entries: Mutex::new(HashMap::new()),
            }
        }

        fn set(&self, pid: u32, argv: &[&str]) {
            self.entries
                .lock()
                .unwrap()
                .insert(pid, argv.iter().map(|s| (*s).to_string()).collect());
        }
    }

    impl ProcessCmdlineReader for MapCmdlineReader {
        fn read_cmdline(&self, pid: u32) -> Option<Vec<String>> {
            self.entries.lock().unwrap().get(&pid).cloned()
        }
    }

    struct GatedFetcher {
        png_bytes: Vec<u8>,
        media_type: String,
        calls: AtomicUsize,
        gate: Mutex<Option<oneshot::Receiver<()>>>,
        entered: Notify,
    }

    impl GatedFetcher {
        fn immediate(png_bytes: Vec<u8>) -> Self {
            Self {
                png_bytes,
                media_type: "image/png".to_string(),
                calls: AtomicUsize::new(0),
                gate: Mutex::new(None),
                entered: Notify::new(),
            }
        }

        fn gated(png_bytes: Vec<u8>) -> (Self, oneshot::Sender<()>) {
            let (tx, rx) = oneshot::channel();
            (
                Self {
                    png_bytes,
                    media_type: "image/png".to_string(),
                    calls: AtomicUsize::new(0),
                    gate: Mutex::new(Some(rx)),
                    entered: Notify::new(),
                },
                tx,
            )
        }
    }

    impl ThumbnailFetcher for GatedFetcher {
        fn fetch_thumbnail<'a>(
            &'a self,
            _item_id: &'a str,
            _show_hidden: bool,
        ) -> Pin<
            Box<
                dyn Future<Output = outpost_drive_core::Result<ThumbnailFetchResponse>> + Send + 'a,
            >,
        > {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.entered.notify_waiters();
            let rx = self.gate.lock().unwrap().take();
            let bytes = self.png_bytes.clone();
            let media_type = self.media_type.clone();
            Box::pin(async move {
                if let Some(rx) = rx {
                    let _ = rx.await;
                }
                Ok(ThumbnailFetchResponse::Ready {
                    bytes,
                    media_type,
                    etag: Some("\"thumb-1\"".to_string()),
                })
            })
        }
    }

    fn test_content_cache(dir: &Path) -> Arc<ContentCache> {
        let roots = StorageRoots::from_xdg_dirs(dir.join("core-cache"), dir.join("core-data"));
        let url = InstanceUrl::parse("http://127.0.0.1:9999").unwrap();
        let key = AccountKey::new(url.clone(), "usr_1").unwrap();
        let storage = Arc::new(AccountStorage::open(&roots, &key).unwrap());
        let client = DriveHttpClient::new(DriveClientConfig::new(url)).unwrap();
        Arc::new(ContentCache::new(client, storage, CacheConfig::default()).unwrap())
    }

    fn sample_real_png(r: u8, g: u8, b: u8) -> Vec<u8> {
        let meta = ThumbnailMetadata {
            uri: "file:///unused".to_string(),
            mtime_secs: 0,
            size_bytes: 0,
        };
        let mut rgba = Vec::with_capacity(4 * 4 * 4);
        for _ in 0..16 {
            rgba.extend_from_slice(&[r, g, b, 255]);
        }
        encode_rgba_png(4, 4, &rgba, &meta).unwrap()
    }

    #[test]
    fn file_uri_matches_glib_filename_to_uri_encoding() {
        assert_eq!(
            file_uri_for_path(Path::new("/home/alice/Outpost Drive/Photos/a b.jpg")).unwrap(),
            "file:///home/alice/Outpost%20Drive/Photos/a%20b.jpg"
        );
        assert_eq!(
            file_uri_for_path(Path::new(
                "/home/alice/Outpost Drive/dir/file#1?q=2&x=3%20+()[]@:!$',;.png"
            ))
            .unwrap(),
            "file:///home/alice/Outpost%20Drive/dir/file%231%3Fq=2&x=3%2520+()%5B%5D@:!$',%3B.png"
        );
        assert_eq!(
            file_uri_for_path(Path::new("/home/alice/Outpost Drive/café/日本語.png")).unwrap(),
            "file:///home/alice/Outpost%20Drive/caf%C3%A9/%E6%97%A5%E6%9C%AC%E8%AA%9E.png"
        );
    }

    #[tokio::test]
    async fn readdir_prepopulates_xdg_thumbnails_with_0700_0600_and_plain_text_chunks() {
        let tmp = tempfile::tempdir().unwrap();
        let mountpoint = tmp.path().join("Outpost Drive");
        let xdg_cache = tmp.path().join("xdg-cache");
        let content_cache = test_content_cache(tmp.path());
        let fetcher = Arc::new(GatedFetcher::immediate(sample_real_png(12, 34, 56)));
        let cmdlines = Arc::new(MapCmdlineReader::new());
        let clock = Arc::new(ManualGuardClock::new());

        let guard = ThumbnailReadGuard::new(
            ThumbnailGuardConfig::new(&mountpoint, &xdg_cache),
            content_cache,
            fetcher.clone(),
            cmdlines,
            clock,
            Handle::current(),
        );

        let photo = RemoteDriveItem {
            id: "itm_photo".to_string(),
            parent_id: String::new(),
            name: "sunset view.png".to_string(),
            kind: "file".to_string(),
            size_bytes: 500_000,
            modified_at: Some("2026-01-15T12:00:00Z".to_string()),
            path: "Photos/sunset view.png".to_string(),
            mime_type: Some("image/png".to_string()),
            write_etag: None,
            content_sha256: None,
            last_modified_device_name: None,
            last_modified_source: None,
            starred: false,
            hidden: false,
        };
        let note = RemoteDriveItem {
            id: "itm_note".to_string(),
            parent_id: String::new(),
            name: "readme.md".to_string(),
            kind: "file".to_string(),
            size_bytes: 1200,
            modified_at: Some("2026-01-15T12:00:00Z".to_string()),
            path: "Photos/readme.md".to_string(),
            mime_type: Some("text/markdown".to_string()),
            write_etag: None,
            content_sha256: None,
            last_modified_device_name: None,
            last_modified_source: None,
            starred: false,
            hidden: false,
        };

        // Call on_readdir twice to verify deduplication.
        guard.on_readdir("Photos", &[photo.clone(), note.clone()]);
        guard.on_readdir("Photos", &[photo.clone(), note]);

        assert_eq!(
            guard.wait_for_item_settled("itm_photo").await,
            Some(ThumbnailJobState::RealReady)
        );
        assert_eq!(guard.job_state_for_item("itm_note"), None);
        assert_eq!(fetcher.calls.load(Ordering::SeqCst), 1);

        let expected_uri = file_uri_for_path(&mountpoint.join("Photos/sunset view.png")).unwrap();
        assert!(expected_uri.contains("Outpost%20Drive/Photos/sunset%20view.png"));
        let expected_mtime = parse_rfc3339_unix_secs("2026-01-15T12:00:00Z").unwrap();

        for path in [
            guard.xdg_cache().normal_path(&expected_uri),
            guard.xdg_cache().large_path(&expected_uri),
        ] {
            let bytes = fs::read(&path).expect("thumbnail PNG written");
            let summary = parse_png_summary(&bytes).unwrap();
            assert_eq!(summary.width, 4);
            assert_eq!(summary.height, 4);
            assert!(!summary.has_compressed_thumb_chunks);
            assert_eq!(
                summary.text_chunks.get(THUMB_TEXT_URI).map(String::as_str),
                Some(expected_uri.as_str())
            );
            assert_eq!(
                summary
                    .text_chunks
                    .get(THUMB_TEXT_MTIME)
                    .map(String::as_str),
                Some(expected_mtime.to_string().as_str())
            );
            assert_eq!(
                summary.text_chunks.get(THUMB_TEXT_SIZE).map(String::as_str),
                Some("500000")
            );
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let file_mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
                assert_eq!(file_mode, 0o600);
                let dir_mode = fs::metadata(path.parent().unwrap())
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777;
                assert_eq!(dir_mode, 0o700);
            }
        }
    }

    #[tokio::test]
    async fn cold_large_file_thumbnailer_waits_2s_writes_fallback_returns_eio_and_upgrades_atomically(
    ) {
        let tmp = tempfile::tempdir().unwrap();
        let mountpoint = tmp.path().join("Outpost Drive");
        let xdg_cache = tmp.path().join("xdg-cache");
        let content_cache = test_content_cache(tmp.path());
        let (fetcher, release_real_thumb) = GatedFetcher::gated(sample_real_png(200, 10, 20));
        let fetcher = Arc::new(fetcher);
        let cmdlines = Arc::new(MapCmdlineReader::new());
        let clock = Arc::new(ManualGuardClock::new());

        const PID_COPY: u32 = 4001;
        const PID_THUMB: u32 = 4002;
        cmdlines.set(
            PID_COPY,
            &[
                "/usr/lib/kf6/kioworker",
                "/usr/lib/qt6/plugins/kf6/kio/file.so",
                "file",
                "local:/run/user/1000/dolphin.socket",
            ],
        );
        cmdlines.set(
            PID_THUMB,
            &[
                "/usr/lib/kf6/kioworker",
                "/usr/lib/qt6/plugins/kf6/kio/thumbnail.so",
                "thumbnail",
                "local:/run/user/1000/dolphin.socket",
            ],
        );

        let guard = Arc::new(ThumbnailReadGuard::new(
            ThumbnailGuardConfig::new(&mountpoint, &xdg_cache),
            content_cache,
            fetcher.clone(),
            cmdlines,
            clock.clone(),
            Handle::current(),
        ));

        let big_size = 25 * 1024 * 1024; // 25 MiB (> 10 MiB)
        let mtime_secs = 1_735_100_000i64;

        // 1. Ordinary kioworker file.so copy past block 0 -> ALWAYS ALLOWED!
        let copy_decision = guard
            .check_read(ReadGuardContext {
                pid: PID_COPY,
                uid: Some(1000),
                item_id: "itm_big_vid",
                rel_path: "Videos/holiday.mp4",
                size_bytes: big_size,
                offset: CACHE_BLOCK_SIZE,
                len: 4096,
                hydration_state: ItemHydrationState::OnlineOnly,
                mime_type: Some("video/mp4"),
                modified_at_secs: mtime_secs,
                hidden: false,
            })
            .await;
        assert_eq!(copy_decision, ReadGuardDecision::Allow);

        // 2. Thumbnailer kioworker thumbnail.so reading block 0 -> ALLOWED (header sniff).
        let block0_decision = guard
            .check_read(ReadGuardContext {
                pid: PID_THUMB,
                uid: Some(1000),
                item_id: "itm_big_vid",
                rel_path: "Videos/holiday.mp4",
                size_bytes: big_size,
                offset: 0,
                len: 4096,
                hydration_state: ItemHydrationState::OnlineOnly,
                mime_type: Some("video/mp4"),
                modified_at_secs: mtime_secs,
                hidden: false,
            })
            .await;
        assert_eq!(block0_decision, ReadGuardDecision::Allow);

        // 3. Thumbnailer kioworker thumbnail.so reading past block 0 -> waits 2s on controllable clock.
        let guard_for_task = Arc::clone(&guard);
        let read_task = tokio::spawn(async move {
            guard_for_task
                .check_read(ReadGuardContext {
                    pid: PID_THUMB,
                    uid: Some(1000),
                    item_id: "itm_big_vid",
                    rel_path: "Videos/holiday.mp4",
                    size_bytes: big_size,
                    offset: CACHE_BLOCK_SIZE,
                    len: 4096,
                    hydration_state: ItemHydrationState::OnlineOnly,
                    mime_type: Some("video/mp4"),
                    modified_at_secs: mtime_secs,
                    hidden: false,
                })
                .await
        });

        // Deterministically wait until check_read registers its 2-second wait on ManualGuardClock.
        clock.wait_until_waiters(1).await;

        // Advancing 1s must NOT prematurely expire the 2s wait.
        clock.advance(Duration::from_secs(1));
        tokio::task::yield_now().await;
        assert!(!read_task.is_finished());

        // Advancing another 1s hits 2s -> writes fallback PNG and returns EIO!
        clock.advance(Duration::from_secs(1));
        let thumb_decision = read_task.await.unwrap();
        assert_eq!(
            thumb_decision,
            ReadGuardDecision::Deny(THUMBNAIL_GUARD_ERRNO_EIO)
        );
        assert_eq!(
            guard.job_state_for_item("itm_big_vid"),
            Some(ThumbnailJobState::FallbackWritten)
        );

        let uri = file_uri_for_path(&mountpoint.join("Videos/holiday.mp4")).unwrap();
        let normal_path = guard.xdg_cache().normal_path(&uri);
        let large_path = guard.xdg_cache().large_path(&uri);

        let fallback_bytes = fs::read(&normal_path).expect("fallback PNG written to normal/");
        assert_eq!(fallback_bytes, fs::read(&large_path).unwrap());
        let fallback_summary = parse_png_summary(&fallback_bytes).unwrap();
        assert_eq!(fallback_summary.width, 128);
        assert_eq!(fallback_summary.height, 128);
        assert!(!fallback_summary.has_compressed_thumb_chunks);
        assert_eq!(
            fallback_summary
                .text_chunks
                .get(THUMB_TEXT_URI)
                .map(String::as_str),
            Some(uri.as_str())
        );
        assert_eq!(
            fallback_summary
                .text_chunks
                .get(THUMB_TEXT_MTIME)
                .map(String::as_str),
            Some("1735100000")
        );
        assert_eq!(
            fallback_summary
                .text_chunks
                .get(THUMB_TEXT_SIZE)
                .map(String::as_str),
            Some(big_size.to_string().as_str())
        );

        // 4. Release the real server thumbnail -> atomically replaces fallback PNG!
        release_real_thumb.send(()).unwrap();
        assert_eq!(
            guard.wait_for_item_settled("itm_big_vid").await,
            Some(ThumbnailJobState::RealReady)
        );

        let upgraded_normal = fs::read(&normal_path).unwrap();
        let upgraded_large = fs::read(&large_path).unwrap();
        assert_eq!(upgraded_normal, upgraded_large);
        assert_ne!(upgraded_normal, fallback_bytes);
        let real_summary = parse_png_summary(&upgraded_normal).unwrap();
        assert_eq!(real_summary.width, 4);
        assert_eq!(real_summary.height, 4);
        assert!(!real_summary.has_compressed_thumb_chunks);
        assert_eq!(
            real_summary
                .text_chunks
                .get(THUMB_TEXT_URI)
                .map(String::as_str),
            Some(uri.as_str())
        );
        assert_eq!(
            real_summary
                .text_chunks
                .get(THUMB_TEXT_MTIME)
                .map(String::as_str),
            Some("1735100000")
        );
        assert_eq!(
            real_summary
                .text_chunks
                .get(THUMB_TEXT_SIZE)
                .map(String::as_str),
            Some(big_size.to_string().as_str())
        );
    }

    #[tokio::test]
    async fn real_thumbnail_arriving_before_2s_deadline_never_writes_fallback() {
        let tmp = tempfile::tempdir().unwrap();
        let mountpoint = tmp.path().join("Outpost Drive");
        let xdg_cache = tmp.path().join("xdg-cache");
        let content_cache = test_content_cache(tmp.path());
        let (fetcher, release_real_thumb) = GatedFetcher::gated(sample_real_png(10, 200, 30));
        let fetcher = Arc::new(fetcher);
        let cmdlines = Arc::new(MapCmdlineReader::new());
        let clock = Arc::new(ManualGuardClock::new());

        cmdlines.set(5001, &["/usr/bin/ffmpegthumbnailer", "-i", "clip.mp4"]);

        let guard = Arc::new(ThumbnailReadGuard::new(
            ThumbnailGuardConfig::new(&mountpoint, &xdg_cache),
            content_cache,
            fetcher,
            cmdlines,
            clock.clone(),
            Handle::current(),
        ));

        let guard_clone = Arc::clone(&guard);
        let read_task = tokio::spawn(async move {
            guard_clone
                .check_read(ReadGuardContext {
                    pid: 5001,
                    uid: Some(1000),
                    item_id: "itm_fast",
                    rel_path: "fast.mp4",
                    size_bytes: 15 * 1024 * 1024,
                    offset: CACHE_BLOCK_SIZE,
                    len: 4096,
                    hydration_state: ItemHydrationState::OnlineOnly,
                    mime_type: Some("video/mp4"),
                    modified_at_secs: 1_735_200_000,
                    hidden: false,
                })
                .await
        });

        clock.wait_until_waiters(1).await;
        // Real thumbnail finishes BEFORE 2 seconds elapse!
        release_real_thumb.send(()).unwrap();
        let decision = read_task.await.unwrap();
        assert_eq!(decision, ReadGuardDecision::Deny(THUMBNAIL_GUARD_ERRNO_EIO));
        assert_eq!(
            guard.job_state_for_item("itm_fast"),
            Some(ThumbnailJobState::RealReady)
        );

        let uri = file_uri_for_path(&mountpoint.join("fast.mp4")).unwrap();
        let bytes = fs::read(guard.xdg_cache().normal_path(&uri)).unwrap();
        let summary = parse_png_summary(&bytes).unwrap();
        assert_eq!(summary.width, 4);
        assert_eq!(summary.height, 4);
    }
}

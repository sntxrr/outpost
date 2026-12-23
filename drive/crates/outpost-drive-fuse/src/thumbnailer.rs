//! Proactive XDG thumbnail pre-population and full-cmdline cold large-file
//! thumbnailer guard for Linux FUSE3 mounts (Ticket #1294 / ADR-0039).
//!
//! Architecture & invariants:
//! - `on_readdir` returns immediately (zero disk I/O or PNG parsing on the synchronous
//!   FUSE `opendir` reply path) by handing eligible items to a bounded background queue.
//! - A fixed pool of `max_concurrent_fetches` worker tasks processes a two-lane priority
//!   queue where urgent guarded `check_read` fetches preempt background `readdir` items.
//! - Disk writes are serialized **per canonical `file://` URI** with latest-version checks
//!   so an older in-flight fetch can never overwrite a newer version, and a fallback icon
//!   PNG can never overwrite a real server thumbnail.
//! - FreeDesktop Thumbnail Managing Standard sizing is enforced strictly:
//!   `normal/` <= 128 px, `large/` <= 256 px, `0700` dirs / `0600` files, plain
//!   uncompressed `tEXt` chunks (`Thumb::URI`, `Thumb::MTime`, `Thumb::Size`).
//! - Fallback icon PNGs carry an internal `Outpost::ThumbnailFallback=1` `tEXt` marker
//!   so warm cache checks never mistake a fallback icon for a real server thumbnail across
//!   transient failures or daemon restarts, and deleted `~/.cache/thumbnails` files are
//!   detected and regenerated automatically.

use std::collections::{HashMap, VecDeque};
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
use tokio::sync::{mpsc, oneshot, Notify};
use tokio_util::sync::CancellationToken;

use crate::cmdline::{is_thumbnailer_cmdline, ProcessCmdlineReader};
use crate::error::{FuseError, Result};
use crate::hooks::{AccessProvider, AccessState, ReadGuard, ReadGuardContext, ReadGuardDecision};
use crate::png::{
    md5_hex, probe_png_header_metadata, render_fallback_icon_png, server_thumbnail_to_xdg_png_pair,
    FallbackIconCategory, RenderedXdgThumbnails, ThumbnailMetadata, THUMB_TEXT_MTIME,
    THUMB_TEXT_SIZE, THUMB_TEXT_URI,
};

/// Files strictly larger than 10 MiB are protected from cold deep thumbnailer reads.
pub const LARGE_FILE_THUMBNAIL_GUARD_THRESHOLD: u64 = 10 * 1024 * 1024;

/// Default maximum wait for a cold server thumbnail before writing a fallback icon PNG
/// and returning `EIO` to the thumbnailer's in-flight FUSE read.
pub const DEFAULT_COLD_THUMBNAIL_WAIT: Duration = Duration::from_secs(2);

/// Default maximum number of concurrent background `/thumbnail` HTTP requests.
pub const DEFAULT_MAX_CONCURRENT_THUMBNAIL_FETCHES: usize = 4;

/// Default bounded capacity for background `readdir` pre-population work items.
pub const DEFAULT_MAX_QUEUED_BACKGROUND_FETCHES: usize = 256;

/// Default maximum number of tracked job state entries retained in memory.
pub const DEFAULT_MAX_TRACKED_JOBS: usize = 1024;

/// Default retries when the server responds `202 Accepted` or `503 Service Unavailable`
/// (10 retries comfortably covers the server's 30-second video/PDF generation budget).
pub const DEFAULT_MAX_PENDING_RETRIES: usize = 10;

/// Default cooldown before retrying a transiently `Failed` thumbnail fetch on `readdir`.
pub const DEFAULT_FAILED_RETRY_COOLDOWN: Duration = Duration::from_secs(30);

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

    /// Cheap `stat(2)` check verifying both `normal/<md5>.png` and `large/<md5>.png`
    /// currently exist on disk (detects user cache clearing).
    pub fn files_exist(&self, uri: &str) -> bool {
        self.normal_path(uri).is_file() && self.large_path(uri).is_file()
    }

    /// Atomically writes `png_bytes` to both `normal/<md5>.png` and `large/<md5>.png`
    /// with `0700` directories and `0600` files.
    pub fn write_atomic_both(&self, uri: &str, png_bytes: &[u8]) -> Result<(PathBuf, PathBuf)> {
        self.write_atomic_pair(
            uri,
            &RenderedXdgThumbnails {
                normal_png: png_bytes.to_vec(),
                large_png: png_bytes.to_vec(),
            },
        )
    }

    /// Atomically writes spec-sized `normal` (<= 128 px) and `large` (<= 256 px) PNGs
    /// with `0700` directories and `0600` files per the FreeDesktop Thumbnail Managing Standard.
    pub fn write_atomic_pair(
        &self,
        uri: &str,
        pair: &RenderedXdgThumbnails,
    ) -> Result<(PathBuf, PathBuf)> {
        ensure_dir_0700(&self.thumbnails_root)?;
        let normal_dir = self.normal_dir();
        let large_dir = self.large_dir();
        ensure_dir_0700(&normal_dir)?;
        ensure_dir_0700(&large_dir)?;

        let filename = format!("{}.png", thumbnail_hash_for_uri(uri));
        let normal_dest = normal_dir.join(&filename);
        let large_dest = large_dir.join(&filename);

        write_atomic_file_0600(&normal_dir, &normal_dest, &pair.normal_png)?;
        write_atomic_file_0600(&large_dir, &large_dest, &pair.large_png)?;
        Ok((normal_dest, large_dest))
    }

    /// Fast header-only check returning `true` when both `normal/<md5>.png` and
    /// `large/<md5>.png` exist, are valid **non-fallback** PNGs with zero compressed
    /// `Thumb::*` chunks, and match `meta`'s `Thumb::URI`, `Thumb::MTime`, and `Thumb::Size`.
    pub fn has_valid_cached_thumbnail(&self, meta: &ThumbnailMetadata) -> bool {
        let normal = self.normal_path(&meta.uri);
        let large = self.large_path(&meta.uri);
        png_header_matches_real_metadata(&normal, meta)
            && png_header_matches_real_metadata(&large, meta)
    }
}

fn png_header_matches_real_metadata(path: &Path, meta: &ThumbnailMetadata) -> bool {
    let Ok(summary) = probe_png_header_metadata(path) else {
        return false;
    };
    if summary.has_compressed_thumb_chunks || summary.is_fallback_icon() {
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
    if let Some(raw_mime) = item.mime_type.as_deref() {
        let mime = raw_mime
            .split(';')
            .next()
            .unwrap_or(raw_mime)
            .trim()
            .to_ascii_lowercase();
        if mime == "image/svg+xml" {
            return false;
        }
        if mime.starts_with("image/") || mime.starts_with("video/") || mime == "application/pdf" {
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

/// Injectable clock abstraction so the 2-second cold thumbnailer wait, `202` retry
/// delays, and failed-job retry cooldowns execute deterministically in tests with zero
/// wall-clock sleeps.
pub trait GuardClock: Send + Sync {
    fn now(&self) -> Duration;
    fn sleep(&self, duration: Duration) -> Pin<Box<dyn Future<Output = ()> + Send>>;
}

/// Production [`GuardClock`] backed by a monotonic process origin and `tokio::time::sleep`.
#[derive(Debug)]
pub struct TokioGuardClock {
    origin: std::time::Instant,
}

impl Default for TokioGuardClock {
    fn default() -> Self {
        Self::new()
    }
}

impl TokioGuardClock {
    pub fn new() -> Self {
        Self {
            origin: std::time::Instant::now(),
        }
    }
}

impl GuardClock for TokioGuardClock {
    fn now(&self) -> Duration {
        self.origin.elapsed()
    }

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
    fn now(&self) -> Duration {
        self.state.lock().map(|s| s.now).unwrap_or(Duration::ZERO)
    }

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
    /// Fixed worker pool size for concurrent `/thumbnail` HTTP requests.
    pub max_concurrent_fetches: usize,
    /// Bounded queue capacity for background `readdir` pre-population items.
    pub max_queued_background_fetches: usize,
    /// Maximum number of tracked job state entries kept in memory before pruning.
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
    /// Minimum cooldown before a transiently `Failed` job is retried by background `readdir`.
    pub failed_retry_cooldown: Duration,
}

impl ThumbnailGuardConfig {
    /// Creates a production default configuration for `mountpoint` and `xdg_cache_home`.
    pub fn new(mountpoint: impl Into<PathBuf>, xdg_cache_home: impl Into<PathBuf>) -> Self {
        Self {
            mountpoint: mountpoint.into(),
            xdg_cache_home: xdg_cache_home.into(),
            max_concurrent_fetches: DEFAULT_MAX_CONCURRENT_THUMBNAIL_FETCHES,
            max_queued_background_fetches: DEFAULT_MAX_QUEUED_BACKGROUND_FETCHES,
            max_tracked_jobs: DEFAULT_MAX_TRACKED_JOBS,
            large_file_threshold_bytes: LARGE_FILE_THUMBNAIL_GUARD_THRESHOLD,
            block_zero_limit_bytes: CACHE_BLOCK_SIZE,
            cold_wait_timeout: DEFAULT_COLD_THUMBNAIL_WAIT,
            max_pending_retries: DEFAULT_MAX_PENDING_RETRIES,
            failed_retry_cooldown: DEFAULT_FAILED_RETRY_COOLDOWN,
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
    /// Transient fetch failure (offline/network/5xx); eligible for retry after cooldown.
    Failed,
}

impl ThumbnailJobState {
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::RealReady | Self::Unsupported | Self::Failed)
    }
}

struct JobStatusInner {
    state: ThumbnailJobState,
    fallback_written: bool,
    failed_at: Option<Duration>,
}

struct ThumbnailJob {
    status: Mutex<JobStatusInner>,
    settled: Notify,
}

impl ThumbnailJob {
    fn new_pending() -> Self {
        Self {
            status: Mutex::new(JobStatusInner {
                state: ThumbnailJobState::Pending,
                fallback_written: false,
                failed_at: None,
            }),
            settled: Notify::new(),
        }
    }

    fn current_state(&self) -> ThumbnailJobState {
        self.status
            .lock()
            .map(|g| g.state)
            .unwrap_or(ThumbnailJobState::Failed)
    }

    fn fallback_already_written(&self) -> bool {
        self.status
            .lock()
            .map(|g| g.fallback_written)
            .unwrap_or(false)
    }

    fn failed_at(&self) -> Option<Duration> {
        self.status.lock().ok().and_then(|g| g.failed_at)
    }
}

/// Per-URI disk write serialization + latest-version gate so:
/// 1. A fallback PNG can never overwrite a real server PNG, and
/// 2. An older in-flight version's fetch can never overwrite a newer version's thumbnail.
struct UriWriteGate {
    write_lock: Mutex<()>,
    latest_key: Mutex<Option<ThumbnailVersionKey>>,
}

impl UriWriteGate {
    fn new(key: ThumbnailVersionKey) -> Self {
        Self {
            write_lock: Mutex::new(()),
            latest_key: Mutex::new(Some(key)),
        }
    }

    fn mark_latest(&self, key: &ThumbnailVersionKey) {
        if let Ok(mut latest) = self.latest_key.lock() {
            *latest = Some(key.clone());
        }
    }

    fn is_latest(&self, key: &ThumbnailVersionKey) -> bool {
        self.latest_key
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|cur| cur == key))
            .unwrap_or(false)
    }
}

struct FetchWork {
    key: ThumbnailVersionKey,
    meta: ThumbnailMetadata,
    show_hidden: bool,
    job: Arc<ThumbnailJob>,
    uri_gate: Arc<UriWriteGate>,
}

struct WorkQueueInner {
    urgent: VecDeque<FetchWork>,
    background: VecDeque<FetchWork>,
}

struct PriorityFetchQueue {
    inner: Mutex<WorkQueueInner>,
    notify: Notify,
    max_background: usize,
}

impl PriorityFetchQueue {
    fn new(max_background: usize) -> Self {
        Self {
            inner: Mutex::new(WorkQueueInner {
                urgent: VecDeque::new(),
                background: VecDeque::new(),
            }),
            notify: Notify::new(),
            max_background: max_background.max(1),
        }
    }

    fn push_urgent(&self, work: FetchWork) {
        if let Ok(mut q) = self.inner.lock() {
            // Remove any duplicate pending background copy so it runs once at urgent priority.
            q.background.retain(|w| w.key != work.key);
            if !q.urgent.iter().any(|w| w.key == work.key) {
                q.urgent.push_back(work);
                self.notify.notify_one();
            }
        }
    }

    /// Promotes an existing background-queued item to urgent priority if present.
    fn promote_to_urgent(&self, key: &ThumbnailVersionKey) {
        if let Ok(mut q) = self.inner.lock() {
            if let Some(pos) = q.background.iter().position(|w| &w.key == key) {
                if let Some(item) = q.background.remove(pos) {
                    q.urgent.push_back(item);
                    self.notify.notify_one();
                }
            }
        }
    }

    /// Attempts to enqueue a background `readdir` fetch; returns `false` if the bounded
    /// background queue is full (never blocking the caller or spawning unbounded tasks).
    fn try_push_background(&self, work: FetchWork) -> bool {
        let Ok(mut q) = self.inner.lock() else {
            return false;
        };
        if q.urgent.iter().any(|w| w.key == work.key)
            || q.background.iter().any(|w| w.key == work.key)
        {
            return true;
        }
        if q.background.len() >= self.max_background {
            return false;
        }
        q.background.push_back(work);
        self.notify.notify_one();
        true
    }

    async fn pop(&self, shutdown: &CancellationToken) -> Option<FetchWork> {
        loop {
            let notified = self.notify.notified();
            {
                if let Ok(mut q) = self.inner.lock() {
                    if let Some(work) = q.urgent.pop_front() {
                        return Some(work);
                    }
                    if let Some(work) = q.background.pop_front() {
                        return Some(work);
                    }
                }
            }
            tokio::select! {
                biased;
                () = shutdown.cancelled() => return None,
                () = notified => {}
            }
        }
    }
}

struct ReaddirBatch {
    folder_rel_path: String,
    items: Vec<RemoteDriveItem>,
}

struct GuardShared {
    config: ThumbnailGuardConfig,
    cache: XdgThumbnailCache,
    content_cache: Arc<ContentCache>,
    clock: Arc<dyn GuardClock>,
    queue: Arc<PriorityFetchQueue>,
    jobs: Mutex<HashMap<ThumbnailVersionKey, Arc<ThumbnailJob>>>,
    uri_gates: Mutex<HashMap<String, Arc<UriWriteGate>>>,
    jobs_changed: Notify,
}

impl GuardShared {
    fn uri_for_rel_path(&self, rel_path: &str) -> Result<String> {
        let trimmed = rel_path.trim_matches('/');
        let abs = if trimmed.is_empty() {
            self.config.mountpoint.clone()
        } else {
            self.config.mountpoint.join(trimmed)
        };
        file_uri_for_path(&abs)
    }

    fn get_or_create_uri_gate(&self, uri: &str, key: &ThumbnailVersionKey) -> Arc<UriWriteGate> {
        let Ok(mut gates) = self.uri_gates.lock() else {
            return Arc::new(UriWriteGate::new(key.clone()));
        };
        if let Some(existing) = gates.get(uri) {
            existing.mark_latest(key);
            return Arc::clone(existing);
        }
        if gates.len() >= self.config.max_tracked_jobs.saturating_mul(2) {
            gates.retain(|_, g| Arc::strong_count(g) > 1);
        }
        let fresh = Arc::new(UriWriteGate::new(key.clone()));
        gates.insert(uri.to_string(), Arc::clone(&fresh));
        fresh
    }

    fn prune_jobs_locked(&self, jobs: &mut HashMap<ThumbnailVersionKey, Arc<ThumbnailJob>>) {
        if jobs.len() < self.config.max_tracked_jobs {
            return;
        }
        // First evict transient Failed and RealReady entries while preserving active jobs
        // and Unsupported negative-cache entries so unsupported files don't re-spam server.
        jobs.retain(|_, j| {
            matches!(
                j.current_state(),
                ThumbnailJobState::Pending
                    | ThumbnailJobState::FallbackWritten
                    | ThumbnailJobState::Unsupported
            )
        });
        if jobs.len() >= self.config.max_tracked_jobs {
            jobs.retain(|_, j| {
                matches!(
                    j.current_state(),
                    ThumbnailJobState::Pending | ThumbnailJobState::FallbackWritten
                )
            });
        }
    }

    /// Ensures a fetch job is tracked and queued for `(key, meta)`.
    ///
    /// - If `urgent == true`, enqueues into (or promotes to) the urgent worker lane and
    ///   bypasses failed-job retry cooldown.
    /// - If `urgent == false` (background `readdir`), honors failed-job retry cooldown and
    ///   drops cleanly if the bounded background queue is full.
    fn ensure_job_queued(
        &self,
        key: ThumbnailVersionKey,
        meta: ThumbnailMetadata,
        show_hidden: bool,
        urgent: bool,
    ) -> Option<Arc<ThumbnailJob>> {
        let uri_gate = self.get_or_create_uri_gate(&meta.uri, &key);
        let now = self.clock.now();

        let (job, should_enqueue) = {
            let Ok(mut jobs) = self.jobs.lock() else {
                return None;
            };
            if let Some(existing) = jobs.get(&key) {
                let st = existing.current_state();
                match st {
                    ThumbnailJobState::Pending | ThumbnailJobState::FallbackWritten => {
                        if urgent {
                            self.queue.promote_to_urgent(&key);
                        }
                        return Some(Arc::clone(existing));
                    }
                    ThumbnailJobState::RealReady => {
                        // M2: verify cached PNGs still exist on disk (user may have cleared cache).
                        if self.cache.files_exist(&meta.uri) {
                            return Some(Arc::clone(existing));
                        }
                        // Cache files were deleted -> recreate job below.
                    }
                    ThumbnailJobState::Unsupported => {
                        return Some(Arc::clone(existing));
                    }
                    ThumbnailJobState::Failed => {
                        if !urgent {
                            if let Some(failed_at) = existing.failed_at() {
                                if now.saturating_sub(failed_at) < self.config.failed_retry_cooldown
                                {
                                    return Some(Arc::clone(existing));
                                }
                            }
                        }
                    }
                }
            }

            self.prune_jobs_locked(&mut jobs);
            let fresh = Arc::new(ThumbnailJob::new_pending());
            jobs.insert(key.clone(), Arc::clone(&fresh));
            (fresh, true)
        };

        if should_enqueue {
            let work = FetchWork {
                key: key.clone(),
                meta,
                show_hidden,
                job: Arc::clone(&job),
                uri_gate,
            };
            if urgent {
                self.queue.push_urgent(work);
                self.jobs_changed.notify_waiters();
                return Some(job);
            }
            if !self.queue.try_push_background(work) {
                // Bounded background queue is full: remove the untracked pending placeholder
                // so a subsequent `readdir` or urgent `check_read` can enqueue it cleanly.
                if let Ok(mut jobs) = self.jobs.lock() {
                    if jobs.get(&key).is_some_and(|j| Arc::ptr_eq(j, &job)) {
                        jobs.remove(&key);
                    }
                }
                return None;
            }
            self.jobs_changed.notify_waiters();
        }
        Some(job)
    }

    fn process_readdir_batch(&self, batch: ReaddirBatch) {
        for item in &batch.items {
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
                    let parent = batch.folder_rel_path.trim_matches('/');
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
                uri: uri.clone(),
                mtime_secs,
                size_bytes,
            };
            let key = ThumbnailVersionKey {
                item_id: item.id.clone(),
                rel_path,
                mtime_secs,
                size_bytes,
            };

            // H2 fast path: inspect in-memory job map FIRST before any PNG header disk I/O!
            if let Ok(jobs) = self.jobs.lock() {
                if let Some(existing) = jobs.get(&key) {
                    match existing.current_state() {
                        ThumbnailJobState::Pending
                        | ThumbnailJobState::FallbackWritten
                        | ThumbnailJobState::Unsupported => continue,
                        ThumbnailJobState::RealReady => {
                            if self.cache.files_exist(&uri) {
                                continue;
                            }
                        }
                        ThumbnailJobState::Failed => {
                            if let Some(failed_at) = existing.failed_at() {
                                if self.clock.now().saturating_sub(failed_at)
                                    < self.config.failed_retry_cooldown
                                {
                                    continue;
                                }
                            }
                        }
                    }
                }
            }

            // Fast header-only disk probe (stops at IDAT, rejects fallback icons!).
            if self.cache.has_valid_cached_thumbnail(&meta) {
                let _ = self.get_or_create_uri_gate(&meta.uri, &key);
                if let Ok(mut jobs) = self.jobs.lock() {
                    self.prune_jobs_locked(&mut jobs);
                    let ready = Arc::new(ThumbnailJob {
                        status: Mutex::new(JobStatusInner {
                            state: ThumbnailJobState::RealReady,
                            fallback_written: false,
                            failed_at: None,
                        }),
                        settled: Notify::new(),
                    });
                    jobs.insert(key, ready);
                }
                self.jobs_changed.notify_waiters();
                continue;
            }

            let _ = self.ensure_job_queued(key, meta, item.hidden, false);
        }
    }

    fn write_fallback_if_needed(
        &self,
        key: &ThumbnailVersionKey,
        job: &ThumbnailJob,
        uri_gate: &UriWriteGate,
        category: FallbackIconCategory,
        meta: &ThumbnailMetadata,
    ) {
        let Ok(_disk_guard) = uri_gate.write_lock.lock() else {
            return;
        };
        if !uri_gate.is_latest(key) {
            return;
        }
        if job.current_state() == ThumbnailJobState::RealReady {
            return;
        }
        // L7: avoid redrawing & rewriting the fallback icon on repeated deep reads if already on disk.
        if job.fallback_already_written() && self.cache.files_exist(&meta.uri) {
            return;
        }
        if let Ok(fallback_png) = render_fallback_icon_png(category, meta) {
            if self
                .cache
                .write_atomic_both(&meta.uri, &fallback_png)
                .is_ok()
            {
                if let Ok(mut st) = job.status.lock() {
                    st.fallback_written = true;
                    if st.state == ThumbnailJobState::Pending {
                        st.state = ThumbnailJobState::FallbackWritten;
                    }
                }
            }
        }
    }
}

/// Production [`ReadGuard`] combining:
/// 1. Off-path, bounded, deduplicated proactive XDG thumbnail pre-population on `readdir`, and
/// 2. Full-cmdline (`/proc/<pid>/cmdline`) cold large-file thumbnailer protection with
///    urgent-priority fetching, 2-second wait, fallback icon PNG + atomic real-thumbnail
///    upgrade, and `EIO` denial (zero fake bytes ever returned).
pub struct ThumbnailReadGuard {
    shared: Arc<GuardShared>,
    cmdline_reader: Arc<dyn ProcessCmdlineReader>,
    readdir_tx: mpsc::Sender<ReaddirBatch>,
    shutdown: CancellationToken,
}

impl Drop for ThumbnailReadGuard {
    fn drop(&mut self) {
        self.shutdown.cancel();
    }
}

impl ThumbnailReadGuard {
    /// Constructs a [`ThumbnailReadGuard`] with explicit injectable dependencies and starts
    /// its fixed bounded worker pool + off-path `readdir` dispatcher on `runtime_handle`.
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
        let queue = Arc::new(PriorityFetchQueue::new(
            config.max_queued_background_fetches,
        ));
        let shared = Arc::new(GuardShared {
            config,
            cache,
            content_cache,
            clock: Arc::clone(&clock),
            queue: Arc::clone(&queue),
            jobs: Mutex::new(HashMap::new()),
            uri_gates: Mutex::new(HashMap::new()),
            jobs_changed: Notify::new(),
        });

        let shutdown = CancellationToken::new();

        // Off-path bounded `readdir` dispatcher (so `opendir` never blocks on disk I/O).
        let (readdir_tx, mut readdir_rx) = mpsc::channel::<ReaddirBatch>(64);
        let dispatch_shared = Arc::clone(&shared);
        let dispatch_shutdown = shutdown.clone();
        runtime_handle.spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    () = dispatch_shutdown.cancelled() => break,
                    maybe_batch = readdir_rx.recv() => {
                        let Some(batch) = maybe_batch else { break };
                        dispatch_shared.process_readdir_batch(batch);
                    }
                }
            }
        });

        // Fixed worker pool draining urgent `check_read` fetches before background `readdir` work.
        for _ in 0..concurrency {
            let w_shared = Arc::clone(&shared);
            let w_fetcher = Arc::clone(&fetcher);
            let w_clock = Arc::clone(&clock);
            let w_shutdown = shutdown.clone();
            runtime_handle.spawn(async move {
                while let Some(work) = w_shared.queue.pop(&w_shutdown).await {
                    execute_thumbnail_fetch_work(
                        work,
                        &w_shared,
                        &w_fetcher,
                        &w_clock,
                        &w_shutdown,
                    )
                    .await;
                }
            });
        }

        Self {
            shared,
            cmdline_reader,
            readdir_tx,
            shutdown,
        }
    }

    /// Returns the underlying [`XdgThumbnailCache`].
    pub fn xdg_cache(&self) -> &XdgThumbnailCache {
        &self.shared.cache
    }

    /// Computes the canonical `file://` URI for a Drive-relative path on this mount.
    pub fn uri_for_rel_path(&self, rel_path: &str) -> Result<String> {
        self.shared.uri_for_rel_path(rel_path)
    }

    /// Returns the current tracked state for `item_id` (most recent matching version key), if any.
    pub fn job_state_for_item(&self, item_id: &str) -> Option<ThumbnailJobState> {
        let jobs = self.shared.jobs.lock().ok()?;
        jobs.iter()
            .filter(|(k, _)| k.item_id == item_id)
            .max_by_key(|(k, _)| (k.mtime_secs, k.size_bytes))
            .map(|(_, job)| job.current_state())
    }

    /// Event-driven helper (zero polling sleeps!) that awaits settlement (`RealReady`,
    /// `Unsupported`, or `Failed`) of a tracked thumbnail job for `item_id` (waiting for
    /// off-path `on_readdir` dispatch to register the job if it hasn't yet).
    pub async fn wait_for_item_settled(&self, item_id: &str) -> Option<ThumbnailJobState> {
        // First wait until the job appears in the map (handling async `on_readdir` dispatch).
        let job = loop {
            let added = self.shared.jobs_changed.notified();
            if let Some(found) = self.shared.jobs.lock().ok().and_then(|jobs| {
                jobs.iter()
                    .filter(|(k, _)| k.item_id == item_id)
                    .max_by_key(|(k, _)| (k.mtime_secs, k.size_bytes))
                    .map(|(_, j)| Arc::clone(j))
            }) {
                break found;
            }
            added.await;
        };

        loop {
            let notified = job.settled.notified();
            let st = job.current_state();
            if st.is_terminal() {
                return Some(st);
            }
            notified.await;
        }
    }

    /// Event-driven helper awaiting settlement for a specific [`ThumbnailVersionKey`].
    pub async fn wait_for_key_settled(
        &self,
        key: &ThumbnailVersionKey,
    ) -> Option<ThumbnailJobState> {
        let job = loop {
            let added = self.shared.jobs_changed.notified();
            if let Some(found) = self
                .shared
                .jobs
                .lock()
                .ok()
                .and_then(|jobs| jobs.get(key).cloned())
            {
                break found;
            }
            added.await;
        };
        loop {
            let notified = job.settled.notified();
            let st = job.current_state();
            if st.is_terminal() {
                return Some(st);
            }
            notified.await;
        }
    }
}

async fn execute_thumbnail_fetch_work(
    work: FetchWork,
    shared: &GuardShared,
    fetcher: &Arc<dyn ThumbnailFetcher>,
    clock: &Arc<dyn GuardClock>,
    shutdown: &CancellationToken,
) {
    let mut attempt = 0usize;
    let max_retries = shared.config.max_pending_retries;

    loop {
        if shutdown.is_cancelled() {
            return;
        }
        // Skip obsolete work immediately if a newer version superseded this URI.
        if !work.uri_gate.is_latest(&work.key) {
            finish_job_without_real(&work.job, ThumbnailJobState::Failed, Some(clock.now()));
            return;
        }

        let fetch_res = tokio::select! {
            biased;
            () = shutdown.cancelled() => return,
            res = fetcher.fetch_thumbnail(&work.key.item_id, work.show_hidden) => res,
        };

        match fetch_res {
            Ok(ThumbnailFetchResponse::Ready {
                bytes, media_type, ..
            }) => match server_thumbnail_to_xdg_png_pair(&bytes, &media_type, &work.meta) {
                Ok(pair) => {
                    let write_outcome = {
                        let Ok(_disk_guard) = work.uri_gate.write_lock.lock() else {
                            finish_job_without_real(
                                &work.job,
                                ThumbnailJobState::Failed,
                                Some(clock.now()),
                            );
                            return;
                        };
                        // M3: never overwrite a newer version's thumbnail with an older fetch!
                        if !work.uri_gate.is_latest(&work.key) {
                            Err(true)
                        } else {
                            match shared.cache.write_atomic_pair(&work.meta.uri, &pair) {
                                Ok(_) => {
                                    if let Ok(mut st) = work.job.status.lock() {
                                        st.state = ThumbnailJobState::RealReady;
                                        st.failed_at = None;
                                    }
                                    Ok(())
                                }
                                Err(_) => Err(false),
                            }
                        }
                    };
                    match write_outcome {
                        Ok(()) => work.job.settled.notify_waiters(),
                        Err(_) => finish_job_without_real(
                            &work.job,
                            ThumbnailJobState::Failed,
                            Some(clock.now()),
                        ),
                    }
                    return;
                }
                Err(_) => {
                    finish_job_without_real(&work.job, ThumbnailJobState::Unsupported, None);
                    return;
                }
            },
            Ok(ThumbnailFetchResponse::Pending { retry_after }) => {
                if attempt >= max_retries {
                    finish_job_without_real(
                        &work.job,
                        ThumbnailJobState::Failed,
                        Some(clock.now()),
                    );
                    return;
                }
                attempt += 1;
                tokio::select! {
                    biased;
                    () = shutdown.cancelled() => return,
                    () = clock.sleep(retry_after) => {}
                }
            }
            Ok(ThumbnailFetchResponse::Unsupported) => {
                finish_job_without_real(&work.job, ThumbnailJobState::Unsupported, None);
                return;
            }
            Err(_) => {
                finish_job_without_real(&work.job, ThumbnailJobState::Failed, Some(clock.now()));
                return;
            }
        }
    }
}

fn finish_job_without_real(
    job: &ThumbnailJob,
    terminal: ThumbnailJobState,
    failed_at: Option<Duration>,
) {
    if let Ok(mut st) = job.status.lock() {
        if st.state != ThumbnailJobState::RealReady {
            st.state = terminal;
            st.failed_at = failed_at;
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
            if ctx.size_bytes <= self.shared.config.large_file_threshold_bytes {
                return ReadGuardDecision::Allow;
            }

            // Identify thumbnailer readers strictly by full /proc/<pid>/cmdline.
            let Some(argv) = self.cmdline_reader.read_cmdline(ctx.pid) else {
                return ReadGuardDecision::Allow;
            };
            if !is_thumbnailer_cmdline(&argv) {
                return ReadGuardDecision::Allow;
            }

            let Ok(uri) = self.shared.uri_for_rel_path(ctx.rel_path) else {
                return ReadGuardDecision::Allow;
            };
            let meta = ThumbnailMetadata {
                uri: uri.clone(),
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
            if !is_past_block_zero(
                ctx.offset,
                ctx.len,
                self.shared.config.block_zero_limit_bytes,
            ) {
                if !self.shared.cache.has_valid_cached_thumbnail(&meta) {
                    let _ = self.shared.ensure_job_queued(key, meta, ctx.hidden, false);
                }
                return ReadGuardDecision::Allow;
            }

            // Past block 0 on a > 10 MiB online_only file from a matched thumbnailer:
            // NEVER return fake file bytes and NEVER hydrate the large file!
            let existing_job = self
                .shared
                .jobs
                .lock()
                .ok()
                .and_then(|jobs| jobs.get(&key).cloned());
            if let Some(ref job) = existing_job {
                if job.current_state() == ThumbnailJobState::RealReady
                    && self.shared.cache.files_exist(&uri)
                {
                    return ReadGuardDecision::Deny(THUMBNAIL_GUARD_ERRNO_EIO);
                }
            } else if self.shared.cache.has_valid_cached_thumbnail(&meta) {
                // Valid real (non-fallback) thumbnail already persisted on disk.
                return ReadGuardDecision::Deny(THUMBNAIL_GUARD_ERRNO_EIO);
            }

            let uri_gate = self.shared.get_or_create_uri_gate(&uri, &key);
            let Some(job) =
                self.shared
                    .ensure_job_queued(key.clone(), meta.clone(), ctx.hidden, true)
            else {
                return ReadGuardDecision::Deny(THUMBNAIL_GUARD_ERRNO_EIO);
            };

            // Register waiter BEFORE inspecting state to avoid lost-wakeup races.
            let settled_fut = job.settled.notified();
            tokio::pin!(settled_fut);

            let state_before_wait = job.current_state();
            if state_before_wait == ThumbnailJobState::Pending {
                let timeout_fut = self
                    .shared
                    .clock
                    .sleep(self.shared.config.cold_wait_timeout);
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
                self.shared
                    .write_fallback_if_needed(&key, &job, &uri_gate, category, &meta);
            }

            ReadGuardDecision::Deny(THUMBNAIL_GUARD_ERRNO_EIO)
        })
    }

    fn on_readdir(&self, folder_rel_path: &str, items: &[RemoteDriveItem]) {
        // Filter cheaply in memory and offload ALL disk probes & queueing off the FUSE
        // `opendir` reply path via a bounded non-blocking channel (H2 + M4).
        let eligible: Vec<RemoteDriveItem> = items
            .iter()
            .filter(|item| is_thumbnail_eligible_item(item))
            .cloned()
            .collect();
        if eligible.is_empty() {
            return;
        }
        let _ = self.readdir_tx.try_send(ReaddirBatch {
            folder_rel_path: folder_rel_path.to_string(),
            items: eligible,
        });
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    use outpost_drive_core::config::{AccountKey, DriveClientConfig, InstanceUrl};
    use outpost_drive_core::content::CacheConfig;
    use outpost_drive_core::storage::{AccountStorage, StorageRoots};

    use crate::png::{encode_rgba_png, parse_png_summary};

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
        png_bytes: Mutex<Vec<u8>>,
        media_type: String,
        calls: AtomicUsize,
        fail_next: AtomicBool,
        gate: Mutex<Option<oneshot::Receiver<()>>>,
    }

    impl GatedFetcher {
        fn immediate(png_bytes: Vec<u8>) -> Self {
            Self {
                png_bytes: Mutex::new(png_bytes),
                media_type: "image/png".to_string(),
                calls: AtomicUsize::new(0),
                fail_next: AtomicBool::new(false),
                gate: Mutex::new(None),
            }
        }

        fn gated(png_bytes: Vec<u8>) -> (Self, oneshot::Sender<()>) {
            let (tx, rx) = oneshot::channel();
            (
                Self {
                    png_bytes: Mutex::new(png_bytes),
                    media_type: "image/png".to_string(),
                    calls: AtomicUsize::new(0),
                    fail_next: AtomicBool::new(false),
                    gate: Mutex::new(Some(rx)),
                },
                tx,
            )
        }
    }

    impl ThumbnailFetcher for GatedFetcher {
        fn fetch_thumbnail<'a>(
            &'a self,
            item_id: &'a str,
            _show_hidden: bool,
        ) -> Pin<
            Box<
                dyn Future<Output = outpost_drive_core::Result<ThumbnailFetchResponse>> + Send + 'a,
            >,
        > {
            self.calls.fetch_add(1, Ordering::SeqCst);
            let rx = self.gate.lock().unwrap().take();
            let should_fail = self.fail_next.swap(false, Ordering::SeqCst);
            let bytes = self.png_bytes.lock().unwrap().clone();
            let media_type = self.media_type.clone();
            let item_owned = item_id.to_string();
            Box::pin(async move {
                if let Some(rx) = rx {
                    let _ = rx.await;
                }
                if should_fail {
                    return Err(DriveError::OfflineContentUnavailable {
                        item_id: item_owned,
                    });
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

    fn sample_real_png(width: u32, height: u32, r: u8, g: u8, b: u8) -> Vec<u8> {
        let meta = ThumbnailMetadata {
            uri: "file:///unused".to_string(),
            mtime_secs: 0,
            size_bytes: 0,
        };
        let mut rgba = Vec::with_capacity((width * height * 4) as usize);
        for _ in 0..(width * height) {
            rgba.extend_from_slice(&[r, g, b, 255]);
        }
        encode_rgba_png(width, height, &rgba, &meta).unwrap()
    }

    fn make_remote_item(id: &str, path: &str, size_bytes: i64, mime: &str) -> RemoteDriveItem {
        let name = path.rsplit('/').next().unwrap_or(path).to_string();
        RemoteDriveItem {
            id: id.to_string(),
            parent_id: String::new(),
            name,
            kind: "file".to_string(),
            size_bytes,
            modified_at: Some("2026-01-15T12:00:00Z".to_string()),
            path: path.to_string(),
            mime_type: Some(mime.to_string()),
            write_etag: None,
            content_sha256: None,
            last_modified_device_name: None,
            last_modified_source: None,
            starred: false,
            hidden: false,
        }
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

    #[test]
    fn svg_with_mime_parameters_is_not_thumbnail_eligible() {
        let svg = make_remote_item("itm_svg", "logo.svg", 1024, "image/svg+xml; charset=utf-8");
        assert!(!is_thumbnail_eligible_item(&svg));
        let png = make_remote_item("itm_png", "a.png", 1024, "image/png; version=1");
        assert!(is_thumbnail_eligible_item(&png));
    }

    #[tokio::test]
    async fn readdir_prepopulates_xdg_thumbnails_with_0700_0600_spec_sizes_and_plain_text_chunks() {
        let tmp = tempfile::tempdir().unwrap();
        let mountpoint = tmp.path().join("Outpost Drive");
        let xdg_cache = tmp.path().join("xdg-cache");
        let content_cache = test_content_cache(tmp.path());
        // 400x300 server thumbnail must be scaled down to 128x96 in normal/ and 256x192 in large/!
        let fetcher = Arc::new(GatedFetcher::immediate(sample_real_png(
            400, 300, 12, 34, 56,
        )));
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

        let photo = make_remote_item("itm_photo", "Photos/sunset view.png", 500_000, "image/png");
        let note = make_remote_item("itm_note", "Photos/readme.md", 1200, "text/markdown");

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

        for (path, expected_dims) in [
            (
                guard.xdg_cache().normal_path(&expected_uri),
                (128u32, 96u32),
            ),
            (
                guard.xdg_cache().large_path(&expected_uri),
                (256u32, 192u32),
            ),
        ] {
            let bytes = fs::read(&path).expect("thumbnail PNG written");
            let summary = parse_png_summary(&bytes).unwrap();
            assert_eq!((summary.width, summary.height), expected_dims);
            assert!(!summary.is_fallback_icon());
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
        let (fetcher, release_real_thumb) =
            GatedFetcher::gated(sample_real_png(32, 24, 200, 10, 20));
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

        let big_size = 25 * 1024 * 1024;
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

        clock.wait_until_waiters(1).await;
        clock.advance(Duration::from_secs(1));
        tokio::task::yield_now().await;
        assert!(!read_task.is_finished());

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
        assert_eq!(
            (fallback_summary.width, fallback_summary.height),
            (128, 128)
        );
        assert!(fallback_summary.is_fallback_icon());
        assert!(!fallback_summary.has_compressed_thumb_chunks);
        // H1: fallback PNG must NOT be treated as a valid cached real thumbnail!
        assert!(!guard
            .xdg_cache()
            .has_valid_cached_thumbnail(&ThumbnailMetadata {
                uri: uri.clone(),
                mtime_secs,
                size_bytes: big_size,
            }));

        // 4. Release the real server thumbnail -> atomically replaces fallback PNG!
        release_real_thumb.send(()).unwrap();
        assert_eq!(
            guard.wait_for_item_settled("itm_big_vid").await,
            Some(ThumbnailJobState::RealReady)
        );

        let upgraded_normal = fs::read(&normal_path).unwrap();
        assert_ne!(upgraded_normal, fallback_bytes);
        let real_summary = parse_png_summary(&upgraded_normal).unwrap();
        assert_eq!((real_summary.width, real_summary.height), (32, 24));
        assert!(!real_summary.is_fallback_icon());
        assert!(guard
            .xdg_cache()
            .has_valid_cached_thumbnail(&ThumbnailMetadata {
                uri,
                mtime_secs,
                size_bytes: big_size,
            }));
    }

    #[tokio::test]
    async fn fallback_icon_is_refetched_after_failure_or_restart_and_cleared_cache_regenerates() {
        let tmp = tempfile::tempdir().unwrap();
        let mountpoint = tmp.path().join("Outpost Drive");
        let xdg_cache = tmp.path().join("xdg-cache");
        let content_cache = test_content_cache(tmp.path());
        let cmdlines = Arc::new(MapCmdlineReader::new());
        cmdlines.set(6001, &["/usr/bin/ffmpegthumbnailer", "-i", "slow.mp4"]);

        let clock = Arc::new(ManualGuardClock::new());
        let fetcher = Arc::new(GatedFetcher::immediate(sample_real_png(
            16, 16, 40, 180, 90,
        )));
        fetcher.fail_next.store(true, Ordering::SeqCst);

        let mut cfg = ThumbnailGuardConfig::new(&mountpoint, &xdg_cache);
        cfg.failed_retry_cooldown = Duration::from_secs(30);
        let guard1 = Arc::new(ThumbnailReadGuard::new(
            cfg.clone(),
            Arc::clone(&content_cache),
            fetcher.clone(),
            cmdlines.clone(),
            clock.clone(),
            Handle::current(),
        ));

        let big_size = 20 * 1024 * 1024;
        let mtime_secs = parse_rfc3339_unix_secs("2026-01-15T12:00:00Z").unwrap();

        // First deep read fails transiently -> writes fallback icon marked Outpost::ThumbnailFallback=1.
        let dec = guard1
            .check_read(ReadGuardContext {
                pid: 6001,
                uid: Some(1000),
                item_id: "itm_slow",
                rel_path: "slow.mp4",
                size_bytes: big_size,
                offset: CACHE_BLOCK_SIZE,
                len: 4096,
                hydration_state: ItemHydrationState::OnlineOnly,
                mime_type: Some("video/mp4"),
                modified_at_secs: mtime_secs,
                hidden: false,
            })
            .await;
        assert_eq!(dec, ReadGuardDecision::Deny(THUMBNAIL_GUARD_ERRNO_EIO));

        let uri = file_uri_for_path(&mountpoint.join("slow.mp4")).unwrap();
        let fb_summary =
            parse_png_summary(&fs::read(guard1.xdg_cache().normal_path(&uri)).unwrap()).unwrap();
        assert!(fb_summary.is_fallback_icon());

        // Simulate daemon restart with a brand new ThumbnailReadGuard seeing the fallback on disk!
        drop(guard1);
        let guard2 = ThumbnailReadGuard::new(
            cfg,
            content_cache,
            fetcher.clone(),
            cmdlines,
            clock,
            Handle::current(),
        );
        let item = make_remote_item("itm_slow", "slow.mp4", big_size as i64, "video/mp4");
        guard2.on_readdir("", std::slice::from_ref(&item));
        assert_eq!(
            guard2.wait_for_item_settled("itm_slow").await,
            Some(ThumbnailJobState::RealReady)
        );
        let real_summary =
            parse_png_summary(&fs::read(guard2.xdg_cache().normal_path(&uri)).unwrap()).unwrap();
        assert!(!real_summary.is_fallback_icon());
        assert_eq!((real_summary.width, real_summary.height), (16, 16));

        // M2: clear ~/.cache/thumbnails on disk -> readdir detects missing files and regenerates!
        fs::remove_file(guard2.xdg_cache().normal_path(&uri)).unwrap();
        fs::remove_file(guard2.xdg_cache().large_path(&uri)).unwrap();
        let calls_before = fetcher.calls.load(Ordering::SeqCst);
        guard2.on_readdir("", &[item]);
        // Wait until a new fetch runs and restores the deleted files.
        let restored = loop {
            if guard2.xdg_cache().files_exist(&uri)
                && fetcher.calls.load(Ordering::SeqCst) > calls_before
            {
                break true;
            }
            tokio::task::yield_now().await;
        };
        assert!(restored);
    }

    #[tokio::test]
    async fn older_version_fetch_never_overwrites_newer_thumbnail_and_urgent_jumps_queue() {
        let tmp = tempfile::tempdir().unwrap();
        let mountpoint = tmp.path().join("Outpost Drive");
        let xdg_cache = tmp.path().join("xdg-cache");
        let content_cache = test_content_cache(tmp.path());
        let cmdlines = Arc::new(MapCmdlineReader::new());
        cmdlines.set(7001, &["/usr/bin/ffmpegthumbnailer", "-i", "urgent.mp4"]);

        let (release_old_tx, release_old_rx) = oneshot::channel::<()>();
        let old_rx_slot = Arc::new(Mutex::new(Some(release_old_rx)));
        let old_started = Arc::new(Notify::new());

        struct VersionedFetcher {
            old_rx: Arc<Mutex<Option<oneshot::Receiver<()>>>>,
            old_started: Arc<Notify>,
            order: Arc<Mutex<Vec<String>>>,
        }

        impl ThumbnailFetcher for VersionedFetcher {
            fn fetch_thumbnail<'a>(
                &'a self,
                item_id: &'a str,
                _show_hidden: bool,
            ) -> Pin<
                Box<
                    dyn Future<Output = outpost_drive_core::Result<ThumbnailFetchResponse>>
                        + Send
                        + 'a,
                >,
            > {
                let id = item_id.to_string();
                let maybe_rx = if id == "itm_edit" {
                    self.old_rx.lock().unwrap().take()
                } else {
                    None
                };
                let old_started = Arc::clone(&self.old_started);
                let order = Arc::clone(&self.order);
                Box::pin(async move {
                    if let Some(rx) = maybe_rx {
                        old_started.notify_waiters();
                        let _ = rx.await;
                        return Ok(ThumbnailFetchResponse::Ready {
                            bytes: sample_real_png(8, 8, 255, 0, 0),
                            media_type: "image/png".to_string(),
                            etag: None,
                        });
                    }
                    order.lock().unwrap().push(id);
                    Ok(ThumbnailFetchResponse::Ready {
                        bytes: sample_real_png(24, 24, 0, 255, 0),
                        media_type: "image/png".to_string(),
                        etag: None,
                    })
                })
            }
        }

        let order = Arc::new(Mutex::new(Vec::new()));
        let fetcher = Arc::new(VersionedFetcher {
            old_rx: old_rx_slot,
            old_started: Arc::clone(&old_started),
            order: Arc::clone(&order),
        });
        let clock = Arc::new(ManualGuardClock::new());
        let mut cfg = ThumbnailGuardConfig::new(&mountpoint, &xdg_cache);
        cfg.max_concurrent_fetches = 2;
        let guard = ThumbnailReadGuard::new(
            cfg,
            content_cache,
            fetcher,
            cmdlines,
            clock,
            Handle::current(),
        );

        let v1_item = RemoteDriveItem {
            modified_at: Some("2026-01-15T10:00:00Z".to_string()),
            size_bytes: 1000,
            ..make_remote_item("itm_edit", "photo.png", 1000, "image/png")
        };
        let v2_item = RemoteDriveItem {
            modified_at: Some("2026-01-15T11:00:00Z".to_string()),
            size_bytes: 2000,
            ..make_remote_item("itm_edit", "photo.png", 2000, "image/png")
        };

        let started_wait = old_started.notified();
        guard.on_readdir("", &[v1_item]);
        started_wait.await;

        // Newer version arrives while v1 fetch is still in flight -> v2 finishes first (24x24).
        let v2_key = ThumbnailVersionKey {
            item_id: "itm_edit".to_string(),
            rel_path: "photo.png".to_string(),
            mtime_secs: parse_rfc3339_unix_secs("2026-01-15T11:00:00Z").unwrap(),
            size_bytes: 2000,
        };
        guard.on_readdir("", &[v2_item]);
        assert_eq!(
            guard.wait_for_key_settled(&v2_key).await,
            Some(ThumbnailJobState::RealReady)
        );

        // Now release the older v1 fetch (8x8) -> MUST NOT overwrite v2 (24x24)!
        let v1_key = ThumbnailVersionKey {
            item_id: "itm_edit".to_string(),
            rel_path: "photo.png".to_string(),
            mtime_secs: parse_rfc3339_unix_secs("2026-01-15T10:00:00Z").unwrap(),
            size_bytes: 1000,
        };
        release_old_tx.send(()).unwrap();
        let _ = guard.wait_for_key_settled(&v1_key).await;

        let uri = file_uri_for_path(&mountpoint.join("photo.png")).unwrap();
        let final_summary =
            parse_png_summary(&fs::read(guard.xdg_cache().normal_path(&uri)).unwrap()).unwrap();
        assert_eq!((final_summary.width, final_summary.height), (24, 24));
        assert_eq!(
            final_summary
                .text_chunks
                .get(THUMB_TEXT_SIZE)
                .map(String::as_str),
            Some("2000")
        );
    }

    #[tokio::test]
    async fn real_thumbnail_arriving_before_2s_deadline_never_writes_fallback() {
        let tmp = tempfile::tempdir().unwrap();
        let mountpoint = tmp.path().join("Outpost Drive");
        let xdg_cache = tmp.path().join("xdg-cache");
        let content_cache = test_content_cache(tmp.path());
        let (fetcher, release_real_thumb) =
            GatedFetcher::gated(sample_real_png(20, 20, 10, 200, 30));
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
        assert_eq!((summary.width, summary.height), (20, 20));
        assert!(!summary.is_fallback_icon());
    }
}

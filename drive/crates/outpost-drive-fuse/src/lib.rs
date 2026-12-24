//! Linux FUSE3 virtual filesystem adapter, full-cmdline thumbnailer guard,
//! proactive XDG thumbnail cache pre-population, Baloo exclusion, and `.trackerignore`
//! for Outpost Drive (Tickets #1293, #1294 / ADR-0039).

pub mod cmdline;
pub mod error;
#[cfg(target_os = "linux")]
pub mod fs;
pub mod hooks;
pub mod indexer;
pub mod jpeg;
#[cfg(target_os = "linux")]
pub mod mount;
pub mod png;
pub mod sleep;
pub mod stale;
pub mod status;
pub mod thumbnailer;
pub mod trash;
pub mod tree;

pub use cmdline::{
    is_thumbnailer_cmdline, is_thumbnailer_pid, parse_proc_cmdline, parse_proc_status_ppid,
    ProcessCmdlineReader, ProcfsCmdlineReader,
};
pub use error::{FuseError, Result};
#[cfg(target_os = "linux")]
pub use fs::{FuseFsOptions, LocalMutationHook, OutpostFuseFs};
pub use hooks::{
    AccessProvider, AccessState, AllowAllReadGuard, NoopVirtualEntryProvider, ReadGuard,
    ReadGuardContext, ReadGuardDecision, StaticAccessProvider, VirtualEntryProvider,
    VirtualFileEntry,
};
pub use indexer::{
    add_folder_to_baloofilerc_content, baloofilerc_contains_excluded_folder, ensure_baloo_excluded,
    ensure_baloo_excluded_in, resolve_baloofilerc_from_env, resolve_baloofilerc_path,
    BalooCommandRunner, BalooCommandStatus, BalooExclusionOutcome, SystemBalooCommandRunner,
    TrackerIgnoreVirtualEntryProvider, TRACKER_IGNORE_FILENAME,
};
pub use jpeg::{decode_baseline_jpeg, DecodedRgbImage};
#[cfg(target_os = "linux")]
pub use mount::{
    build_fuser_config, mount_drive, wait_for_mount_in_mountinfo, FuseMountConfig, FuseMountHandle,
    FuseOsSyncAdapter, FUSE_FSNAME, FUSE_SUBTYPE,
};
pub use png::{
    adler32, crc32, encode_rgb_png, encode_rgba_png, inject_thumbnail_text_chunks, md5_hex,
    parse_png_summary, probe_png_header_metadata, render_fallback_icon_png,
    server_thumbnail_to_xdg_png, server_thumbnail_to_xdg_png_pair, FallbackIconCategory,
    ParsedPngSummary, RenderedXdgThumbnails, ThumbnailMetadata, FREEDESKTOP_LARGE_MAX_EDGE,
    FREEDESKTOP_NORMAL_MAX_EDGE, MAX_THUMBNAIL_PNG_DIM, OUTPOST_FALLBACK_TEXT_KEY, PNG_SIGNATURE,
    THUMB_TEXT_MTIME, THUMB_TEXT_SIZE, THUMB_TEXT_URI,
};
#[cfg(target_os = "linux")]
pub use sleep::{run_prepare_for_sleep_loop, spawn_login1_sleep_listener};
pub use sleep::{
    SleepGuard, LOGIN1_DESTINATION, LOGIN1_INTERFACE, LOGIN1_PATH, PREPARE_FOR_SLEEP_SIGNAL,
};
pub use stale::{
    cleanup_stale_mount, detect_fusermount3_version, find_mountinfo_entry, is_enotconn,
    is_mountpoint_enotconn, parse_fusermount3_version, parse_mountinfo, read_proc_mountinfo,
    supports_unprivileged_auto_unmount, unmount_with_fusermount, MountInfoEntry, StaleMountCleanup,
    MIN_AUTO_UNMOUNT_VERSION,
};
pub use status::{
    build_directory_status_json, is_status_metadata_name, STATUS_METADATA_FILENAME,
    STATUS_SCHEMA_VERSION,
};
pub use thumbnailer::{
    file_uri_for_path, is_past_block_zero, is_thumbnail_eligible_item, thumbnail_hash_for_uri,
    GuardClock, HttpThumbnailFetcher, ManualGuardClock, ThumbnailFetcher, ThumbnailGuardConfig,
    ThumbnailJobState, ThumbnailReadGuard, ThumbnailVersionKey, TokioGuardClock, XdgThumbnailCache,
    DEFAULT_COLD_THUMBNAIL_WAIT, DEFAULT_FAILED_RETRY_COOLDOWN,
    DEFAULT_MAX_CONCURRENT_THUMBNAIL_FETCHES, DEFAULT_MAX_PENDING_RETRIES,
    DEFAULT_MAX_QUEUED_BACKGROUND_FETCHES, DEFAULT_MAX_TRACKED_JOBS,
    LARGE_FILE_THUMBNAIL_GUARD_THRESHOLD, THUMBNAIL_GUARD_ERRNO_EIO,
};
pub use trash::{
    classify_trash_path, is_trash_files_entry, is_trash_path, is_trash_root_name, TrashPathKind,
};
pub use tree::{
    bytes_to_stat_blocks, compute_synced_st_blocks, EffectiveSyncedItem, EffectiveTree,
    POSIX_STAT_BLOCK_BYTES,
};

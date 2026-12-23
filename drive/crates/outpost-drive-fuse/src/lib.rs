//! Linux FUSE3 virtual filesystem adapter for Outpost Drive (Ticket #1293 / ADR-0039).

pub mod error;
#[cfg(target_os = "linux")]
pub mod fs;
pub mod hooks;
#[cfg(target_os = "linux")]
pub mod mount;
pub mod sleep;
pub mod stale;
pub mod trash;
pub mod tree;

pub use error::{FuseError, Result};
#[cfg(target_os = "linux")]
pub use fs::{FuseFsOptions, OutpostFuseFs};
pub use hooks::{
    AccessProvider, AccessState, AllowAllReadGuard, NoopVirtualEntryProvider, ReadGuard,
    ReadGuardContext, ReadGuardDecision, StaticAccessProvider, VirtualEntryProvider,
    VirtualFileEntry,
};
#[cfg(target_os = "linux")]
pub use mount::{
    build_fuser_config, mount_drive, wait_for_mount_in_mountinfo, FuseMountConfig, FuseMountHandle,
    FuseOsSyncAdapter, FUSE_FSNAME, FUSE_SUBTYPE,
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
pub use trash::{
    classify_trash_path, is_trash_files_entry, is_trash_path, is_trash_root_name, TrashPathKind,
};
pub use tree::{
    bytes_to_stat_blocks, compute_synced_st_blocks, EffectiveSyncedItem, EffectiveTree,
    POSIX_STAT_BLOCK_BYTES,
};

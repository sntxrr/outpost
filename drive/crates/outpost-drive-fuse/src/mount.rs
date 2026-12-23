//! Linux FUSE3 mount lifecycle manager, `AutoUnmount` `< 3.15` graceful fallback,
//! `FUSE_DEV_IOC_CLONE` multi-threaded session setup, and `OsSyncAdapter` kernel
//! cache invalidation & revocation unmount bridge (Ticket #1293 / ADR-0039).

#![cfg(target_os = "linux")]

use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use fuser::asynchronous::AsyncAdapter;
use fuser::{
    BackgroundSession, Config, MountOption, Notifier, Session, SessionACL, SessionUnmounter,
};
use outpost_drive_core::adapter::{OsSyncAdapter, TreeChangeBatch};
use outpost_drive_core::storage::AccountStorage;
use tokio::runtime::Handle;
use tokio_util::sync::CancellationToken;

use crate::error::{FuseError, Result};
use crate::fs::{InodeLookupHandle, OutpostFuseFs};
use crate::sleep::{spawn_login1_sleep_listener, SleepGuard};
use crate::stale::{
    cleanup_stale_mount, detect_fusermount3_version, find_mountinfo_entry, read_proc_mountinfo,
    supports_unprivileged_auto_unmount, StaleMountCleanup,
};

/// FUSE subtype (`fuse.outpost`) visible in `/proc/self/mountinfo`.
pub const FUSE_SUBTYPE: &str = "outpost";

/// Non-`/dev/` FUSE source/fsname so KDE Dolphin treats the mount as remote/slow.
pub const FUSE_FSNAME: &str = "outpost-drive";

/// Configuration for mounting [`OutpostFuseFs`].
#[derive(Debug, Clone)]
pub struct FuseMountConfig {
    /// Target directory path (e.g. `~/Outpost Drive`). Created if missing.
    pub mountpoint: PathBuf,
    /// Number of FUSE kernel reader event-loop threads (default `2` so `FUSE_DEV_IOC_CLONE`
    /// gives each thread its own cloned `/dev/fuse` fd).
    pub event_loop_threads: usize,
    /// Enable `FUSE_DEV_IOC_CLONE` (`clone_fd = true`) for parallel kernel request reading.
    pub clone_fd: bool,
    /// Request `MountOption::AutoUnmount` when `fusermount3 >= 3.15` (with automatic fallback
    /// if `fusermount3 < 3.15` or the mount helper rejects `auto_unmount`).
    pub prefer_auto_unmount: bool,
    /// Subscribe to `org.freedesktop.login1.Manager.PrepareForSleep` on the system D-Bus.
    pub listen_prepare_for_sleep: bool,
    /// Maximum wait for the mountpoint to appear in `/proc/self/mountinfo`.
    pub ready_timeout: Duration,
}

impl FuseMountConfig {
    /// Creates a default mount configuration for `mountpoint`.
    pub fn new(mountpoint: impl Into<PathBuf>) -> Self {
        Self {
            mountpoint: mountpoint.into(),
            event_loop_threads: 2,
            clone_fd: true,
            prefer_auto_unmount: true,
            listen_prepare_for_sleep: true,
            ready_timeout: Duration::from_secs(10),
        }
    }
}

/// Active Linux FUSE3 mount handle owning the background session, kernel notifier,
/// thread-safe unmounter, and optional `PrepareForSleep` D-Bus listener task.
pub struct FuseMountHandle {
    mountpoint: PathBuf,
    session: Option<BackgroundSession>,
    unmounter: Arc<Mutex<Option<SessionUnmounter>>>,
    notifier: Notifier,
    inode_lookup: Arc<InodeLookupHandle>,
    sleep_listener_shutdown: CancellationToken,
    sleep_listener_task: Option<tokio::task::JoinHandle<()>>,
    auto_unmount_active: bool,
    clone_fd_active: bool,
    pre_flight_cleanup: StaleMountCleanup,
}

impl FuseMountHandle {
    /// Returns the mounted directory path.
    pub fn mountpoint(&self) -> &Path {
        &self.mountpoint
    }

    /// Returns `true` if `MountOption::AutoUnmount` is active on this mount.
    pub fn auto_unmount_active(&self) -> bool {
        self.auto_unmount_active
    }

    /// Returns `true` if `FUSE_DEV_IOC_CLONE` (`clone_fd`) is enabled on this mount.
    pub fn clone_fd_active(&self) -> bool {
        self.clone_fd_active
    }

    /// Reports what stale-mount pre-flight did before mounting.
    pub fn pre_flight_cleanup(&self) -> StaleMountCleanup {
        self.pre_flight_cleanup
    }

    /// Returns a clone of the FUSE kernel [`Notifier`] for invalidating dentries/inodes.
    pub fn notifier(&self) -> Notifier {
        self.notifier.clone()
    }

    /// Creates an [`OsSyncAdapter`] wired to this live mount's kernel [`Notifier`] and
    /// immediate idempotent unmount on revocation (`lock` / `wipe`).
    pub fn os_sync_adapter(&self, storage: Arc<AccountStorage>) -> Arc<FuseOsSyncAdapter> {
        Arc::new(FuseOsSyncAdapter {
            storage,
            notifier: self.notifier.clone(),
            unmounter: Arc::clone(&self.unmounter),
            inode_lookup: Arc::clone(&self.inode_lookup),
        })
    }

    /// Unmounts the FUSE filesystem cleanly and joins the background session threads.
    pub fn unmount(mut self) -> Result<()> {
        self.sleep_listener_shutdown.cancel();
        if let Some(task) = self.sleep_listener_task.take() {
            task.abort();
        }
        // Clear shared unmounter first so Drop doesn't race with `umount_and_join`.
        let _ = self.unmounter.lock().map(|mut g| g.take());
        if let Some(session) = self.session.take() {
            session
                .umount_and_join()
                .map_err(|source| FuseError::MountFailed {
                    path: self.mountpoint.clone(),
                    source,
                })?;
        }
        Ok(())
    }
}

impl Drop for FuseMountHandle {
    fn drop(&mut self) {
        self.sleep_listener_shutdown.cancel();
        if let Some(task) = self.sleep_listener_task.take() {
            task.abort();
        }
        if let Some(session) = self.session.take() {
            let _ = session.umount_and_join();
        }
    }
}

/// [`OsSyncAdapter`] implementation bridging `outpost_drive_core::sync::SyncEngine` to
/// a mounted [`OutpostFuseFs`]:
/// - Invalidates kernel dentries and inodes via `fuser::Notifier` on remote tree updates.
/// - Immediately (and idempotently) unmounts the FUSE mount on `on_revocation_started`,
///   `on_account_locked`, and `on_account_wiped`.
pub struct FuseOsSyncAdapter {
    storage: Arc<AccountStorage>,
    notifier: Notifier,
    unmounter: Arc<Mutex<Option<SessionUnmounter>>>,
    inode_lookup: Arc<InodeLookupHandle>,
}

impl FuseOsSyncAdapter {
    fn trigger_unmount_idempotent(&self) {
        let maybe_unmounter = self.unmounter.lock().ok().and_then(|mut g| g.take());
        if let Some(mut unmounter) = maybe_unmounter {
            let _ = unmounter.unmount();
        }
    }
}

impl OsSyncAdapter for FuseOsSyncAdapter {
    fn on_tree_reconciled(&self, batch: &TreeChangeBatch) -> outpost_drive_core::Result<()> {
        // Invalidate kernel caches for updated/removed items (best-effort; kernel may not
        // currently cache every entry, in which case `ENOENT` from `inval_*` is expected).
        for item in &batch.upserted {
            if let Some(ino) = self.inode_lookup.ino_for_item_id(&item.id) {
                let _ = self.notifier.inval_inode(ino, 0, 0);
            }
            let parent_ino = if item.parent_id.is_empty() {
                Some(fuser::INodeNo::ROOT)
            } else {
                self.inode_lookup.ino_for_item_id(&item.parent_id)
            };
            if let Some(pino) = parent_ino {
                let _ = self.notifier.inval_entry(pino, OsStr::new(&item.name));
            }
        }
        for removed_id in &batch.removed {
            if let Some(ino) = self.inode_lookup.ino_for_item_id(removed_id) {
                let _ = self.notifier.inval_inode(ino, 0, 0);
            }
        }
        // On full snapshots (initial sync or 410 recovery), also invalidate root metadata.
        if batch.full_snapshot {
            let _ = self.notifier.inval_inode(fuser::INodeNo::ROOT, 0, 0);
            if let Ok(items) = self.storage.list_remote_items() {
                for item in items.iter().filter(|i| i.parent_id.is_empty()) {
                    let _ = self
                        .notifier
                        .inval_entry(fuser::INodeNo::ROOT, OsStr::new(&item.name));
                }
            }
        }
        Ok(())
    }

    fn on_revocation_started(&self, _reason: Option<&str>) -> outpost_drive_core::Result<()> {
        self.trigger_unmount_idempotent();
        Ok(())
    }

    fn on_account_locked(&self, _reason: Option<&str>) -> outpost_drive_core::Result<()> {
        self.trigger_unmount_idempotent();
        Ok(())
    }

    fn on_account_wiped(&self, _reason: Option<&str>) -> outpost_drive_core::Result<()> {
        self.trigger_unmount_idempotent();
        Ok(())
    }

    fn on_protocol_too_old(&self, _min_revision: u32) -> outpost_drive_core::Result<()> {
        // Non-destructive pause: keep mount accessible locally without wiping data.
        Ok(())
    }
}

/// Builds the base FUSE mount options (`subtype=outpost`, `fsname=outpost-drive`,
/// `noatime`, plus optional `AutoUnmount`).
pub fn build_fuser_config(
    mount_config: &FuseMountConfig,
    enable_auto_unmount: bool,
    enable_clone_fd: bool,
) -> Config {
    let mut mount_options = vec![
        MountOption::Subtype(FUSE_SUBTYPE.to_string()),
        MountOption::FSName(FUSE_FSNAME.to_string()),
        MountOption::NoAtime,
    ];
    if enable_auto_unmount {
        mount_options.push(MountOption::AutoUnmount);
    }

    let mut cfg = Config::default();
    cfg.mount_options = mount_options;
    cfg.acl = SessionACL::Owner;
    cfg.n_threads = Some(mount_config.event_loop_threads.max(1));
    cfg.clone_fd = enable_clone_fd;
    cfg
}

/// Mounts `fs` at `mount_config.mountpoint` using `fuser` `AsyncAdapter::with_runtime`:
///
/// 1. Runs idempotent stale-mount pre-flight (`ENOTCONN` + `/proc/self/mountinfo`).
///    Refuses to double-mount over an already-active healthy mount.
/// 2. Ensures `mountpoint` directory exists.
/// 3. Attempts `AutoUnmount` when `prefer_auto_unmount == true` and `fusermount3 >= 3.15`,
///    gracefully falling back without `AutoUnmount` if `fusermount3 < 3.15` or the mount
///    helper rejects `AutoUnmount` (e.g. missing `user_allow_other` on older `fusermount3`).
/// 4. Enables `FUSE_DEV_IOC_CLONE` (`clone_fd = true`) when configured, with clean fallback
///    if the kernel refuses `clone_fd`.
/// 5. Spawns the `org.freedesktop.login1.Manager.PrepareForSleep` D-Bus listener when enabled.
/// 6. Waits on observable `/proc/self/mountinfo` readiness before returning.
pub fn mount_drive(
    fs: OutpostFuseFs,
    sleep_guard: Arc<SleepGuard>,
    mount_config: &FuseMountConfig,
    runtime_handle: Handle,
) -> Result<FuseMountHandle> {
    let pre_flight_cleanup = cleanup_stale_mount(&mount_config.mountpoint)?;
    if pre_flight_cleanup == StaleMountCleanup::ActiveHealthyMount {
        return Err(FuseError::AlreadyMounted {
            path: mount_config.mountpoint.clone(),
        });
    }

    fs::create_dir_all(&mount_config.mountpoint).map_err(|source| FuseError::Io {
        path: mount_config.mountpoint.clone(),
        source,
    })?;

    let inode_lookup = fs.inode_lookup_handle();
    let fusermount_supports_auto = detect_fusermount3_version()
        .map(supports_unprivileged_auto_unmount)
        .unwrap_or(false);
    let try_auto_unmount = mount_config.prefer_auto_unmount && fusermount_supports_auto;

    let (mut session, auto_unmount_active, clone_fd_active) =
        start_session_with_fallbacks(fs, mount_config, runtime_handle, try_auto_unmount)?;

    let notifier = session.notifier();
    let unmounter = Arc::new(Mutex::new(Some(session.unmount_callable())));
    let bg_session = session.spawn().map_err(|source| FuseError::MountFailed {
        path: mount_config.mountpoint.clone(),
        source,
    })?;

    if let Err(err) =
        wait_for_mount_in_mountinfo(&mount_config.mountpoint, mount_config.ready_timeout)
    {
        let _ = bg_session.umount_and_join();
        return Err(err);
    }

    let sleep_listener_shutdown = CancellationToken::new();
    let sleep_listener_task = if mount_config.listen_prepare_for_sleep {
        Some(spawn_login1_sleep_listener(
            sleep_guard,
            sleep_listener_shutdown.clone(),
        ))
    } else {
        None
    };

    Ok(FuseMountHandle {
        mountpoint: mount_config.mountpoint.clone(),
        session: Some(bg_session),
        unmounter,
        notifier,
        inode_lookup,
        sleep_listener_shutdown,
        sleep_listener_task,
        auto_unmount_active,
        clone_fd_active,
        pre_flight_cleanup,
    })
}

fn start_session_with_fallbacks(
    fs: OutpostFuseFs,
    mount_config: &FuseMountConfig,
    runtime_handle: Handle,
    try_auto_unmount: bool,
) -> Result<(Session<AsyncAdapter<OutpostFuseFs>>, bool, bool)> {
    // Ordered fallback attempts:
    // 1. Requested (AutoUnmount if >= 3.15, clone_fd if requested)
    // 2. Graceful fallback without AutoUnmount (handles fusermount3 < 3.15 or missing user_allow_other)
    // 3. Graceful fallback without clone_fd (handles kernels without FUSE_DEV_IOC_CLONE)
    // 4. Without both AutoUnmount and clone_fd
    let mut attempts = Vec::with_capacity(4);
    attempts.push((try_auto_unmount, mount_config.clone_fd));
    if try_auto_unmount {
        attempts.push((false, mount_config.clone_fd));
    }
    if mount_config.clone_fd {
        if try_auto_unmount {
            attempts.push((true, false));
        }
        attempts.push((false, false));
    }

    let mut last_err = None;
    for (auto_unmount, clone_fd) in attempts {
        let adapter = AsyncAdapter::with_runtime(fs.clone(), runtime_handle.clone());
        let cfg = build_fuser_config(mount_config, auto_unmount, clone_fd);
        match Session::new(adapter, &mount_config.mountpoint, &cfg) {
            Ok(session) => return Ok((session, auto_unmount, clone_fd)),
            Err(err) => {
                last_err = Some(err);
            }
        }
    }

    Err(FuseError::MountFailed {
        path: mount_config.mountpoint.clone(),
        source: last_err.unwrap_or_else(|| {
            std::io::Error::other("FUSE mount failed without an underlying I/O error")
        }),
    })
}

/// Polls `/proc/self/mountinfo` synchronously (yielding the CPU, zero fixed wall-clock sleep)
/// until the mounted Outpost FUSE entry is observable in the kernel mount table.
pub fn wait_for_mount_in_mountinfo(mountpoint: &Path, timeout: Duration) -> Result<()> {
    let deadline = Instant::now() + timeout;
    loop {
        if let Ok(entries) = read_proc_mountinfo() {
            if find_mountinfo_entry(&entries, mountpoint).is_some_and(|e| e.is_outpost_fuse()) {
                return Ok(());
            }
        }
        if Instant::now() >= deadline {
            return Err(FuseError::MountReadyTimeout {
                path: mountpoint.to_path_buf(),
            });
        }
        std::thread::yield_now();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_fuser_config_sets_required_mount_options_and_clone_fd() {
        let mount_cfg = FuseMountConfig::new("/tmp/Outpost Drive");

        let with_auto = build_fuser_config(&mount_cfg, true, true);
        assert!(with_auto
            .mount_options
            .contains(&MountOption::Subtype(FUSE_SUBTYPE.to_string())));
        assert!(with_auto
            .mount_options
            .contains(&MountOption::FSName(FUSE_FSNAME.to_string())));
        assert!(with_auto.mount_options.contains(&MountOption::NoAtime));
        assert!(with_auto.mount_options.contains(&MountOption::AutoUnmount));
        assert!(with_auto.clone_fd);
        assert_eq!(with_auto.n_threads, Some(2));

        let fallback = build_fuser_config(&mount_cfg, false, false);
        assert!(!fallback.mount_options.contains(&MountOption::AutoUnmount));
        assert!(fallback.mount_options.contains(&MountOption::NoAtime));
        assert!(!fallback.clone_fd);
    }
}

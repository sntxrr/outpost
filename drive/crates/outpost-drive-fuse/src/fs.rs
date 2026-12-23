//! Linux FUSE3 `AsyncFilesystem` implementation for Outpost Drive (Ticket #1293 / ADR-0039).
//!
//! Implements:
//! - Accurate `st_blocks` (`0` for `online_only`, actual 512-byte blocks for cached/offline/pending/ignored)
//! - Atomic editor save coalescing (temp-file write + `rename()` over existing file, preserving
//!   stable `item_id` and active `Share Link`s, with kernel VFS dentry inode rebinding)
//! - POSIX edges: `chmod`/`chown` return `0` (silent no-op), internal `symlink()`/`link()`
//!   return `EOPNOTSUPP`, external host symlinks work natively
//! - Local-only non-synced ignore layer (`.git/`, `.DS_Store`, `*.swp`, `.~lock.*#`, `*~`, `#*#`)
//!   while `.obsidian/` and regular dotfiles sync normally
//! - `unlink`/`rmdir` on synced items AND FreeDesktop `.Trash-$UID/files/...` moves mapped
//!   directly to Outpost server Trash (`POST /api/v1/drive/trash` via `OfflineWriteEngine`)
//! - Bounded interruptible FUSE waits via `RequestContext::interruptible` + `SleepGuard`
//!   (`org.freedesktop.login1.Manager.PrepareForSleep`) + configurable `io_timeout`
//! - Decoupled `ReadGuard` and `VirtualEntryProvider` seams for Ticket #1294

#![cfg(target_os = "linux")]

use std::collections::{BTreeMap, HashMap};
use std::ffi::{OsStr, OsString};
use std::fs::{self, File, OpenOptions};
use std::future::Future;
use std::io;
use std::os::unix::fs::{FileExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use fuser::asynchronous::{
    AsyncFilesystem, AttrResponse, DirEntList, DirEntListBuilder, EntryResponse, OpenResponse,
    ReadResponse, RequestContext, Result as FuseResult, SetAttr, StatfsResponse, WriteData,
};
use fuser::{
    AccessFlags, Errno, FileAttr, FileHandle, FileType, FopenFlags, Forget, Generation, INodeNo,
    KernelConfig, LockOwner, Mode, OpenAccMode, OpenFlags, Owner, RenameFlags, SecurityContext,
    WriteFlags,
};
use outpost_drive_core::content::{ContentCache, OpenedFile, ReadMode};
use outpost_drive_core::ignore::is_ignored_path;
use outpost_drive_core::offline::{is_local_temp_id, OfflineWriteEngine};
use outpost_drive_core::storage::{AccountStorage, RemoteDriveItem};
use outpost_drive_core::DriveError;

use crate::hooks::{
    AccessProvider, AccessState, AllowAllReadGuard, NoopVirtualEntryProvider, ReadGuard,
    ReadGuardContext, ReadGuardDecision, VirtualEntryProvider, VirtualFileEntry,
};
use crate::sleep::SleepGuard;
use crate::trash::{is_trash_files_entry, is_trash_path};
use crate::tree::{
    bytes_to_stat_blocks, compute_synced_st_blocks, unix_secs_to_system_time, EffectiveSyncedItem,
    EffectiveTree,
};

const DIR_PERM: u16 = 0o755;
const FILE_PERM: u16 = 0o644;
const BLOCK_SIZE: u32 = 4096;
const GENERATION_ZERO: Generation = Generation(0);
/// Keep kernel entry/attribute caches fresh on local mutations, hydration state changes
/// (`st_blocks`), and remote SSE updates without stale windows.
const METADATA_TTL: Duration = Duration::ZERO;

/// Runtime options governing [`OutpostFuseFs`] behavior.
#[derive(Debug, Clone)]
pub struct FuseFsOptions {
    /// Maximum time any single remote network wait inside a FUSE request may block
    /// before failing with `ETIMEDOUT`.
    pub io_timeout: Duration,
    /// Optional override for local-only ignored files (defaults to `<data_dir>/local-ignored`).
    pub local_ignored_dir: Option<PathBuf>,
    /// Optional override for local non-synced `.Trash-$UID` metadata (defaults to `<cache_dir>/local-trash`).
    pub local_trash_dir: Option<PathBuf>,
    /// Optional override for open dirty handle staging files (defaults to `<cache_dir>/open-handles`).
    pub open_handles_dir: Option<PathBuf>,
}

impl Default for FuseFsOptions {
    fn default() -> Self {
        Self {
            io_timeout: Duration::from_secs(30),
            local_ignored_dir: None,
            local_trash_dir: None,
            open_handles_dir: None,
        }
    }
}

#[derive(Debug, Clone)]
enum NodeKind {
    Root,
    Synced {
        item_id: String,
        is_dir: bool,
    },
    LocalIgnored {
        rel_path: String,
        is_dir: bool,
    },
    LocalTrash {
        rel_path: String,
        is_dir: bool,
    },
    VirtualFile {
        name: String,
    },
    Unlinked {
        size: u64,
        mtime: SystemTime,
        backing_path: Option<PathBuf>,
    },
}

#[derive(Debug, Clone)]
struct InodeEntry {
    kind: NodeKind,
    nlookup: u64,
}

#[derive(Debug, Clone)]
enum OpenHandleKind {
    Synced {
        item_id: String,
        opened_cache: Option<OpenedFile>,
        working_file: Option<PathBuf>,
        dirty: bool,
        working_size: u64,
        append: bool,
        writable: bool,
    },
    LocalFile {
        path: PathBuf,
        append: bool,
        writable: bool,
    },
    VirtualFile {
        data: Arc<[u8]>,
    },
}

#[derive(Debug, Clone)]
struct OpenHandleEntry {
    ino: u64,
    kind: OpenHandleKind,
}

#[derive(Debug)]
struct FuseState {
    next_ino: u64,
    next_fh: u64,
    inodes: HashMap<u64, InodeEntry>,
    item_id_to_ino: HashMap<String, u64>,
    ignored_path_to_ino: HashMap<String, u64>,
    trash_path_to_ino: HashMap<String, u64>,
    virtual_name_to_ino: HashMap<String, u64>,
    open_handles: HashMap<u64, OpenHandleEntry>,
    dirty_item_handles: HashMap<String, u64>,
}

impl FuseState {
    fn new() -> Self {
        let mut inodes = HashMap::new();
        inodes.insert(
            INodeNo::ROOT.0,
            InodeEntry {
                kind: NodeKind::Root,
                nlookup: 1,
            },
        );
        Self {
            next_ino: 2,
            next_fh: 1,
            inodes,
            item_id_to_ino: HashMap::new(),
            ignored_path_to_ino: HashMap::new(),
            trash_path_to_ino: HashMap::new(),
            virtual_name_to_ino: HashMap::new(),
            open_handles: HashMap::new(),
            dirty_item_handles: HashMap::new(),
        }
    }

    fn alloc_ino(&mut self) -> u64 {
        let ino = self.next_ino;
        self.next_ino = self.next_ino.saturating_add(1);
        ino
    }

    fn alloc_fh(&mut self) -> u64 {
        let fh = self.next_fh;
        self.next_fh = self.next_fh.saturating_add(1);
        fh
    }

    fn get_or_insert_synced(&mut self, item_id: &str, is_dir: bool, add_lookup: bool) -> u64 {
        if let Some(&ino) = self.item_id_to_ino.get(item_id) {
            if let Some(entry) = self.inodes.get_mut(&ino) {
                entry.kind = NodeKind::Synced {
                    item_id: item_id.to_string(),
                    is_dir,
                };
                if add_lookup {
                    entry.nlookup = entry.nlookup.saturating_add(1);
                }
                return ino;
            }
        }
        let ino = self.alloc_ino();
        self.inodes.insert(
            ino,
            InodeEntry {
                kind: NodeKind::Synced {
                    item_id: item_id.to_string(),
                    is_dir,
                },
                nlookup: u64::from(add_lookup),
            },
        );
        self.item_id_to_ino.insert(item_id.to_string(), ino);
        ino
    }

    fn get_or_insert_ignored(&mut self, rel_path: &str, is_dir: bool, add_lookup: bool) -> u64 {
        if let Some(&ino) = self.ignored_path_to_ino.get(rel_path) {
            if let Some(entry) = self.inodes.get_mut(&ino) {
                entry.kind = NodeKind::LocalIgnored {
                    rel_path: rel_path.to_string(),
                    is_dir,
                };
                if add_lookup {
                    entry.nlookup = entry.nlookup.saturating_add(1);
                }
                return ino;
            }
        }
        let ino = self.alloc_ino();
        self.inodes.insert(
            ino,
            InodeEntry {
                kind: NodeKind::LocalIgnored {
                    rel_path: rel_path.to_string(),
                    is_dir,
                },
                nlookup: u64::from(add_lookup),
            },
        );
        self.ignored_path_to_ino.insert(rel_path.to_string(), ino);
        ino
    }

    fn get_or_insert_trash(&mut self, rel_path: &str, is_dir: bool, add_lookup: bool) -> u64 {
        if let Some(&ino) = self.trash_path_to_ino.get(rel_path) {
            if let Some(entry) = self.inodes.get_mut(&ino) {
                entry.kind = NodeKind::LocalTrash {
                    rel_path: rel_path.to_string(),
                    is_dir,
                };
                if add_lookup {
                    entry.nlookup = entry.nlookup.saturating_add(1);
                }
                return ino;
            }
        }
        let ino = self.alloc_ino();
        self.inodes.insert(
            ino,
            InodeEntry {
                kind: NodeKind::LocalTrash {
                    rel_path: rel_path.to_string(),
                    is_dir,
                },
                nlookup: u64::from(add_lookup),
            },
        );
        self.trash_path_to_ino.insert(rel_path.to_string(), ino);
        ino
    }

    fn get_or_insert_virtual(&mut self, name: &str, add_lookup: bool) -> u64 {
        if let Some(&ino) = self.virtual_name_to_ino.get(name) {
            if let Some(entry) = self.inodes.get_mut(&ino) {
                if add_lookup {
                    entry.nlookup = entry.nlookup.saturating_add(1);
                }
                return ino;
            }
        }
        let ino = self.alloc_ino();
        self.inodes.insert(
            ino,
            InodeEntry {
                kind: NodeKind::VirtualFile {
                    name: name.to_string(),
                },
                nlookup: u64::from(add_lookup),
            },
        );
        self.virtual_name_to_ino.insert(name.to_string(), ino);
        ino
    }

    fn detach_reverse_index(&mut self, ino: u64) {
        if let Some(entry) = self.inodes.get(&ino) {
            match &entry.kind {
                NodeKind::Synced { item_id, .. } => {
                    if self.item_id_to_ino.get(item_id) == Some(&ino) {
                        self.item_id_to_ino.remove(item_id);
                    }
                }
                NodeKind::LocalIgnored { rel_path, .. } => {
                    if self.ignored_path_to_ino.get(rel_path) == Some(&ino) {
                        self.ignored_path_to_ino.remove(rel_path);
                    }
                }
                NodeKind::LocalTrash { rel_path, .. } => {
                    if self.trash_path_to_ino.get(rel_path) == Some(&ino) {
                        self.trash_path_to_ino.remove(rel_path);
                    }
                }
                NodeKind::VirtualFile { name } => {
                    if self.virtual_name_to_ino.get(name) == Some(&ino) {
                        self.virtual_name_to_ino.remove(name);
                    }
                }
                NodeKind::Root | NodeKind::Unlinked { .. } => {}
            }
        }
    }

    /// Rebinds `ino` to a new [`NodeKind`] (used after POSIX `rename()` because the Linux
    /// kernel VFS moves the destination dentry to point at the source's inode number).
    fn rebind_inode(&mut self, ino: u64, new_kind: NodeKind) {
        self.detach_reverse_index(ino);
        match &new_kind {
            NodeKind::Synced { item_id, .. } => {
                if let Some(&old_ino) = self.item_id_to_ino.get(item_id) {
                    if old_ino != ino {
                        if let Some(old_entry) = self.inodes.get_mut(&old_ino) {
                            old_entry.kind = NodeKind::Unlinked {
                                size: 0,
                                mtime: SystemTime::now(),
                                backing_path: None,
                            };
                        }
                    }
                }
                self.item_id_to_ino.insert(item_id.clone(), ino);
            }
            NodeKind::LocalIgnored { rel_path, .. } => {
                if let Some(&old_ino) = self.ignored_path_to_ino.get(rel_path) {
                    if old_ino != ino {
                        if let Some(old_entry) = self.inodes.get_mut(&old_ino) {
                            old_entry.kind = NodeKind::Unlinked {
                                size: 0,
                                mtime: SystemTime::now(),
                                backing_path: None,
                            };
                        }
                    }
                }
                self.ignored_path_to_ino.insert(rel_path.clone(), ino);
            }
            NodeKind::LocalTrash { rel_path, .. } => {
                if let Some(&old_ino) = self.trash_path_to_ino.get(rel_path) {
                    if old_ino != ino {
                        if let Some(old_entry) = self.inodes.get_mut(&old_ino) {
                            old_entry.kind = NodeKind::Unlinked {
                                size: 0,
                                mtime: SystemTime::now(),
                                backing_path: None,
                            };
                        }
                    }
                }
                self.trash_path_to_ino.insert(rel_path.clone(), ino);
            }
            NodeKind::VirtualFile { name } => {
                self.virtual_name_to_ino.insert(name.clone(), ino);
            }
            NodeKind::Root | NodeKind::Unlinked { .. } => {}
        }
        if let Some(entry) = self.inodes.get_mut(&ino) {
            entry.kind = new_kind;
        }
    }

    fn mark_unlinked(&mut self, ino: u64, size: u64, mtime: SystemTime, backing: Option<PathBuf>) {
        self.detach_reverse_index(ino);
        if let Some(entry) = self.inodes.get_mut(&ino) {
            entry.kind = NodeKind::Unlinked {
                size,
                mtime,
                backing_path: backing,
            };
        }
    }

    fn active_dirty_working_file(&self, item_id: &str) -> Option<(PathBuf, u64)> {
        let &fh = self.dirty_item_handles.get(item_id)?;
        let handle = self.open_handles.get(&fh)?;
        match &handle.kind {
            OpenHandleKind::Synced {
                working_file: Some(path),
                working_size,
                ..
            } => Some((path.clone(), *working_size)),
            _ => None,
        }
    }

    /// Updates cached `LocalIgnored` inode paths when a parent directory is renamed.
    fn rewrite_ignored_prefix(&mut self, old_prefix: &str, new_prefix: &str) {
        let old_slash = format!("{old_prefix}/");
        let affected: Vec<(String, u64)> = self
            .ignored_path_to_ino
            .iter()
            .filter(|(p, _)| *p == old_prefix || p.starts_with(&old_slash))
            .map(|(p, &ino)| (p.clone(), ino))
            .collect();
        for (old_p, ino) in affected {
            self.ignored_path_to_ino.remove(&old_p);
            let new_p = if old_p == old_prefix {
                new_prefix.to_string()
            } else {
                format!("{new_prefix}/{}", &old_p[old_slash.len()..])
            };
            self.ignored_path_to_ino.insert(new_p.clone(), ino);
            if let Some(entry) = self.inodes.get_mut(&ino) {
                if let NodeKind::LocalIgnored { rel_path, .. } = &mut entry.kind {
                    *rel_path = new_p;
                }
            }
        }
    }

    /// Looks up the current FUSE inode number for a synced `item_id`, if mapped.
    pub(crate) fn ino_for_item_id(&self, item_id: &str) -> Option<u64> {
        self.item_id_to_ino.get(item_id).copied()
    }
}

/// Linux FUSE3 virtual filesystem backed by `outpost-drive-core`.
#[derive(Clone)]
pub struct OutpostFuseFs {
    storage: Arc<AccountStorage>,
    content_cache: Arc<ContentCache>,
    offline_engine: Arc<OfflineWriteEngine>,
    access_provider: Arc<dyn AccessProvider>,
    sleep_guard: Arc<SleepGuard>,
    read_guard: Arc<dyn ReadGuard>,
    virtual_entries: Arc<dyn VirtualEntryProvider>,
    options: FuseFsOptions,
    local_ignored_dir: PathBuf,
    local_trash_dir: PathBuf,
    open_handles_dir: PathBuf,
    uid: u32,
    gid: u32,
    state: Arc<Mutex<FuseState>>,
}

impl OutpostFuseFs {
    /// Constructs a new [`OutpostFuseFs`] with default no-op hooks (`AllowAllReadGuard`
    /// and `NoopVirtualEntryProvider`).
    pub fn new(
        storage: Arc<AccountStorage>,
        content_cache: Arc<ContentCache>,
        offline_engine: Arc<OfflineWriteEngine>,
        access_provider: Arc<dyn AccessProvider>,
        sleep_guard: Arc<SleepGuard>,
        options: FuseFsOptions,
    ) -> io::Result<Self> {
        Self::with_hooks(
            storage,
            content_cache,
            offline_engine,
            access_provider,
            sleep_guard,
            Arc::new(AllowAllReadGuard),
            Arc::new(NoopVirtualEntryProvider),
            options,
        )
    }

    /// Constructs a new [`OutpostFuseFs`] with custom [`ReadGuard`] and
    /// [`VirtualEntryProvider`] hooks (used by Ticket #1294 and tests).
    #[allow(clippy::too_many_arguments)]
    pub fn with_hooks(
        storage: Arc<AccountStorage>,
        content_cache: Arc<ContentCache>,
        offline_engine: Arc<OfflineWriteEngine>,
        access_provider: Arc<dyn AccessProvider>,
        sleep_guard: Arc<SleepGuard>,
        read_guard: Arc<dyn ReadGuard>,
        virtual_entries: Arc<dyn VirtualEntryProvider>,
        options: FuseFsOptions,
    ) -> io::Result<Self> {
        let local_ignored_dir = options
            .local_ignored_dir
            .clone()
            .unwrap_or_else(|| storage.paths().data_dir.join("local-ignored"));
        let local_trash_dir = options
            .local_trash_dir
            .clone()
            .unwrap_or_else(|| storage.paths().cache_dir.join("local-trash"));
        let open_handles_dir = options
            .open_handles_dir
            .clone()
            .unwrap_or_else(|| storage.paths().cache_dir.join("open-handles"));

        ensure_private_dir(&local_ignored_dir)?;
        ensure_private_dir(&local_trash_dir)?;
        ensure_private_dir(&open_handles_dir)?;
        clean_dir_entries(&open_handles_dir);

        let uid = rustix::process::getuid().as_raw();
        let gid = rustix::process::getgid().as_raw();

        Ok(Self {
            storage,
            content_cache,
            offline_engine,
            access_provider,
            sleep_guard,
            read_guard,
            virtual_entries,
            options,
            local_ignored_dir,
            local_trash_dir,
            open_handles_dir,
            uid,
            gid,
            state: Arc::new(Mutex::new(FuseState::new())),
        })
    }

    /// Returns a shared handle to internal inode lookup state for [`crate::mount::FuseOsSyncAdapter`].
    pub(crate) fn inode_lookup_handle(&self) -> Arc<InodeLookupHandle> {
        Arc::new(InodeLookupHandle {
            state: Arc::clone(&self.state),
        })
    }

    fn lock_state(&self) -> FuseResult<std::sync::MutexGuard<'_, FuseState>> {
        self.state.lock().map_err(|_| Errno::EIO)
    }

    /// Runs `fut` bounded by three cancellation sources:
    /// 1. Kernel `FUSE_INTERRUPT` via `RequestContext::interruptible` -> `EINTR`
    /// 2. System sleep via `SleepGuard` (`PrepareForSleep(true)`) -> `EIO`
    /// 3. Bounded `io_timeout` -> `ETIMEDOUT`
    async fn run_interruptible<F, T>(&self, ctx: &RequestContext, fut: F) -> FuseResult<T>
    where
        F: Future<Output = FuseResult<T>>,
    {
        let sleep_token = self.sleep_guard.current_token();
        if sleep_token.is_cancelled() {
            return Err(Errno::EIO);
        }
        let timeout = self.options.io_timeout;
        let result = ctx
            .interruptible(async {
                tokio::select! {
                    biased;
                    () = sleep_token.cancelled() => Err(Errno::EIO),
                    res = tokio::time::timeout(timeout, fut) => {
                        match res {
                            Ok(inner) => inner,
                            Err(_) => Err(Errno::ETIMEDOUT),
                        }
                    }
                }
            })
            .await;
        match result {
            Ok(inner) => inner,
            Err(eintr) => Err(eintr),
        }
    }

    fn resolve_mapped_id(&self, raw_id: &str) -> String {
        let mut current = raw_id.to_string();
        let mut hops = 0usize;
        while is_local_temp_id(&current) && hops < 16 {
            match self.storage.resolve_temp_id(&current) {
                Ok(Some(mapped)) if mapped != current => {
                    current = mapped;
                    hops += 1;
                }
                _ => break,
            }
        }
        current
    }

    fn load_tree(&self) -> FuseResult<EffectiveTree> {
        EffectiveTree::load(&self.storage).map_err(|_| Errno::EIO)
    }

    fn make_attr(
        &self,
        ino: u64,
        kind: FileType,
        size: u64,
        blocks: u64,
        mtime: SystemTime,
        perm: u16,
    ) -> FileAttr {
        let nlink = if kind == FileType::Directory { 2 } else { 1 };
        FileAttr {
            ino: INodeNo(ino),
            size,
            blocks,
            atime: mtime,
            mtime,
            ctime: mtime,
            crtime: mtime,
            kind,
            perm,
            nlink,
            uid: self.uid,
            gid: self.gid,
            rdev: 0,
            blksize: BLOCK_SIZE,
            flags: 0,
        }
    }

    fn attr_for_synced(
        &self,
        ino: u64,
        item: &EffectiveSyncedItem,
        open_dirty_size: Option<u64>,
    ) -> FileAttr {
        let (kind, size, perm) = if item.is_dir {
            (FileType::Directory, 0, DIR_PERM)
        } else {
            (
                FileType::RegularFile,
                open_dirty_size.unwrap_or(item.size_bytes),
                FILE_PERM,
            )
        };
        let blocks = compute_synced_st_blocks(item, &self.content_cache, open_dirty_size);
        self.make_attr(ino, kind, size, blocks, item.modified_at, perm)
    }

    fn attr_for_local_disk(
        &self,
        ino: u64,
        disk_path: &Path,
        is_trash: bool,
    ) -> FuseResult<FileAttr> {
        let meta = fs::symlink_metadata(disk_path).map_err(io_err_to_errno)?;
        let is_dir = meta.is_dir();
        let kind = if is_dir {
            FileType::Directory
        } else {
            FileType::RegularFile
        };
        let size = if is_dir { 0 } else { meta.len() };
        let blocks = if is_dir {
            0
        } else {
            bytes_to_stat_blocks(size)
        };
        let mtime = meta.modified().unwrap_or(UNIX_EPOCH);
        let perm = if is_dir {
            if is_trash {
                0o700
            } else {
                DIR_PERM
            }
        } else {
            FILE_PERM
        };
        Ok(self.make_attr(ino, kind, size, blocks, mtime, perm))
    }

    fn attr_for_virtual(&self, ino: u64, entry: &VirtualFileEntry) -> FileAttr {
        self.make_attr(
            ino,
            FileType::RegularFile,
            entry.data.len() as u64,
            0,
            UNIX_EPOCH,
            entry.mode,
        )
    }

    fn find_virtual_root_file(&self, name: &str) -> Option<VirtualFileEntry> {
        self.virtual_entries
            .root_virtual_files()
            .into_iter()
            .find(|v| v.name == name)
    }

    fn disk_path_for_ignored(&self, rel_path: &str) -> FuseResult<PathBuf> {
        safe_join_rel(&self.local_ignored_dir, rel_path)
    }

    fn disk_path_for_trash(&self, rel_path: &str) -> FuseResult<PathBuf> {
        safe_join_rel(&self.local_trash_dir, rel_path)
    }

    fn resolve_node_kind(&self, ino: u64) -> FuseResult<NodeKind> {
        let kind = {
            let state = self.lock_state()?;
            state
                .inodes
                .get(&ino)
                .map(|e| e.kind.clone())
                .ok_or(Errno::ENOENT)?
        };
        if let NodeKind::Synced { item_id, is_dir } = kind {
            let resolved = self.resolve_mapped_id(&item_id);
            if resolved != item_id {
                let mut state = self.lock_state()?;
                state.item_id_to_ino.remove(&item_id);
                state.item_id_to_ino.insert(resolved.clone(), ino);
                if let Some(entry) = state.inodes.get_mut(&ino) {
                    entry.kind = NodeKind::Synced {
                        item_id: resolved.clone(),
                        is_dir,
                    };
                }
            }
            return Ok(NodeKind::Synced {
                item_id: resolved,
                is_dir,
            });
        }
        Ok(kind)
    }

    fn parent_context(&self, parent_ino: u64, tree: &EffectiveTree) -> FuseResult<ParentInfo> {
        let kind = self.resolve_node_kind(parent_ino)?;
        match kind {
            NodeKind::Root => Ok(ParentInfo {
                synced_parent_id: None,
                rel_path: String::new(),
                zone: PathZone::Synced,
            }),
            NodeKind::Synced { item_id, is_dir } => {
                if !is_dir {
                    return Err(Errno::ENOTDIR);
                }
                let item = tree.items_by_id.get(&item_id).ok_or(Errno::ENOENT)?;
                Ok(ParentInfo {
                    synced_parent_id: Some(item.id.clone()),
                    rel_path: item.rel_path.clone(),
                    zone: PathZone::Synced,
                })
            }
            NodeKind::LocalIgnored { rel_path, is_dir } => {
                if !is_dir {
                    return Err(Errno::ENOTDIR);
                }
                Ok(ParentInfo {
                    synced_parent_id: None,
                    rel_path,
                    zone: PathZone::LocalIgnored,
                })
            }
            NodeKind::LocalTrash { rel_path, is_dir } => {
                if !is_dir {
                    return Err(Errno::ENOTDIR);
                }
                Ok(ParentInfo {
                    synced_parent_id: None,
                    rel_path,
                    zone: PathZone::LocalTrash,
                })
            }
            NodeKind::VirtualFile { .. } | NodeKind::Unlinked { .. } => Err(Errno::ENOTDIR),
        }
    }

    fn create_working_file(&self, initial_bytes: &[u8]) -> FuseResult<PathBuf> {
        ensure_private_dir(&self.open_handles_dir).map_err(io_err_to_errno)?;
        let path = self
            .open_handles_dir
            .join(format!("fh-{}.tmp", uuid::Uuid::new_v4()));
        let mut opts = OpenOptions::new();
        opts.create_new(true).read(true).write(true).mode(0o600);
        let file = opts.open(&path).map_err(io_err_to_errno)?;
        if !initial_bytes.is_empty() {
            file.write_all_at(initial_bytes, 0)
                .map_err(io_err_to_errno)?;
        }
        Ok(path)
    }

    /// Reads the complete current bytes of a synced file (checking active dirty write
    /// handle -> staged `Pending Change` -> `ContentCache` offline/online).
    async fn read_full_synced_bytes(
        &self,
        ctx: &RequestContext,
        item: &EffectiveSyncedItem,
    ) -> FuseResult<Vec<u8>> {
        if let Some((dirty_path, _)) = self.lock_state()?.active_dirty_working_file(&item.id) {
            return fs::read(&dirty_path).map_err(io_err_to_errno);
        }
        if let Some(staged_path) = item.staged_payload_path.as_ref() {
            return fs::read(staged_path).map_err(io_err_to_errno);
        }
        if item.size_bytes == 0 {
            return Ok(Vec::new());
        }
        let access = self.access_provider.current_access();
        let size = usize::try_from(item.size_bytes).map_err(|_| Errno::EFBIG)?;
        match access {
            AccessState::Online { access_token } => {
                let res = self
                    .run_interruptible(ctx, async {
                        self.content_cache
                            .read_range(
                                &item.id,
                                0,
                                size,
                                ReadMode::Online {
                                    access_token: &access_token,
                                },
                            )
                            .await
                            .map_err(drive_err_to_errno)
                    })
                    .await;
                match res {
                    Ok(bytes) => Ok(bytes),
                    Err(Errno::EINTR) | Err(Errno::ETIMEDOUT) => Err(res.unwrap_err_or(Errno::EIO)),
                    Err(err) => {
                        // Fall back to offline copy if transport failed.
                        match self
                            .content_cache
                            .read_range(&item.id, 0, size, ReadMode::Offline)
                            .await
                        {
                            Ok(bytes) => Ok(bytes),
                            Err(_) => Err(err),
                        }
                    }
                }
            }
            AccessState::Offline => self
                .content_cache
                .read_range(&item.id, 0, size, ReadMode::Offline)
                .await
                .map_err(drive_err_to_errno),
        }
    }

    /// Commits any dirty working file attached to `fh` into `OfflineWriteEngine`.
    fn commit_handle_if_dirty(&self, fh: u64) -> FuseResult<()> {
        let to_commit = {
            let state = self.lock_state()?;
            match state.open_handles.get(&fh) {
                Some(OpenHandleEntry {
                    kind:
                        OpenHandleKind::Synced {
                            item_id,
                            working_file: Some(path),
                            dirty: true,
                            ..
                        },
                    ..
                }) => Some((item_id.clone(), path.clone())),
                _ => None,
            }
        };

        let Some((raw_item_id, path)) = to_commit else {
            return Ok(());
        };
        let resolved_id = self.resolve_mapped_id(&raw_item_id);
        let bytes = fs::read(&path).map_err(io_err_to_errno)?;
        self.offline_engine
            .queue_edit_file(&resolved_id, &bytes)
            .map_err(drive_err_to_errno)?;

        let mut state = self.lock_state()?;
        if let Some(OpenHandleEntry {
            kind: OpenHandleKind::Synced { dirty, item_id, .. },
            ..
        }) = state.open_handles.get_mut(&fh)
        {
            *dirty = false;
            *item_id = resolved_id.clone();
        }
        if state.dirty_item_handles.get(&raw_item_id) == Some(&fh) {
            state.dirty_item_handles.remove(&raw_item_id);
        }
        if state.dirty_item_handles.get(&resolved_id) == Some(&fh) {
            state.dirty_item_handles.remove(&resolved_id);
        }
        Ok(())
    }

    fn flush_all_dirty_handles_for_item(&self, item_id: &str) -> FuseResult<()> {
        let fhs: Vec<u64> = {
            let state = self.lock_state()?;
            state
                .open_handles
                .iter()
                .filter_map(|(&fh, entry)| match &entry.kind {
                    OpenHandleKind::Synced {
                        item_id: hid,
                        dirty: true,
                        ..
                    } if hid == item_id || self.resolve_mapped_id(hid) == item_id => Some(fh),
                    _ => None,
                })
                .collect()
        };
        for fh in fhs {
            self.commit_handle_if_dirty(fh)?;
        }
        Ok(())
    }

    fn list_local_dir_names(&self, dir_path: &Path) -> Vec<(String, bool)> {
        let Ok(rd) = fs::read_dir(dir_path) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for entry in rd.flatten() {
            let Some(name) = entry.file_name().to_str().map(ToOwned::to_owned) else {
                continue;
            };
            let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
            out.push((name, is_dir));
        }
        out.sort_by(|a, b| a.0.cmp(&b.0));
        out
    }

    fn ensure_local_parent_dir(base: &Path, rel_path: &str) -> FuseResult<PathBuf> {
        let full = safe_join_rel(base, rel_path)?;
        if let Some(parent) = full.parent() {
            fs::create_dir_all(parent).map_err(io_err_to_errno)?;
        }
        Ok(full)
    }

    fn has_local_ignored_children(&self, folder_rel_path: &str) -> bool {
        let Ok(dir_path) = self.disk_path_for_ignored(folder_rel_path) else {
            return false;
        };
        fs::read_dir(dir_path)
            .ok()
            .and_then(|mut rd| rd.next())
            .is_some()
    }
}

/// Lightweight handle allowing [`crate::mount::FuseOsSyncAdapter`] to look up mapped
/// inode numbers for kernel invalidation without borrowing the full FUSE struct.
pub(crate) struct InodeLookupHandle {
    state: Arc<Mutex<FuseState>>,
}

impl InodeLookupHandle {
    pub(crate) fn ino_for_item_id(&self, item_id: &str) -> Option<INodeNo> {
        self.state
            .lock()
            .ok()
            .and_then(|s| s.ino_for_item_id(item_id))
            .map(INodeNo)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PathZone {
    Synced,
    LocalIgnored,
    LocalTrash,
}

#[derive(Debug, Clone)]
struct ParentInfo {
    synced_parent_id: Option<String>,
    rel_path: String,
    zone: PathZone,
}

fn classify_zone(rel_path: &str, parent_zone: PathZone) -> PathZone {
    if parent_zone == PathZone::LocalTrash || is_trash_path(rel_path) {
        PathZone::LocalTrash
    } else if parent_zone == PathZone::LocalIgnored || is_ignored_path(rel_path) {
        PathZone::LocalIgnored
    } else {
        PathZone::Synced
    }
}

impl AsyncFilesystem for OutpostFuseFs {
    async fn init(&self, _config: &mut KernelConfig) -> io::Result<()> {
        Ok(())
    }

    async fn destroy(&self) {
        clean_dir_entries(&self.open_handles_dir);
    }

    async fn lookup(
        &self,
        _context: &RequestContext,
        parent: INodeNo,
        name: &OsStr,
    ) -> FuseResult<EntryResponse> {
        let name_str = validate_os_name(name)?;
        let tree = self.load_tree()?;
        let parent_info = self.parent_context(parent.0, &tree)?;

        // Virtual root files (e.g. `.trackerignore` from Ticket #1294).
        if parent == INodeNo::ROOT {
            if let Some(vfile) = self.find_virtual_root_file(name_str) {
                let ino = self.lock_state()?.get_or_insert_virtual(name_str, true);
                let attr = self.attr_for_virtual(ino, &vfile);
                return Ok(EntryResponse::new(
                    METADATA_TTL,
                    METADATA_TTL,
                    attr,
                    GENERATION_ZERO,
                ));
            }
        }

        let child_rel = join_rel_path(&parent_info.rel_path, name_str);
        let zone = classify_zone(&child_rel, parent_info.zone);

        match zone {
            PathZone::LocalTrash => {
                let disk_path = self.disk_path_for_trash(&child_rel)?;
                let meta = fs::symlink_metadata(&disk_path).map_err(io_err_to_errno)?;
                let ino = self
                    .lock_state()?
                    .get_or_insert_trash(&child_rel, meta.is_dir(), true);
                let attr = self.attr_for_local_disk(ino, &disk_path, true)?;
                Ok(EntryResponse::new(
                    METADATA_TTL,
                    METADATA_TTL,
                    attr,
                    GENERATION_ZERO,
                ))
            }
            PathZone::LocalIgnored => {
                let disk_path = self.disk_path_for_ignored(&child_rel)?;
                let meta = fs::symlink_metadata(&disk_path).map_err(io_err_to_errno)?;
                let ino = self
                    .lock_state()?
                    .get_or_insert_ignored(&child_rel, meta.is_dir(), true);
                let attr = self.attr_for_local_disk(ino, &disk_path, false)?;
                Ok(EntryResponse::new(
                    METADATA_TTL,
                    METADATA_TTL,
                    attr,
                    GENERATION_ZERO,
                ))
            }
            PathZone::Synced => {
                let parent_id = parent_info.synced_parent_id.as_deref().unwrap_or("");
                let item = tree.find_child(parent_id, name_str).ok_or(Errno::ENOENT)?;
                let (ino, dirty_size) = {
                    let mut state = self.lock_state()?;
                    let ino = state.get_or_insert_synced(&item.id, item.is_dir, true);
                    let dirty_size = state.active_dirty_working_file(&item.id).map(|(_, sz)| sz);
                    (ino, dirty_size)
                };
                let attr = self.attr_for_synced(ino, item, dirty_size);
                Ok(EntryResponse::new(
                    METADATA_TTL,
                    METADATA_TTL,
                    attr,
                    GENERATION_ZERO,
                ))
            }
        }
    }

    async fn forget(&self, forgets: &[Forget]) {
        let mut stale_paths = Vec::new();
        if let Ok(mut state) = self.state.lock() {
            for f in forgets {
                let ino = f.ino().0;
                if ino == INodeNo::ROOT.0 {
                    continue;
                }
                let should_remove = if let Some(entry) = state.inodes.get_mut(&ino) {
                    entry.nlookup = entry.nlookup.saturating_sub(f.nlookup());
                    entry.nlookup == 0 && matches!(entry.kind, NodeKind::Unlinked { .. })
                } else {
                    false
                };
                if should_remove {
                    let has_open_handle = state.open_handles.values().any(|h| h.ino == ino);
                    if !has_open_handle {
                        if let Some(removed) = state.inodes.remove(&ino) {
                            if let NodeKind::Unlinked {
                                backing_path: Some(p),
                                ..
                            } = removed.kind
                            {
                                stale_paths.push(p);
                            }
                        }
                    }
                }
            }
        }
        for path in stale_paths {
            let _ = fs::remove_file(path);
        }
    }

    async fn getattr(
        &self,
        _context: &RequestContext,
        ino: INodeNo,
        _file_handle: Option<FileHandle>,
    ) -> FuseResult<AttrResponse> {
        let kind = self.resolve_node_kind(ino.0)?;
        match kind {
            NodeKind::Root => {
                let attr = self.make_attr(
                    INodeNo::ROOT.0,
                    FileType::Directory,
                    0,
                    0,
                    SystemTime::now(),
                    DIR_PERM,
                );
                Ok(AttrResponse::new(METADATA_TTL, attr))
            }
            NodeKind::Synced { item_id, .. } => {
                let tree = self.load_tree()?;
                let item = tree.items_by_id.get(&item_id).ok_or(Errno::ENOENT)?;
                let dirty_size = self
                    .lock_state()?
                    .active_dirty_working_file(&item.id)
                    .map(|(_, sz)| sz);
                let attr = self.attr_for_synced(ino.0, item, dirty_size);
                Ok(AttrResponse::new(METADATA_TTL, attr))
            }
            NodeKind::LocalIgnored { rel_path, .. } => {
                let disk_path = self.disk_path_for_ignored(&rel_path)?;
                let attr = self.attr_for_local_disk(ino.0, &disk_path, false)?;
                Ok(AttrResponse::new(METADATA_TTL, attr))
            }
            NodeKind::LocalTrash { rel_path, .. } => {
                let disk_path = self.disk_path_for_trash(&rel_path)?;
                let attr = self.attr_for_local_disk(ino.0, &disk_path, true)?;
                Ok(AttrResponse::new(METADATA_TTL, attr))
            }
            NodeKind::VirtualFile { name } => {
                let vfile = self.find_virtual_root_file(&name).ok_or(Errno::ENOENT)?;
                Ok(AttrResponse::new(
                    METADATA_TTL,
                    self.attr_for_virtual(ino.0, &vfile),
                ))
            }
            NodeKind::Unlinked {
                size,
                mtime,
                backing_path,
            } => {
                let actual_size = backing_path
                    .as_ref()
                    .and_then(|p| fs::metadata(p).ok().map(|m| m.len()))
                    .unwrap_or(size);
                let attr = self.make_attr(
                    ino.0,
                    FileType::RegularFile,
                    actual_size,
                    bytes_to_stat_blocks(actual_size),
                    mtime,
                    FILE_PERM,
                );
                Ok(AttrResponse::new(METADATA_TTL, attr))
            }
        }
    }

    async fn setattr(
        &self,
        context: &RequestContext,
        ino: INodeNo,
        changes: SetAttr,
        file_handle: Option<FileHandle>,
        _kill_suid_gid: bool,
    ) -> FuseResult<AttrResponse> {
        let kind = self.resolve_node_kind(ino.0)?;
        match kind {
            NodeKind::Root => {
                // `chmod`/`chown`/`utimensat` on root succeed silently (no-op).
                self.getattr(context, ino, file_handle).await
            }
            NodeKind::VirtualFile { .. } => {
                if changes.size.is_some() {
                    return Err(Errno::EROFS);
                }
                self.getattr(context, ino, file_handle).await
            }
            NodeKind::LocalIgnored { rel_path, is_dir } => {
                let disk_path = self.disk_path_for_ignored(&rel_path)?;
                if let Some(new_size) = changes.size {
                    if is_dir {
                        return Err(Errno::EISDIR);
                    }
                    let file = OpenOptions::new()
                        .write(true)
                        .open(&disk_path)
                        .map_err(io_err_to_errno)?;
                    file.set_len(new_size).map_err(io_err_to_errno)?;
                }
                // `chmod` / `chown` return 0 (silent no-op).
                self.getattr(context, ino, file_handle).await
            }
            NodeKind::LocalTrash { rel_path, is_dir } => {
                let disk_path = self.disk_path_for_trash(&rel_path)?;
                if let Some(new_size) = changes.size {
                    if is_dir {
                        return Err(Errno::EISDIR);
                    }
                    let file = OpenOptions::new()
                        .write(true)
                        .open(&disk_path)
                        .map_err(io_err_to_errno)?;
                    file.set_len(new_size).map_err(io_err_to_errno)?;
                }
                self.getattr(context, ino, file_handle).await
            }
            NodeKind::Unlinked { backing_path, .. } => {
                if let Some(new_size) = changes.size {
                    if let Some(path) = backing_path {
                        let file = OpenOptions::new()
                            .write(true)
                            .open(&path)
                            .map_err(io_err_to_errno)?;
                        file.set_len(new_size).map_err(io_err_to_errno)?;
                    }
                }
                self.getattr(context, ino, file_handle).await
            }
            NodeKind::Synced { item_id, is_dir } => {
                if let Some(new_size) = changes.size {
                    if is_dir {
                        return Err(Errno::EISDIR);
                    }
                    // If truncate came through an open writable file handle, update its working file.
                    let existing_working = if let Some(fh) = file_handle {
                        let state = self.lock_state()?;
                        match state.open_handles.get(&fh.0) {
                            Some(OpenHandleEntry {
                                kind:
                                    OpenHandleKind::Synced {
                                        working_file,
                                        writable: true,
                                        ..
                                    },
                                ..
                            }) => Some((fh.0, working_file.clone())),
                            _ => None,
                        }
                    } else {
                        None
                    };

                    if let Some((fh_id, maybe_path)) = existing_working {
                        let work_path = if let Some(path) = maybe_path {
                            path
                        } else if new_size == 0 {
                            self.create_working_file(&[])?
                        } else {
                            let tree = self.load_tree()?;
                            let item = tree.items_by_id.get(&item_id).ok_or(Errno::ENOENT)?;
                            let bytes = self.read_full_synced_bytes(context, item).await?;
                            self.create_working_file(&bytes)?
                        };
                        let file = OpenOptions::new()
                            .write(true)
                            .open(&work_path)
                            .map_err(io_err_to_errno)?;
                        file.set_len(new_size).map_err(io_err_to_errno)?;
                        let mut state = self.lock_state()?;
                        if let Some(OpenHandleEntry {
                            kind:
                                OpenHandleKind::Synced {
                                    working_file,
                                    working_size,
                                    dirty,
                                    ..
                                },
                            ..
                        }) = state.open_handles.get_mut(&fh_id)
                        {
                            *working_file = Some(work_path);
                            *working_size = new_size;
                            *dirty = true;
                        }
                        state.dirty_item_handles.insert(item_id.clone(), fh_id);
                    } else {
                        // Path-based truncate(2): stage new truncated/zero-extended bytes immediately.
                        let tree = self.load_tree()?;
                        let item = tree.items_by_id.get(&item_id).ok_or(Errno::ENOENT)?;
                        let mut bytes = if new_size == 0 {
                            Vec::new()
                        } else {
                            self.read_full_synced_bytes(context, item).await?
                        };
                        let target_len = usize::try_from(new_size).map_err(|_| Errno::EFBIG)?;
                        bytes.resize(target_len, 0);
                        self.offline_engine
                            .queue_edit_file(&item.id, &bytes)
                            .map_err(drive_err_to_errno)?;
                    }
                }
                // `chmod` / `chown` / `utimensat` succeed silently (return 0).
                self.getattr(context, ino, file_handle).await
            }
        }
    }

    async fn mkdir(
        &self,
        _context: &RequestContext,
        parent: INodeNo,
        name: &OsStr,
        _mode: Mode,
        _umask: Mode,
        _owner: Owner,
        _security_contexts: &[SecurityContext<'_>],
    ) -> FuseResult<EntryResponse> {
        let name_str = validate_os_name(name)?;
        let tree = self.load_tree()?;
        let parent_info = self.parent_context(parent.0, &tree)?;

        if parent == INodeNo::ROOT && self.find_virtual_root_file(name_str).is_some() {
            return Err(Errno::EEXIST);
        }

        let child_rel = join_rel_path(&parent_info.rel_path, name_str);
        let zone = classify_zone(&child_rel, parent_info.zone);

        match zone {
            PathZone::LocalTrash => {
                let disk_path = Self::ensure_local_parent_dir(&self.local_trash_dir, &child_rel)?;
                if disk_path.exists() {
                    return Err(Errno::EEXIST);
                }
                fs::create_dir(&disk_path).map_err(io_err_to_errno)?;
                let ino = self
                    .lock_state()?
                    .get_or_insert_trash(&child_rel, true, true);
                let attr = self.attr_for_local_disk(ino, &disk_path, true)?;
                Ok(EntryResponse::new(
                    METADATA_TTL,
                    METADATA_TTL,
                    attr,
                    GENERATION_ZERO,
                ))
            }
            PathZone::LocalIgnored => {
                let disk_path = Self::ensure_local_parent_dir(&self.local_ignored_dir, &child_rel)?;
                if disk_path.exists() {
                    return Err(Errno::EEXIST);
                }
                fs::create_dir(&disk_path).map_err(io_err_to_errno)?;
                let ino = self
                    .lock_state()?
                    .get_or_insert_ignored(&child_rel, true, true);
                let attr = self.attr_for_local_disk(ino, &disk_path, false)?;
                Ok(EntryResponse::new(
                    METADATA_TTL,
                    METADATA_TTL,
                    attr,
                    GENERATION_ZERO,
                ))
            }
            PathZone::Synced => {
                let parent_id = parent_info.synced_parent_id.as_deref();
                if tree.find_child(parent_id.unwrap_or(""), name_str).is_some() {
                    return Err(Errno::EEXIST);
                }
                let rec = self
                    .offline_engine
                    .queue_create_folder(parent_id, name_str)
                    .map_err(drive_err_to_errno)?;
                let item_id = rec.item_id.ok_or(Errno::EIO)?;
                let ino = self
                    .lock_state()?
                    .get_or_insert_synced(&item_id, true, true);
                let attr = self.make_attr(
                    ino,
                    FileType::Directory,
                    0,
                    0,
                    unix_secs_to_system_time(rec.created_at),
                    DIR_PERM,
                );
                Ok(EntryResponse::new(
                    METADATA_TTL,
                    METADATA_TTL,
                    attr,
                    GENERATION_ZERO,
                ))
            }
        }
    }

    async fn symlink(
        &self,
        _context: &RequestContext,
        _parent: INodeNo,
        _link_name: &OsStr,
        _target: &Path,
        _owner: Owner,
        _security_contexts: &[SecurityContext<'_>],
    ) -> FuseResult<EntryResponse> {
        Err(Errno::EOPNOTSUPP)
    }

    async fn link(
        &self,
        _context: &RequestContext,
        _ino: INodeNo,
        _new_parent: INodeNo,
        _new_name: &OsStr,
    ) -> FuseResult<EntryResponse> {
        Err(Errno::EOPNOTSUPP)
    }

    async fn create(
        &self,
        context: &RequestContext,
        parent: INodeNo,
        name: &OsStr,
        _mode: Mode,
        _umask: Mode,
        flags: OpenFlags,
        kill_suid_gid: bool,
        _owner: Owner,
        _security_contexts: &[SecurityContext<'_>],
    ) -> FuseResult<(EntryResponse, OpenResponse)> {
        let name_str = validate_os_name(name)?;
        let tree = self.load_tree()?;
        let parent_info = self.parent_context(parent.0, &tree)?;

        if parent == INodeNo::ROOT && self.find_virtual_root_file(name_str).is_some() {
            return Err(if (flags.0 & libc::O_EXCL) != 0 {
                Errno::EEXIST
            } else {
                Errno::EROFS
            });
        }

        let child_rel = join_rel_path(&parent_info.rel_path, name_str);
        let zone = classify_zone(&child_rel, parent_info.zone);
        let append = (flags.0 & libc::O_APPEND) != 0;
        let writable = !matches!(flags.acc_mode(), OpenAccMode::O_RDONLY);

        match zone {
            PathZone::LocalTrash => {
                let disk_path = Self::ensure_local_parent_dir(&self.local_trash_dir, &child_rel)?;
                let mut opts = OpenOptions::new();
                opts.read(true).write(true).mode(0o600);
                if (flags.0 & libc::O_EXCL) != 0 {
                    opts.create_new(true);
                } else {
                    opts.create(true);
                    if (flags.0 & libc::O_TRUNC) != 0 {
                        opts.truncate(true);
                    }
                }
                let _ = opts.open(&disk_path).map_err(io_err_to_errno)?;
                let (ino, fh) = {
                    let mut state = self.lock_state()?;
                    let ino = state.get_or_insert_trash(&child_rel, false, true);
                    let fh = state.alloc_fh();
                    state.open_handles.insert(
                        fh,
                        OpenHandleEntry {
                            ino,
                            kind: OpenHandleKind::LocalFile {
                                path: disk_path.clone(),
                                append,
                                writable,
                            },
                        },
                    );
                    (ino, fh)
                };
                let attr = self.attr_for_local_disk(ino, &disk_path, true)?;
                Ok((
                    EntryResponse::new(METADATA_TTL, METADATA_TTL, attr, GENERATION_ZERO),
                    OpenResponse::new(FileHandle(fh), FopenFlags::empty()),
                ))
            }
            PathZone::LocalIgnored => {
                let disk_path = Self::ensure_local_parent_dir(&self.local_ignored_dir, &child_rel)?;
                let mut opts = OpenOptions::new();
                opts.read(true).write(true).mode(0o600);
                if (flags.0 & libc::O_EXCL) != 0 {
                    opts.create_new(true);
                } else {
                    opts.create(true);
                    if (flags.0 & libc::O_TRUNC) != 0 {
                        opts.truncate(true);
                    }
                }
                let _ = opts.open(&disk_path).map_err(io_err_to_errno)?;
                let (ino, fh) = {
                    let mut state = self.lock_state()?;
                    let ino = state.get_or_insert_ignored(&child_rel, false, true);
                    let fh = state.alloc_fh();
                    state.open_handles.insert(
                        fh,
                        OpenHandleEntry {
                            ino,
                            kind: OpenHandleKind::LocalFile {
                                path: disk_path.clone(),
                                append,
                                writable,
                            },
                        },
                    );
                    (ino, fh)
                };
                let attr = self.attr_for_local_disk(ino, &disk_path, false)?;
                Ok((
                    EntryResponse::new(METADATA_TTL, METADATA_TTL, attr, GENERATION_ZERO),
                    OpenResponse::new(FileHandle(fh), FopenFlags::empty()),
                ))
            }
            PathZone::Synced => {
                let parent_id = parent_info.synced_parent_id.as_deref();
                if let Some(existing) = tree.find_child(parent_id.unwrap_or(""), name_str) {
                    if (flags.0 & libc::O_EXCL) != 0 {
                        return Err(Errno::EEXIST);
                    }
                    if existing.is_dir {
                        return Err(Errno::EISDIR);
                    }
                    let ino = self
                        .lock_state()?
                        .get_or_insert_synced(&existing.id, false, false);
                    let open_resp = self
                        .open(context, INodeNo(ino), flags, kill_suid_gid)
                        .await?;
                    {
                        let mut state = self.lock_state()?;
                        if let Some(entry) = state.inodes.get_mut(&ino) {
                            entry.nlookup = entry.nlookup.saturating_add(1);
                        }
                    }
                    return Ok((
                        EntryResponse::new(
                            METADATA_TTL,
                            METADATA_TTL,
                            attr_from_response(self, ino, existing, flags),
                            GENERATION_ZERO,
                        ),
                        open_resp,
                    ));
                }

                let rec = self
                    .offline_engine
                    .queue_create_file(parent_id, name_str, &[])
                    .map_err(drive_err_to_errno)?;
                let item_id = rec.item_id.ok_or(Errno::EIO)?;
                let work_path = self.create_working_file(&[])?;

                let (ino, fh) = {
                    let mut state = self.lock_state()?;
                    let ino = state.get_or_insert_synced(&item_id, false, true);
                    let fh = state.alloc_fh();
                    state.open_handles.insert(
                        fh,
                        OpenHandleEntry {
                            ino,
                            kind: OpenHandleKind::Synced {
                                item_id: item_id.clone(),
                                opened_cache: None,
                                working_file: Some(work_path),
                                dirty: false,
                                working_size: 0,
                                append,
                                writable: true,
                            },
                        },
                    );
                    (ino, fh)
                };

                let attr = self.make_attr(
                    ino,
                    FileType::RegularFile,
                    0,
                    0,
                    unix_secs_to_system_time(rec.created_at),
                    FILE_PERM,
                );
                Ok((
                    EntryResponse::new(METADATA_TTL, METADATA_TTL, attr, GENERATION_ZERO),
                    OpenResponse::new(FileHandle(fh), FopenFlags::empty()),
                ))
            }
        }
    }

    async fn open(
        &self,
        context: &RequestContext,
        ino: INodeNo,
        flags: OpenFlags,
        _kill_suid_gid: bool,
    ) -> FuseResult<OpenResponse> {
        let kind = self.resolve_node_kind(ino.0)?;
        let append = (flags.0 & libc::O_APPEND) != 0;
        let trunc = (flags.0 & libc::O_TRUNC) != 0;
        let writable = !matches!(flags.acc_mode(), OpenAccMode::O_RDONLY);

        match kind {
            NodeKind::Root => Err(Errno::EISDIR),
            NodeKind::VirtualFile { name } => {
                if writable || trunc {
                    return Err(Errno::EROFS);
                }
                let vfile = self.find_virtual_root_file(&name).ok_or(Errno::ENOENT)?;
                let fh = {
                    let mut state = self.lock_state()?;
                    let fh = state.alloc_fh();
                    state.open_handles.insert(
                        fh,
                        OpenHandleEntry {
                            ino: ino.0,
                            kind: OpenHandleKind::VirtualFile { data: vfile.data },
                        },
                    );
                    fh
                };
                Ok(OpenResponse::new(FileHandle(fh), FopenFlags::empty()))
            }
            NodeKind::LocalIgnored { rel_path, is_dir } => {
                if is_dir {
                    return Err(Errno::EISDIR);
                }
                let disk_path = self.disk_path_for_ignored(&rel_path)?;
                if !disk_path.exists() {
                    return Err(Errno::ENOENT);
                }
                if trunc && writable {
                    let file = OpenOptions::new()
                        .write(true)
                        .open(&disk_path)
                        .map_err(io_err_to_errno)?;
                    file.set_len(0).map_err(io_err_to_errno)?;
                }
                let fh = {
                    let mut state = self.lock_state()?;
                    let fh = state.alloc_fh();
                    state.open_handles.insert(
                        fh,
                        OpenHandleEntry {
                            ino: ino.0,
                            kind: OpenHandleKind::LocalFile {
                                path: disk_path,
                                append,
                                writable,
                            },
                        },
                    );
                    fh
                };
                Ok(OpenResponse::new(FileHandle(fh), FopenFlags::empty()))
            }
            NodeKind::LocalTrash { rel_path, is_dir } => {
                if is_dir {
                    return Err(Errno::EISDIR);
                }
                let disk_path = self.disk_path_for_trash(&rel_path)?;
                if !disk_path.exists() {
                    return Err(Errno::ENOENT);
                }
                if trunc && writable {
                    let file = OpenOptions::new()
                        .write(true)
                        .open(&disk_path)
                        .map_err(io_err_to_errno)?;
                    file.set_len(0).map_err(io_err_to_errno)?;
                }
                let fh = {
                    let mut state = self.lock_state()?;
                    let fh = state.alloc_fh();
                    state.open_handles.insert(
                        fh,
                        OpenHandleEntry {
                            ino: ino.0,
                            kind: OpenHandleKind::LocalFile {
                                path: disk_path,
                                append,
                                writable,
                            },
                        },
                    );
                    fh
                };
                Ok(OpenResponse::new(FileHandle(fh), FopenFlags::empty()))
            }
            NodeKind::Unlinked { backing_path, .. } => {
                let path = backing_path.ok_or(Errno::ENOENT)?;
                let fh = {
                    let mut state = self.lock_state()?;
                    let fh = state.alloc_fh();
                    state.open_handles.insert(
                        fh,
                        OpenHandleEntry {
                            ino: ino.0,
                            kind: OpenHandleKind::LocalFile {
                                path,
                                append,
                                writable,
                            },
                        },
                    );
                    fh
                };
                Ok(OpenResponse::new(FileHandle(fh), FopenFlags::empty()))
            }
            NodeKind::Synced { item_id, is_dir } => {
                if is_dir {
                    return Err(Errno::EISDIR);
                }
                let tree = self.load_tree()?;
                let item = tree.items_by_id.get(&item_id).ok_or(Errno::ENOENT)?;

                if trunc && writable {
                    let work_path = self.create_working_file(&[])?;
                    let fh = {
                        let mut state = self.lock_state()?;
                        let fh = state.alloc_fh();
                        state.open_handles.insert(
                            fh,
                            OpenHandleEntry {
                                ino: ino.0,
                                kind: OpenHandleKind::Synced {
                                    item_id: item.id.clone(),
                                    opened_cache: None,
                                    working_file: Some(work_path),
                                    dirty: true,
                                    working_size: 0,
                                    append,
                                    writable: true,
                                },
                            },
                        );
                        state.dirty_item_handles.insert(item.id.clone(), fh);
                        fh
                    };
                    return Ok(OpenResponse::new(FileHandle(fh), FopenFlags::empty()));
                }

                // If locally staged or locally open/dirty, zero remote metadata check needed on open.
                let has_local_payload = item.staged_payload_path.is_some()
                    || self
                        .lock_state()?
                        .active_dirty_working_file(&item.id)
                        .is_some();

                let opened_cache = if has_local_payload || is_local_temp_id(&item.id) {
                    None
                } else {
                    match self.access_provider.current_access() {
                        AccessState::Online { access_token } => {
                            let res = self
                                .run_interruptible(context, async {
                                    self.content_cache
                                        .open_file(
                                            &item.id,
                                            ReadMode::Online {
                                                access_token: &access_token,
                                            },
                                        )
                                        .await
                                        .map_err(drive_err_to_errno)
                                })
                                .await;
                            match res {
                                Ok(opened) => Some(opened),
                                Err(Errno::EINTR) => return Err(Errno::EINTR),
                                Err(Errno::ETIMEDOUT) => return Err(Errno::ETIMEDOUT),
                                Err(Errno::ENOENT) => return Err(Errno::ENOENT),
                                Err(Errno::EIO) if self.sleep_guard.is_sleeping() => {
                                    // While preparing for sleep, still allow opening already-offline/cached files.
                                    self.content_cache
                                        .open_file(&item.id, ReadMode::Offline)
                                        .await
                                        .ok()
                                }
                                Err(_) => {
                                    // Network/transport failure: gracefully degrade to offline handle.
                                    self.content_cache
                                        .open_file(&item.id, ReadMode::Offline)
                                        .await
                                        .ok()
                                }
                            }
                        }
                        AccessState::Offline => self
                            .content_cache
                            .open_file(&item.id, ReadMode::Offline)
                            .await
                            .ok(),
                    }
                };

                let fh = {
                    let mut state = self.lock_state()?;
                    let fh = state.alloc_fh();
                    state.open_handles.insert(
                        fh,
                        OpenHandleEntry {
                            ino: ino.0,
                            kind: OpenHandleKind::Synced {
                                item_id: item.id.clone(),
                                opened_cache,
                                working_file: None,
                                dirty: false,
                                working_size: item.size_bytes,
                                append,
                                writable,
                            },
                        },
                    );
                    fh
                };
                Ok(OpenResponse::new(FileHandle(fh), FopenFlags::empty()))
            }
        }
    }

    async fn read(
        &self,
        context: &RequestContext,
        _ino: INodeNo,
        file_handle: FileHandle,
        offset: u64,
        size: u32,
        _flags: OpenFlags,
        _lock_owner: Option<LockOwner>,
    ) -> FuseResult<ReadResponse> {
        let handle_kind = {
            let state = self.lock_state()?;
            state
                .open_handles
                .get(&file_handle.0)
                .map(|h| h.kind.clone())
                .ok_or(Errno::EBADF)?
        };

        match handle_kind {
            OpenHandleKind::VirtualFile { data } => {
                let start = usize::try_from(offset)
                    .unwrap_or(data.len())
                    .min(data.len());
                let end = start.saturating_add(size as usize).min(data.len());
                Ok(ReadResponse::new(data[start..end].to_vec()))
            }
            OpenHandleKind::LocalFile { path, .. } => {
                let buf = read_file_slice(&path, offset, size as usize)?;
                Ok(ReadResponse::new(buf))
            }
            OpenHandleKind::Synced {
                item_id,
                opened_cache,
                working_file,
                ..
            } => {
                let resolved_id = self.resolve_mapped_id(&item_id);

                // 1. Read from this handle's active working file if present.
                if let Some(work_path) = working_file {
                    let buf = read_file_slice(&work_path, offset, size as usize)?;
                    return Ok(ReadResponse::new(buf));
                }

                // 2. Read from another open dirty handle on the same item, if present.
                if let Some((dirty_path, _)) =
                    self.lock_state()?.active_dirty_working_file(&resolved_id)
                {
                    let buf = read_file_slice(&dirty_path, offset, size as usize)?;
                    return Ok(ReadResponse::new(buf));
                }

                // 3. Read from staged Pending Change payload if present.
                let tree = self.load_tree()?;
                let item = tree.items_by_id.get(&resolved_id);
                if let Some(staged) = item.and_then(|i| i.staged_payload_path.as_ref()) {
                    let buf = read_file_slice(staged, offset, size as usize)?;
                    return Ok(ReadResponse::new(buf));
                }

                // 4. Invoke ReadGuard (e.g. Ticket #1294 thumbnailer guard) inside interruptible wait!
                let hydration_state = self
                    .content_cache
                    .item_state(&resolved_id)
                    .unwrap_or(outpost_drive_core::content::ItemHydrationState::OnlineOnly);
                let rel_path = item.map(|i| i.rel_path.as_str()).unwrap_or("");
                let item_size = item
                    .map(|i| i.size_bytes)
                    .or_else(|| opened_cache.as_ref().map(|o| o.size_bytes))
                    .unwrap_or(0);
                let mime_type = item.and_then(|i| i.mime_type.as_deref());

                let decision = self
                    .run_interruptible(context, async {
                        let guard_ctx = ReadGuardContext {
                            pid: context.pid(),
                            uid: context.uid(),
                            item_id: &resolved_id,
                            rel_path,
                            size_bytes: item_size,
                            offset,
                            len: size,
                            hydration_state,
                            mime_type,
                        };
                        Ok(self.read_guard.check_read(guard_ctx).await)
                    })
                    .await?;

                if let ReadGuardDecision::Deny(errno_code) = decision {
                    return Err(Errno::from_i32(errno_code));
                }

                // 5. Read via ContentCache (durable offline -> auto-cache -> Range download).
                let access = self.access_provider.current_access();
                match access {
                    AccessState::Online { access_token } => {
                        let mut maybe_opened = opened_cache;
                        let read_res = self
                            .run_interruptible(context, async {
                                if let Some(opened) = maybe_opened.as_mut() {
                                    self.content_cache
                                        .read_opened_range(
                                            opened,
                                            offset,
                                            size as usize,
                                            ReadMode::Online {
                                                access_token: &access_token,
                                            },
                                        )
                                        .await
                                        .map_err(drive_err_to_errno)
                                } else {
                                    let mut opened = self
                                        .content_cache
                                        .open_file(
                                            &resolved_id,
                                            ReadMode::Online {
                                                access_token: &access_token,
                                            },
                                        )
                                        .await
                                        .map_err(drive_err_to_errno)?;
                                    let bytes = self
                                        .content_cache
                                        .read_opened_range(
                                            &mut opened,
                                            offset,
                                            size as usize,
                                            ReadMode::Online {
                                                access_token: &access_token,
                                            },
                                        )
                                        .await
                                        .map_err(drive_err_to_errno)?;
                                    maybe_opened = Some(opened);
                                    Ok(bytes)
                                }
                            })
                            .await;

                        match read_res {
                            Ok(bytes) => {
                                if let Some(updated_opened) = maybe_opened {
                                    if let Ok(mut state) = self.lock_state() {
                                        if let Some(OpenHandleEntry {
                                            kind:
                                                OpenHandleKind::Synced {
                                                    opened_cache: slot, ..
                                                },
                                            ..
                                        }) = state.open_handles.get_mut(&file_handle.0)
                                        {
                                            *slot = Some(updated_opened);
                                        }
                                    }
                                }
                                Ok(ReadResponse::new(bytes))
                            }
                            Err(Errno::EINTR) => Err(Errno::EINTR),
                            Err(Errno::ETIMEDOUT) => Err(Errno::ETIMEDOUT),
                            Err(err) => {
                                // If sleep cancelled the network wait, still serve locally cached/offline
                                // blocks without network, otherwise fail fast with `err` (`EIO`).
                                let offline_try = if let Some(mut opened) = maybe_opened {
                                    self.content_cache
                                        .read_opened_range(
                                            &mut opened,
                                            offset,
                                            size as usize,
                                            ReadMode::Offline,
                                        )
                                        .await
                                } else {
                                    self.content_cache
                                        .read_range(
                                            &resolved_id,
                                            offset,
                                            size as usize,
                                            ReadMode::Offline,
                                        )
                                        .await
                                };
                                match offline_try {
                                    Ok(bytes) => Ok(ReadResponse::new(bytes)),
                                    Err(_) => Err(err),
                                }
                            }
                        }
                    }
                    AccessState::Offline => {
                        let bytes = if let Some(mut opened) = opened_cache {
                            self.content_cache
                                .read_opened_range(
                                    &mut opened,
                                    offset,
                                    size as usize,
                                    ReadMode::Offline,
                                )
                                .await
                                .map_err(drive_err_to_errno)?
                        } else {
                            self.content_cache
                                .read_range(&resolved_id, offset, size as usize, ReadMode::Offline)
                                .await
                                .map_err(drive_err_to_errno)?
                        };
                        Ok(ReadResponse::new(bytes))
                    }
                }
            }
        }
    }

    async fn write(
        &self,
        context: &RequestContext,
        _ino: INodeNo,
        file_handle: FileHandle,
        offset: u64,
        data: WriteData,
        _write_flags: WriteFlags,
        _flags: OpenFlags,
        _lock_owner: Option<LockOwner>,
    ) -> FuseResult<u32> {
        let handle_kind = {
            let state = self.lock_state()?;
            state
                .open_handles
                .get(&file_handle.0)
                .map(|h| h.kind.clone())
                .ok_or(Errno::EBADF)?
        };

        match handle_kind {
            OpenHandleKind::VirtualFile { .. } => Err(Errno::EROFS),
            OpenHandleKind::LocalFile {
                path,
                append,
                writable,
            } => {
                if !writable {
                    return Err(Errno::EBADF);
                }
                let file = OpenOptions::new()
                    .write(true)
                    .open(&path)
                    .map_err(io_err_to_errno)?;
                let write_offset = if append {
                    file.metadata().map_err(io_err_to_errno)?.len()
                } else {
                    offset
                };
                file.write_all_at(data.as_ref(), write_offset)
                    .map_err(io_err_to_errno)?;
                u32::try_from(data.len()).map_err(|_| Errno::EFBIG)
            }
            OpenHandleKind::Synced {
                item_id,
                working_file,
                append,
                writable,
                ..
            } => {
                if !writable {
                    return Err(Errno::EBADF);
                }
                let resolved_id = self.resolve_mapped_id(&item_id);
                let work_path = if let Some(path) = working_file {
                    path
                } else {
                    // Lazy materialization on first write (for O_RDWR / O_APPEND / partial write).
                    let tree = self.load_tree()?;
                    let existing_bytes = if let Some(item) = tree.items_by_id.get(&resolved_id) {
                        self.read_full_synced_bytes(context, item).await?
                    } else {
                        Vec::new()
                    };
                    self.create_working_file(&existing_bytes)?
                };

                let file = OpenOptions::new()
                    .write(true)
                    .open(&work_path)
                    .map_err(io_err_to_errno)?;
                let cur_len = file.metadata().map_err(io_err_to_errno)?.len();
                let write_offset = if append { cur_len } else { offset };
                file.write_all_at(data.as_ref(), write_offset)
                    .map_err(io_err_to_errno)?;
                let new_len = cur_len.max(write_offset.saturating_add(data.len() as u64));

                {
                    let mut state = self.lock_state()?;
                    if let Some(OpenHandleEntry {
                        kind:
                            OpenHandleKind::Synced {
                                working_file: slot,
                                working_size,
                                dirty,
                                ..
                            },
                        ..
                    }) = state.open_handles.get_mut(&file_handle.0)
                    {
                        *slot = Some(work_path);
                        *working_size = new_len;
                        *dirty = true;
                    }
                    state.dirty_item_handles.insert(resolved_id, file_handle.0);
                }

                u32::try_from(data.len()).map_err(|_| Errno::EFBIG)
            }
        }
    }

    async fn flush(
        &self,
        _context: &RequestContext,
        _ino: INodeNo,
        file_handle: FileHandle,
        _lock_owner: LockOwner,
    ) -> FuseResult<()> {
        self.commit_handle_if_dirty(file_handle.0)
    }

    async fn fsync(
        &self,
        _context: &RequestContext,
        _ino: INodeNo,
        file_handle: FileHandle,
        _datasync: bool,
    ) -> FuseResult<()> {
        self.commit_handle_if_dirty(file_handle.0)?;
        let local_path = {
            let state = self.lock_state()?;
            match state.open_handles.get(&file_handle.0) {
                Some(OpenHandleEntry {
                    kind: OpenHandleKind::LocalFile { path, .. },
                    ..
                }) => Some(path.clone()),
                _ => None,
            }
        };
        if let Some(path) = local_path {
            if let Ok(file) = File::open(&path) {
                let _ = file.sync_all();
            }
        }
        Ok(())
    }

    async fn release(
        &self,
        _ino: INodeNo,
        file_handle: FileHandle,
        _flags: OpenFlags,
        _lock_owner: Option<LockOwner>,
        _flush: bool,
    ) -> FuseResult<()> {
        let _ = self.commit_handle_if_dirty(file_handle.0);
        let cleanup_path = {
            let mut state = self.lock_state()?;
            let removed = state.open_handles.remove(&file_handle.0);
            if let Some(OpenHandleEntry {
                kind:
                    OpenHandleKind::Synced {
                        item_id,
                        working_file,
                        ..
                    },
                ..
            }) = removed
            {
                if state.dirty_item_handles.get(&item_id) == Some(&file_handle.0) {
                    state.dirty_item_handles.remove(&item_id);
                }
                working_file
            } else {
                None
            }
        };
        if let Some(path) = cleanup_path {
            let _ = fs::remove_file(path);
        }
        Ok(())
    }

    async fn unlink(
        &self,
        _context: &RequestContext,
        parent: INodeNo,
        name: &OsStr,
    ) -> FuseResult<()> {
        let name_str = validate_os_name(name)?;
        let tree = self.load_tree()?;
        let parent_info = self.parent_context(parent.0, &tree)?;

        if parent == INodeNo::ROOT && self.find_virtual_root_file(name_str).is_some() {
            return Err(Errno::EROFS);
        }

        let child_rel = join_rel_path(&parent_info.rel_path, name_str);
        let zone = classify_zone(&child_rel, parent_info.zone);

        match zone {
            PathZone::LocalTrash => {
                let disk_path = self.disk_path_for_trash(&child_rel)?;
                let meta = fs::symlink_metadata(&disk_path).map_err(io_err_to_errno)?;
                if meta.is_dir() {
                    return Err(Errno::EISDIR);
                }
                fs::remove_file(&disk_path).map_err(io_err_to_errno)?;
                let mut state = self.lock_state()?;
                if let Some(&ino) = state.trash_path_to_ino.get(&child_rel) {
                    state.mark_unlinked(ino, 0, SystemTime::now(), None);
                }
                Ok(())
            }
            PathZone::LocalIgnored => {
                let disk_path = self.disk_path_for_ignored(&child_rel)?;
                let meta = fs::symlink_metadata(&disk_path).map_err(io_err_to_errno)?;
                if meta.is_dir() {
                    return Err(Errno::EISDIR);
                }
                fs::remove_file(&disk_path).map_err(io_err_to_errno)?;
                let mut state = self.lock_state()?;
                if let Some(&ino) = state.ignored_path_to_ino.get(&child_rel) {
                    state.mark_unlinked(ino, 0, SystemTime::now(), None);
                }
                Ok(())
            }
            PathZone::Synced => {
                let parent_id = parent_info.synced_parent_id.as_deref().unwrap_or("");
                let item = tree.find_child(parent_id, name_str).ok_or(Errno::ENOENT)?;
                if item.is_dir {
                    return Err(Errno::EISDIR);
                }
                let _ = self
                    .offline_engine
                    .queue_trash(&item.id)
                    .map_err(drive_err_to_errno)?;
                let mut state = self.lock_state()?;
                if let Some(&ino) = state.item_id_to_ino.get(&item.id) {
                    state.mark_unlinked(ino, item.size_bytes, item.modified_at, None);
                }
                Ok(())
            }
        }
    }

    async fn rmdir(
        &self,
        _context: &RequestContext,
        parent: INodeNo,
        name: &OsStr,
    ) -> FuseResult<()> {
        let name_str = validate_os_name(name)?;
        let tree = self.load_tree()?;
        let parent_info = self.parent_context(parent.0, &tree)?;

        let child_rel = join_rel_path(&parent_info.rel_path, name_str);
        let zone = classify_zone(&child_rel, parent_info.zone);

        match zone {
            PathZone::LocalTrash => {
                let disk_path = self.disk_path_for_trash(&child_rel)?;
                let meta = fs::symlink_metadata(&disk_path).map_err(io_err_to_errno)?;
                if !meta.is_dir() {
                    return Err(Errno::ENOTDIR);
                }
                fs::remove_dir(&disk_path).map_err(io_err_to_errno)?;
                let mut state = self.lock_state()?;
                if let Some(&ino) = state.trash_path_to_ino.get(&child_rel) {
                    state.mark_unlinked(ino, 0, SystemTime::now(), None);
                }
                Ok(())
            }
            PathZone::LocalIgnored => {
                let disk_path = self.disk_path_for_ignored(&child_rel)?;
                let meta = fs::symlink_metadata(&disk_path).map_err(io_err_to_errno)?;
                if !meta.is_dir() {
                    return Err(Errno::ENOTDIR);
                }
                fs::remove_dir(&disk_path).map_err(io_err_to_errno)?;
                let mut state = self.lock_state()?;
                if let Some(&ino) = state.ignored_path_to_ino.get(&child_rel) {
                    state.mark_unlinked(ino, 0, SystemTime::now(), None);
                }
                Ok(())
            }
            PathZone::Synced => {
                let parent_id = parent_info.synced_parent_id.as_deref().unwrap_or("");
                let item = tree.find_child(parent_id, name_str).ok_or(Errno::ENOENT)?;
                if !item.is_dir {
                    return Err(Errno::ENOTDIR);
                }
                if !tree.children_of(&item.id).is_empty()
                    || self.has_local_ignored_children(&item.rel_path)
                {
                    return Err(Errno::ENOTEMPTY);
                }
                let _ = self
                    .offline_engine
                    .queue_trash(&item.id)
                    .map_err(drive_err_to_errno)?;
                // Remove empty shadow directory in local_ignored_dir if one existed.
                if let Ok(shadow_dir) = self.disk_path_for_ignored(&item.rel_path) {
                    let _ = fs::remove_dir(shadow_dir);
                }
                let mut state = self.lock_state()?;
                if let Some(&ino) = state.item_id_to_ino.get(&item.id) {
                    state.mark_unlinked(ino, 0, item.modified_at, None);
                }
                Ok(())
            }
        }
    }

    async fn rename(
        &self,
        context: &RequestContext,
        parent: INodeNo,
        name: &OsStr,
        new_parent: INodeNo,
        new_name: &OsStr,
        flags: RenameFlags,
        _owner: Option<Owner>,
    ) -> FuseResult<()> {
        if flags.intersects(RenameFlags::RENAME_EXCHANGE | RenameFlags::RENAME_WHITEOUT) {
            return Err(Errno::EINVAL);
        }
        let no_replace = flags.contains(RenameFlags::RENAME_NOREPLACE);

        let src_name = validate_os_name(name)?;
        let dst_name = validate_os_name(new_name)?;

        let tree = self.load_tree()?;
        let src_parent = self.parent_context(parent.0, &tree)?;
        let dst_parent = self.parent_context(new_parent.0, &tree)?;

        if (parent == INodeNo::ROOT && self.find_virtual_root_file(src_name).is_some())
            || (new_parent == INodeNo::ROOT && self.find_virtual_root_file(dst_name).is_some())
        {
            return Err(Errno::EROFS);
        }

        let src_rel = join_rel_path(&src_parent.rel_path, src_name);
        let dst_rel = join_rel_path(&dst_parent.rel_path, dst_name);
        let src_zone = classify_zone(&src_rel, src_parent.zone);
        let dst_zone = classify_zone(&dst_rel, dst_parent.zone);

        // Same path rename is a POSIX no-op (after confirming source exists).
        if src_rel == dst_rel {
            return Ok(());
        }

        match (src_zone, dst_zone) {
            // 1. FreeDesktop `.Trash-$UID/files/...` move of a SYNCED item -> Outpost server Trash!
            (PathZone::Synced, PathZone::LocalTrash) => {
                let src_parent_id = src_parent.synced_parent_id.as_deref().unwrap_or("");
                let src_item = tree
                    .find_child(src_parent_id, src_name)
                    .ok_or(Errno::ENOENT)?
                    .clone();
                let dst_disk = Self::ensure_local_parent_dir(&self.local_trash_dir, &dst_rel)?;
                if no_replace && dst_disk.exists() {
                    return Err(Errno::EEXIST);
                }

                // Flush any pending dirty writes before trashing? No need if trashing,
                // just drop dirty tracking and queue server Trash.
                if is_trash_files_entry(&dst_rel) || is_trash_path(&dst_rel) {
                    let _ = self
                        .offline_engine
                        .queue_trash(&src_item.id)
                        .map_err(drive_err_to_errno)?;
                }
                if src_item.is_dir {
                    if let Ok(shadow_dir) = self.disk_path_for_ignored(&src_item.rel_path) {
                        if shadow_dir.exists() {
                            let _ = fs::remove_dir_all(&shadow_dir);
                        }
                    }
                }

                // Create a zero-byte local stub so file managers immediately stat'ing
                // `.Trash-$UID/files/<name>` succeed without ESTALE while holding zero synced data.
                if dst_disk.is_dir() {
                    let _ = fs::remove_dir_all(&dst_disk);
                } else if dst_disk.exists() {
                    let _ = fs::remove_file(&dst_disk);
                }
                if src_item.is_dir {
                    fs::create_dir_all(&dst_disk).map_err(io_err_to_errno)?;
                } else {
                    OpenOptions::new()
                        .create(true)
                        .write(true)
                        .truncate(true)
                        .mode(0o600)
                        .open(&dst_disk)
                        .map_err(io_err_to_errno)?;
                }

                let mut state = self.lock_state()?;
                if let Some(&src_ino) = state.item_id_to_ino.get(&src_item.id) {
                    state.rebind_inode(
                        src_ino,
                        NodeKind::LocalTrash {
                            rel_path: dst_rel,
                            is_dir: src_item.is_dir,
                        },
                    );
                }
                Ok(())
            }

            // 2. Rename within `.Trash-$UID` (e.g. atomic `.trashinfo` writes) or ignored -> trash.
            (PathZone::LocalTrash, PathZone::LocalTrash) => {
                let src_disk = self.disk_path_for_trash(&src_rel)?;
                let dst_disk = Self::ensure_local_parent_dir(&self.local_trash_dir, &dst_rel)?;
                let meta = fs::symlink_metadata(&src_disk).map_err(io_err_to_errno)?;
                if no_replace && dst_disk.exists() {
                    return Err(Errno::EEXIST);
                }
                fs::rename(&src_disk, &dst_disk).map_err(io_err_to_errno)?;
                let mut state = self.lock_state()?;
                if let Some(&src_ino) = state.trash_path_to_ino.get(&src_rel) {
                    state.rebind_inode(
                        src_ino,
                        NodeKind::LocalTrash {
                            rel_path: dst_rel,
                            is_dir: meta.is_dir(),
                        },
                    );
                }
                Ok(())
            }
            (PathZone::LocalIgnored, PathZone::LocalTrash) => {
                let src_disk = self.disk_path_for_ignored(&src_rel)?;
                let dst_disk = Self::ensure_local_parent_dir(&self.local_trash_dir, &dst_rel)?;
                let meta = fs::symlink_metadata(&src_disk).map_err(io_err_to_errno)?;
                if no_replace && dst_disk.exists() {
                    return Err(Errno::EEXIST);
                }
                move_local_path(&src_disk, &dst_disk).map_err(io_err_to_errno)?;
                let mut state = self.lock_state()?;
                if let Some(&src_ino) = state.ignored_path_to_ino.get(&src_rel) {
                    state.rebind_inode(
                        src_ino,
                        NodeKind::LocalTrash {
                            rel_path: dst_rel,
                            is_dir: meta.is_dir(),
                        },
                    );
                }
                Ok(())
            }

            // 3. Rename strictly within local-only ignored layer (e.g. `.git/index.lock` -> `.git/index`).
            (PathZone::LocalIgnored, PathZone::LocalIgnored) => {
                let src_disk = self.disk_path_for_ignored(&src_rel)?;
                let dst_disk = Self::ensure_local_parent_dir(&self.local_ignored_dir, &dst_rel)?;
                let meta = fs::symlink_metadata(&src_disk).map_err(io_err_to_errno)?;
                if no_replace && dst_disk.exists() {
                    return Err(Errno::EEXIST);
                }
                fs::rename(&src_disk, &dst_disk).map_err(io_err_to_errno)?;
                let mut state = self.lock_state()?;
                if meta.is_dir() {
                    state.rewrite_ignored_prefix(&src_rel, &dst_rel);
                } else if let Some(&src_ino) = state.ignored_path_to_ino.get(&src_rel) {
                    state.rebind_inode(
                        src_ino,
                        NodeKind::LocalIgnored {
                            rel_path: dst_rel,
                            is_dir: false,
                        },
                    );
                }
                Ok(())
            }

            // 4. Local-only ignored temp file renamed onto a synced file (atomic editor save
            //    such as `note.md~` -> `note.md`, or promoting a temp file to a new synced file).
            (PathZone::LocalIgnored, PathZone::Synced) => {
                let src_disk = self.disk_path_for_ignored(&src_rel)?;
                let meta = fs::symlink_metadata(&src_disk).map_err(io_err_to_errno)?;
                if meta.is_dir() {
                    return Err(Errno::EXDEV);
                }
                let dst_parent_id = dst_parent.synced_parent_id.as_deref();
                let existing_dst = tree
                    .find_child(dst_parent_id.unwrap_or(""), dst_name)
                    .cloned();
                if no_replace && existing_dst.is_some() {
                    return Err(Errno::EEXIST);
                }
                let bytes = fs::read(&src_disk).map_err(io_err_to_errno)?;

                let target_item_id = match existing_dst {
                    Some(dst_item) => {
                        if dst_item.is_dir {
                            return Err(Errno::EISDIR);
                        }
                        self.offline_engine
                            .queue_atomic_save(None, &dst_item.id, Some(&bytes))
                            .map_err(drive_err_to_errno)?;
                        dst_item.id
                    }
                    None => {
                        let rec = self
                            .offline_engine
                            .queue_create_file(dst_parent_id, dst_name, &bytes)
                            .map_err(drive_err_to_errno)?;
                        rec.item_id.ok_or(Errno::EIO)?
                    }
                };
                let _ = fs::remove_file(&src_disk);

                let mut state = self.lock_state()?;
                if let Some(&src_ino) = state.ignored_path_to_ino.get(&src_rel) {
                    state.rebind_inode(
                        src_ino,
                        NodeKind::Synced {
                            item_id: target_item_id,
                            is_dir: false,
                        },
                    );
                }
                Ok(())
            }

            // 5. Synced file renamed to an ignored filename (e.g. `mv doc.md doc.md~`):
            //    preserve bytes locally in ignored layer and Trash the synced server item.
            (PathZone::Synced, PathZone::LocalIgnored) => {
                let src_parent_id = src_parent.synced_parent_id.as_deref().unwrap_or("");
                let src_item = tree
                    .find_child(src_parent_id, src_name)
                    .ok_or(Errno::ENOENT)?
                    .clone();
                if src_item.is_dir {
                    return Err(Errno::EXDEV);
                }
                let dst_disk = Self::ensure_local_parent_dir(&self.local_ignored_dir, &dst_rel)?;
                if no_replace && dst_disk.exists() {
                    return Err(Errno::EEXIST);
                }
                self.flush_all_dirty_handles_for_item(&src_item.id)?;
                let bytes = self.read_full_synced_bytes(context, &src_item).await?;
                fs::write(&dst_disk, &bytes).map_err(io_err_to_errno)?;
                let _ = self
                    .offline_engine
                    .queue_trash(&src_item.id)
                    .map_err(drive_err_to_errno)?;

                let mut state = self.lock_state()?;
                if let Some(&src_ino) = state.item_id_to_ino.get(&src_item.id) {
                    state.rebind_inode(
                        src_ino,
                        NodeKind::LocalIgnored {
                            rel_path: dst_rel,
                            is_dir: false,
                        },
                    );
                }
                Ok(())
            }

            // 6. LocalTrash -> Synced or LocalIgnored (e.g. restoring out of local trash stub).
            (PathZone::LocalTrash, PathZone::Synced) => {
                let src_disk = self.disk_path_for_trash(&src_rel)?;
                let meta = fs::symlink_metadata(&src_disk).map_err(io_err_to_errno)?;
                if meta.is_dir() {
                    return Err(Errno::EXDEV);
                }
                let dst_parent_id = dst_parent.synced_parent_id.as_deref();
                let existing_dst = tree
                    .find_child(dst_parent_id.unwrap_or(""), dst_name)
                    .cloned();
                if no_replace && existing_dst.is_some() {
                    return Err(Errno::EEXIST);
                }
                let bytes = fs::read(&src_disk).map_err(io_err_to_errno)?;
                let target_item_id = match existing_dst {
                    Some(dst_item) => {
                        if dst_item.is_dir {
                            return Err(Errno::EISDIR);
                        }
                        self.offline_engine
                            .queue_atomic_save(None, &dst_item.id, Some(&bytes))
                            .map_err(drive_err_to_errno)?;
                        dst_item.id
                    }
                    None => {
                        let rec = self
                            .offline_engine
                            .queue_create_file(dst_parent_id, dst_name, &bytes)
                            .map_err(drive_err_to_errno)?;
                        rec.item_id.ok_or(Errno::EIO)?
                    }
                };
                let _ = fs::remove_file(&src_disk);
                let mut state = self.lock_state()?;
                if let Some(&src_ino) = state.trash_path_to_ino.get(&src_rel) {
                    state.rebind_inode(
                        src_ino,
                        NodeKind::Synced {
                            item_id: target_item_id,
                            is_dir: false,
                        },
                    );
                }
                Ok(())
            }
            (PathZone::LocalTrash, PathZone::LocalIgnored) => {
                let src_disk = self.disk_path_for_trash(&src_rel)?;
                let dst_disk = Self::ensure_local_parent_dir(&self.local_ignored_dir, &dst_rel)?;
                let meta = fs::symlink_metadata(&src_disk).map_err(io_err_to_errno)?;
                if no_replace && dst_disk.exists() {
                    return Err(Errno::EEXIST);
                }
                move_local_path(&src_disk, &dst_disk).map_err(io_err_to_errno)?;
                let mut state = self.lock_state()?;
                if let Some(&src_ino) = state.trash_path_to_ino.get(&src_rel) {
                    state.rebind_inode(
                        src_ino,
                        NodeKind::LocalIgnored {
                            rel_path: dst_rel,
                            is_dir: meta.is_dir(),
                        },
                    );
                }
                Ok(())
            }

            // 7. Synced -> Synced rename / move / ATOMIC EDITOR SAVE COALESCING!
            (PathZone::Synced, PathZone::Synced) => {
                let src_parent_id = src_parent.synced_parent_id.as_deref().unwrap_or("");
                let dst_parent_id = dst_parent.synced_parent_id.as_deref();
                let dst_parent_key = dst_parent_id.unwrap_or("");

                let src_item = tree
                    .find_child(src_parent_id, src_name)
                    .ok_or(Errno::ENOENT)?
                    .clone();
                let dst_item = tree.find_child(dst_parent_key, dst_name).cloned();

                if no_replace && dst_item.is_some() {
                    return Err(Errno::EEXIST);
                }

                // Flush any still-open dirty writes on `src_item` so atomic save sees final bytes.
                if !src_item.is_dir {
                    self.flush_all_dirty_handles_for_item(&src_item.id)?;
                }

                match dst_item {
                    Some(existing_dst) => {
                        if src_item.id == existing_dst.id {
                            return Ok(());
                        }
                        if src_item.is_dir && !existing_dst.is_dir {
                            return Err(Errno::ENOTDIR);
                        }
                        if !src_item.is_dir && existing_dst.is_dir {
                            return Err(Errno::EISDIR);
                        }
                        if src_item.is_dir && existing_dst.is_dir {
                            if !tree.children_of(&existing_dst.id).is_empty()
                                || self.has_local_ignored_children(&existing_dst.rel_path)
                            {
                                return Err(Errno::ENOTEMPTY);
                            }
                            let _ = self
                                .offline_engine
                                .queue_trash(&existing_dst.id)
                                .map_err(drive_err_to_errno)?;
                            self.apply_synced_move_and_rename(
                                &src_item,
                                src_parent_id,
                                dst_parent_id,
                                dst_name,
                                &tree,
                            )?;
                            self.relocate_ignored_shadow_dir(&src_item.rel_path, &dst_rel);
                            return Ok(());
                        }

                        // Regular file renamed over an existing regular file:
                        // Coalesce into an in-place update preserving `existing_dst.id`
                        // and all active `Share Link`s (Obsidian / LibreOffice / VS Code)!
                        let refreshed_tree = self.load_tree()?;
                        let refreshed_src = refreshed_tree
                            .items_by_id
                            .get(&src_item.id)
                            .unwrap_or(&src_item);

                        match self.read_full_synced_bytes(context, refreshed_src).await {
                            Ok(bytes) => {
                                self.offline_engine
                                    .queue_atomic_save(
                                        Some(&src_item.id),
                                        &existing_dst.id,
                                        Some(&bytes),
                                    )
                                    .map_err(drive_err_to_errno)?;

                                // Linux kernel VFS moves the destination dentry to point to
                                // `src_ino`, so rebind `src_ino` -> `existing_dst.id`!
                                let mut state = self.lock_state()?;
                                if let Some(&src_ino) = state.item_id_to_ino.get(&src_item.id) {
                                    state.rebind_inode(
                                        src_ino,
                                        NodeKind::Synced {
                                            item_id: existing_dst.id.clone(),
                                            is_dir: false,
                                        },
                                    );
                                }
                                Ok(())
                            }
                            Err(Errno::EINTR) => Err(Errno::EINTR),
                            Err(Errno::ETIMEDOUT) => Err(Errno::ETIMEDOUT),
                            Err(_) => {
                                // Offline fallback when `src_item` is cloud-only and cannot be
                                // read: trash `existing_dst` and move/rename `src_item`.
                                let _ = self
                                    .offline_engine
                                    .queue_trash(&existing_dst.id)
                                    .map_err(drive_err_to_errno)?;
                                self.apply_synced_move_and_rename(
                                    &src_item,
                                    src_parent_id,
                                    dst_parent_id,
                                    dst_name,
                                    &tree,
                                )
                            }
                        }
                    }
                    None => {
                        self.apply_synced_move_and_rename(
                            &src_item,
                            src_parent_id,
                            dst_parent_id,
                            dst_name,
                            &tree,
                        )?;
                        if src_item.is_dir {
                            self.relocate_ignored_shadow_dir(&src_item.rel_path, &dst_rel);
                        }
                        Ok(())
                    }
                }
            }
        }
    }

    async fn readdir(
        &self,
        _context: &RequestContext,
        ino: INodeNo,
        _file_handle: FileHandle,
        offset: u64,
        mut builder: DirEntListBuilder,
    ) -> FuseResult<DirEntList> {
        let kind = self.resolve_node_kind(ino.0)?;
        let tree = self.load_tree()?;

        let mut entries: Vec<(String, INodeNo, FileType)> = vec![
            (".".to_string(), ino, FileType::Directory),
            ("..".to_string(), INodeNo::ROOT, FileType::Directory),
        ];

        match kind {
            NodeKind::Root => {
                let mut seen_names: BTreeMap<String, (INodeNo, FileType)> = BTreeMap::new();

                // 1. Virtual root files (e.g. `.trackerignore`).
                for vfile in self.virtual_entries.root_virtual_files() {
                    let vino = self.lock_state()?.get_or_insert_virtual(&vfile.name, false);
                    seen_names.insert(vfile.name, (INodeNo(vino), FileType::RegularFile));
                }

                // 2. Effective synced root children.
                let synced_children = tree.children_of("");
                if offset == 0 {
                    let remote_children: Vec<RemoteDriveItem> = synced_children
                        .iter()
                        .filter_map(|c| c.remote.clone())
                        .collect();
                    self.read_guard.on_readdir("", &remote_children);
                }
                for child in synced_children {
                    let cino =
                        self.lock_state()?
                            .get_or_insert_synced(&child.id, child.is_dir, false);
                    let ftype = if child.is_dir {
                        FileType::Directory
                    } else {
                        FileType::RegularFile
                    };
                    seen_names.insert(child.name.clone(), (INodeNo(cino), ftype));
                }

                // 3. Local-only ignored entries at root.
                for (name, is_dir) in self.list_local_dir_names(&self.local_ignored_dir) {
                    if !is_ignored_path(&name) || seen_names.contains_key(&name) {
                        continue;
                    }
                    let cino = self
                        .lock_state()?
                        .get_or_insert_ignored(&name, is_dir, false);
                    let ftype = if is_dir {
                        FileType::Directory
                    } else {
                        FileType::RegularFile
                    };
                    seen_names.insert(name, (INodeNo(cino), ftype));
                }

                // 4. Local `.Trash-$UID` directories at root (never synced).
                for (name, is_dir) in self.list_local_dir_names(&self.local_trash_dir) {
                    if !is_trash_path(&name) || seen_names.contains_key(&name) {
                        continue;
                    }
                    let cino = self.lock_state()?.get_or_insert_trash(&name, is_dir, false);
                    let ftype = if is_dir {
                        FileType::Directory
                    } else {
                        FileType::RegularFile
                    };
                    seen_names.insert(name, (INodeNo(cino), ftype));
                }

                for (name, (cino, ftype)) in seen_names {
                    entries.push((name, cino, ftype));
                }
            }
            NodeKind::Synced { item_id, is_dir } => {
                if !is_dir {
                    return Err(Errno::ENOTDIR);
                }
                let item = tree.items_by_id.get(&item_id).ok_or(Errno::ENOENT)?;
                let mut seen_names: BTreeMap<String, (INodeNo, FileType)> = BTreeMap::new();

                let synced_children = tree.children_of(&item.id);
                if offset == 0 {
                    let remote_children: Vec<RemoteDriveItem> = synced_children
                        .iter()
                        .filter_map(|c| c.remote.clone())
                        .collect();
                    self.read_guard.on_readdir(&item.rel_path, &remote_children);
                }
                for child in synced_children {
                    let cino =
                        self.lock_state()?
                            .get_or_insert_synced(&child.id, child.is_dir, false);
                    let ftype = if child.is_dir {
                        FileType::Directory
                    } else {
                        FileType::RegularFile
                    };
                    seen_names.insert(child.name.clone(), (INodeNo(cino), ftype));
                }

                if let Ok(shadow_dir) = self.disk_path_for_ignored(&item.rel_path) {
                    for (name, is_dir) in self.list_local_dir_names(&shadow_dir) {
                        let child_rel = join_rel_path(&item.rel_path, &name);
                        if !is_ignored_path(&child_rel) || seen_names.contains_key(&name) {
                            continue;
                        }
                        let cino = self
                            .lock_state()?
                            .get_or_insert_ignored(&child_rel, is_dir, false);
                        let ftype = if is_dir {
                            FileType::Directory
                        } else {
                            FileType::RegularFile
                        };
                        seen_names.insert(name, (INodeNo(cino), ftype));
                    }
                }

                for (name, (cino, ftype)) in seen_names {
                    entries.push((name, cino, ftype));
                }
            }
            NodeKind::LocalIgnored { rel_path, is_dir } => {
                if !is_dir {
                    return Err(Errno::ENOTDIR);
                }
                let dir_path = self.disk_path_for_ignored(&rel_path)?;
                for (name, child_is_dir) in self.list_local_dir_names(&dir_path) {
                    let child_rel = join_rel_path(&rel_path, &name);
                    let cino =
                        self.lock_state()?
                            .get_or_insert_ignored(&child_rel, child_is_dir, false);
                    let ftype = if child_is_dir {
                        FileType::Directory
                    } else {
                        FileType::RegularFile
                    };
                    entries.push((name, INodeNo(cino), ftype));
                }
            }
            NodeKind::LocalTrash { rel_path, is_dir } => {
                if !is_dir {
                    return Err(Errno::ENOTDIR);
                }
                let dir_path = self.disk_path_for_trash(&rel_path)?;
                for (name, child_is_dir) in self.list_local_dir_names(&dir_path) {
                    let child_rel = join_rel_path(&rel_path, &name);
                    let cino =
                        self.lock_state()?
                            .get_or_insert_trash(&child_rel, child_is_dir, false);
                    let ftype = if child_is_dir {
                        FileType::Directory
                    } else {
                        FileType::RegularFile
                    };
                    entries.push((name, INodeNo(cino), ftype));
                }
            }
            NodeKind::VirtualFile { .. } | NodeKind::Unlinked { .. } => {
                return Err(Errno::ENOTDIR);
            }
        }

        for (idx, (name, child_ino, ftype)) in entries.into_iter().enumerate() {
            let entry_offset = (idx as u64) + 1;
            if entry_offset <= offset {
                continue;
            }
            if builder
                .add(entry_offset, OsString::from(name), child_ino, ftype)
                .is_err()
            {
                break;
            }
        }
        Ok(builder.build())
    }

    async fn statfs(&self, _context: &RequestContext, _ino: INodeNo) -> FuseResult<StatfsResponse> {
        let probe = &self.storage.paths().cache_dir;
        let mut resp = StatfsResponse::default();
        resp.namelen = 255;
        resp.bsize = BLOCK_SIZE;
        resp.frsize = BLOCK_SIZE;
        if let Ok(stat) = rustix::fs::statvfs(probe) {
            resp.blocks = stat.f_blocks;
            resp.bfree = stat.f_bfree;
            resp.bavail = stat.f_bavail;
            resp.files = stat.f_files;
            resp.ffree = stat.f_ffree;
            resp.bsize = u32::try_from(stat.f_bsize).unwrap_or(BLOCK_SIZE).max(1);
            resp.frsize = u32::try_from(stat.f_frsize).unwrap_or(BLOCK_SIZE).max(1);
        }
        Ok(resp)
    }

    async fn access(
        &self,
        _context: &RequestContext,
        ino: INodeNo,
        _mask: AccessFlags,
    ) -> FuseResult<()> {
        let _ = self.resolve_node_kind(ino.0)?;
        Ok(())
    }
}

impl OutpostFuseFs {
    fn apply_synced_move_and_rename(
        &self,
        src_item: &EffectiveSyncedItem,
        src_parent_id: &str,
        dst_parent_id: Option<&str>,
        dst_name: &str,
        tree: &EffectiveTree,
    ) -> FuseResult<()> {
        let dst_parent_key = dst_parent_id.unwrap_or("");
        let same_parent = src_parent_id == dst_parent_key;
        let same_name = src_item.name == dst_name;

        if same_parent && !same_name {
            self.offline_engine
                .queue_rename(&src_item.id, dst_name)
                .map_err(drive_err_to_errno)?;
        } else if !same_parent && same_name {
            self.offline_engine
                .queue_move(&src_item.id, dst_parent_id)
                .map_err(drive_err_to_errno)?;
        } else if !same_parent && !same_name {
            // Avoid intermediate name collision in destination parent when possible.
            let dst_has_src_name = tree.find_child(dst_parent_key, &src_item.name).is_some();
            let src_has_dst_name = tree.find_child(src_parent_id, dst_name).is_some();
            if dst_has_src_name && !src_has_dst_name {
                self.offline_engine
                    .queue_rename(&src_item.id, dst_name)
                    .map_err(drive_err_to_errno)?;
                self.offline_engine
                    .queue_move(&src_item.id, dst_parent_id)
                    .map_err(drive_err_to_errno)?;
            } else {
                self.offline_engine
                    .queue_move(&src_item.id, dst_parent_id)
                    .map_err(drive_err_to_errno)?;
                self.offline_engine
                    .queue_rename(&src_item.id, dst_name)
                    .map_err(drive_err_to_errno)?;
            }
        }
        Ok(())
    }

    fn relocate_ignored_shadow_dir(&self, old_rel: &str, new_rel: &str) {
        let Ok(src_dir) = self.disk_path_for_ignored(old_rel) else {
            return;
        };
        if !src_dir.exists() {
            return;
        }
        if let Ok(dst_dir) = Self::ensure_local_parent_dir(&self.local_ignored_dir, new_rel) {
            if fs::rename(&src_dir, &dst_dir).is_ok() {
                if let Ok(mut state) = self.lock_state() {
                    state.rewrite_ignored_prefix(old_rel, new_rel);
                }
            }
        }
    }
}

fn attr_from_response(
    fs_ref: &OutpostFuseFs,
    ino: u64,
    existing: &EffectiveSyncedItem,
    flags: OpenFlags,
) -> FileAttr {
    let trunc =
        (flags.0 & libc::O_TRUNC) != 0 && !matches!(flags.acc_mode(), OpenAccMode::O_RDONLY);
    if trunc {
        fs_ref.make_attr(
            ino,
            FileType::RegularFile,
            0,
            0,
            SystemTime::now(),
            FILE_PERM,
        )
    } else {
        fs_ref.attr_for_synced(ino, existing, None)
    }
}

trait UnwrapErrOr<E> {
    fn unwrap_err_or(self, fallback: E) -> E;
}

impl<T, E> UnwrapErrOr<E> for std::result::Result<T, E> {
    fn unwrap_err_or(self, fallback: E) -> E {
        match self {
            Ok(_) => fallback,
            Err(e) => e,
        }
    }
}

fn validate_os_name(name: &OsStr) -> FuseResult<&str> {
    let s = name.to_str().ok_or(Errno::EINVAL)?;
    if s.is_empty() || s == "." || s == ".." || s.contains('/') || s.contains('\0') {
        return Err(Errno::EINVAL);
    }
    Ok(s)
}

fn join_rel_path(parent_rel: &str, name: &str) -> String {
    if parent_rel.is_empty() {
        name.to_string()
    } else {
        format!("{parent_rel}/{name}")
    }
}

fn safe_join_rel(base: &Path, rel: &str) -> FuseResult<PathBuf> {
    let mut out = base.to_path_buf();
    for seg in rel.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." || seg.contains('\0') {
            return Err(Errno::EINVAL);
        }
        out.push(seg);
    }
    Ok(out)
}

fn read_file_slice(path: &Path, offset: u64, len: usize) -> FuseResult<Vec<u8>> {
    let file = File::open(path).map_err(io_err_to_errno)?;
    let file_len = file.metadata().map_err(io_err_to_errno)?.len();
    if offset >= file_len || len == 0 {
        return Ok(Vec::new());
    }
    let to_read = (file_len - offset).min(len as u64) as usize;
    let mut buf = vec![0u8; to_read];
    let mut filled = 0usize;
    while filled < to_read {
        let n = file
            .read_at(&mut buf[filled..], offset.saturating_add(filled as u64))
            .map_err(io_err_to_errno)?;
        if n == 0 {
            break;
        }
        filled += n;
    }
    buf.truncate(filled);
    Ok(buf)
}

fn move_local_path(src: &Path, dst: &Path) -> io::Result<()> {
    match fs::rename(src, dst) {
        Ok(()) => Ok(()),
        Err(err) if err.raw_os_error() == Some(libc::EXDEV) => {
            if src.is_dir() {
                copy_dir_recursive(src, dst)?;
                fs::remove_dir_all(src)
            } else {
                fs::copy(src, dst)?;
                fs::remove_file(src)
            }
        }
        Err(err) => Err(err),
    }
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else {
            fs::copy(&from, &to)?;
        }
    }
    Ok(())
}

fn ensure_private_dir(path: &Path) -> io::Result<()> {
    fs::create_dir_all(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

fn clean_dir_entries(path: &Path) {
    if let Ok(rd) = fs::read_dir(path) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_dir() {
                let _ = fs::remove_dir_all(&p);
            } else {
                let _ = fs::remove_file(&p);
            }
        }
    }
}

fn io_err_to_errno(err: io::Error) -> Errno {
    if let Some(code) = err.raw_os_error() {
        return Errno::from_i32(code);
    }
    match err.kind() {
        io::ErrorKind::NotFound => Errno::ENOENT,
        io::ErrorKind::PermissionDenied => Errno::EACCES,
        io::ErrorKind::AlreadyExists => Errno::EEXIST,
        io::ErrorKind::InvalidInput => Errno::EINVAL,
        io::ErrorKind::TimedOut => Errno::ETIMEDOUT,
        io::ErrorKind::Interrupted => Errno::EINTR,
        _ => Errno::EIO,
    }
}

fn drive_err_to_errno(err: DriveError) -> Errno {
    match err {
        DriveError::ItemNotFound { .. } => Errno::ENOENT,
        DriveError::AccountLocked { .. } | DriveError::ContentStoreRevoked => Errno::EACCES,
        DriveError::InvalidConfig(_) => Errno::EINVAL,
        DriveError::Io { source, .. } => io_err_to_errno(source),
        DriveError::OfflineContentUnavailable { .. } => Errno::EIO,
        _ => Errno::EIO,
    }
}

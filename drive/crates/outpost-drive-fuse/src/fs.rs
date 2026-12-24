//! Linux FUSE3 `AsyncFilesystem` implementation for Outpost Drive (Ticket #1293 / ADR-0039).
//!
//! Implements:
//! - Accurate `st_blocks` (`0` for `online_only`, actual 512-byte blocks for cached/offline/pending/ignored)
//! - Atomic editor save coalescing (Obsidian, LibreOffice, VS Code temp-write+rename,
//!   `O_TRUNC` via `FUSE_ATOMIC_O_TRUNC`, and Vim/Emacs rename-to-backup + create/rename
//!   preserving stable `item_id` and active `Share Link`s)
//! - Shared reference-counted per-item working files with write/commit generation tracking
//!   and durable crash/error recovery (`<data_dir>/recovery/`)
//! - Real OS file descriptors (`Arc<File>`) on local-ignored & local-trash handles so
//!   open-then-unlink and open-then-rename work with full POSIX semantics
//! - Stable `opendir` / `readdir` / `releasedir` directory snapshots
//! - Cached `EffectiveTree` projection invalidated on local mutations, pending-op changes,
//!   and remote sync updates
//! - POSIX edges: `chmod`/`chown` return `0` (silent no-op), `utimensat` preserves `mtime`,
//!   internal `symlink()`/`link()` return `EOPNOTSUPP`, external host symlinks work natively
//! - Local-only non-synced ignore layer (`.git/`, `.DS_Store`, `*.swp`, `.~lock.*#`, `*~`, `#*#`)
//!   while `.obsidian/` and regular dotfiles sync normally
//! - `unlink`/`rmdir` on synced items AND FreeDesktop `.Trash-$UID/files/...` moves mapped
//!   directly to Outpost server Trash (`POST /api/v1/drive/trash` via `OfflineWriteEngine`),
//!   preserving any local-only `.git/`/ignored subtree inside local Trash and refusing
//!   0-byte stub restores
//! - Bounded interruptible FUSE waits via `RequestContext::interruptible` + `SleepGuard`
//!   (`org.freedesktop.login1.Manager.PrepareForSleep`) + configurable `io_timeout`,
//!   with seamless offline fallback for cached/`Available Offline` files
//! - Decoupled `ReadGuard` and `VirtualEntryProvider` seams for Ticket #1294

#![cfg(target_os = "linux")]

use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::fs::{self, File, FileTimes, OpenOptions};
use std::future::Future;
use std::io;
use std::os::unix::fs::{FileExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use fuser::asynchronous::{
    AsyncFilesystem, AttrResponse, DirEntList, DirEntListBuilder, EntryResponse, OpenResponse,
    ReadResponse, RequestContext, Result as FuseResult, SetAttr, StatfsResponse, WriteData,
};
use fuser::{
    AccessFlags, Errno, FileAttr, FileHandle, FileType, FopenFlags, Forget, Generation, INodeNo,
    InitFlags, KernelConfig, LockOwner, Mode, OpenAccMode, OpenFlags, Owner, RenameFlags,
    SecurityContext, TimeOrNow, WriteFlags,
};
use outpost_drive_core::content::{
    ContentCache, ItemHydrationState, OpenedFile, ReadMode, CACHE_BLOCK_SIZE,
};
use outpost_drive_core::ignore::is_ignored_path;
use outpost_drive_core::offline::{is_local_temp_id, OfflineWriteEngine};
use outpost_drive_core::storage::{AccountStorage, RemoteDriveItem};
use outpost_drive_core::DriveError;

use crate::hooks::{
    AccessProvider, AccessState, AllowAllReadGuard, ReadGuard, ReadGuardContext, ReadGuardDecision,
    VirtualEntryProvider, VirtualFileEntry,
};
use crate::indexer::TrackerIgnoreVirtualEntryProvider;
use crate::sleep::SleepGuard;
use crate::status::{build_directory_status_json, is_status_metadata_name};
use crate::trash::{is_trash_files_entry, is_trash_path};
use crate::tree::{
    bytes_to_stat_blocks, compute_synced_st_blocks, unix_secs_to_system_time, EffectiveSyncedItem,
    EffectiveTree,
};

const DIR_PERM: u16 = 0o755;
const FILE_PERM: u16 = 0o644;
const BLOCK_SIZE: u32 = 4096;
const GENERATION_ZERO: Generation = Generation(0);
const METADATA_TTL: Duration = Duration::ZERO;
const DEFAULT_BACKUP_RENAME_GRACE: Duration = Duration::from_secs(5);
const STUB_MARKER_DIR: &str = ".outpost-stubs";

/// Runtime options governing [`OutpostFuseFs`] behavior.
#[derive(Debug, Clone)]
pub struct FuseFsOptions {
    /// Maximum time any single remote network wait inside a FUSE request may block
    /// before failing with `ETIMEDOUT`.
    pub io_timeout: Duration,
    /// Grace window for Vim/Emacs backup-by-rename saves (`note.md -> note.md~` followed
    /// by creating or renaming into `note.md`) before an unclaimed vacated file is trashed.
    pub backup_rename_grace: Duration,
    /// Optional override for local-only ignored files (defaults to `<data_dir>/local-ignored`).
    pub local_ignored_dir: Option<PathBuf>,
    /// Optional override for local non-synced `.Trash-$UID` directory (defaults to `<data_dir>/local-trash`).
    pub local_trash_dir: Option<PathBuf>,
    /// Optional override for open working staging files (defaults to `<cache_dir>/open-handles`).
    pub open_handles_dir: Option<PathBuf>,
    /// Optional override for durable failed-commit recovery files (defaults to `<data_dir>/recovery`).
    pub recovery_dir: Option<PathBuf>,
}

impl Default for FuseFsOptions {
    fn default() -> Self {
        Self {
            io_timeout: Duration::from_secs(30),
            backup_rename_grace: DEFAULT_BACKUP_RENAME_GRACE,
            local_ignored_dir: None,
            local_trash_dir: None,
            open_handles_dir: None,
            recovery_dir: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum StatusDirScope {
    Root,
    SyncedDir { item_id: String },
    LocalIgnoredDir { rel_path: String },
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
    VirtualStatusFile {
        scope: StatusDirScope,
    },
    Unlinked {
        size: u64,
        mtime: SystemTime,
        backing_file: Option<Arc<File>>,
    },
}

#[derive(Debug, Clone)]
struct InodeEntry {
    kind: NodeKind,
    nlookup: u64,
}

/// Shared per-item working file owned by all active open write handles targeting the
/// same synced item. Prevents concurrent writers from overwriting each other and uses
/// monotonic `write_gen` / `committed_gen` counters so writes landing during a commit
/// are never dropped.
#[derive(Debug)]
struct SharedWorkingFile {
    path: PathBuf,
    file: File,
    size: u64,
    write_gen: u64,
    committed_gen: u64,
    ref_count: usize,
    orphaned: bool,
}

impl SharedWorkingFile {
    fn is_dirty(&self) -> bool {
        self.write_gen > self.committed_gen
    }
}

#[derive(Clone)]
enum OpenHandleKind {
    Synced {
        item_id: String,
        opened_cache: Option<OpenedFile>,
        working: Option<Arc<Mutex<SharedWorkingFile>>>,
        append: bool,
        writable: bool,
        /// Set when the underlying item was unlinked, trashed, or replaced so closing
        /// never queues a stale `OP_EDIT` while existing readers finish cleanly.
        orphaned: bool,
    },
    LocalFile {
        file: Arc<File>,
        append: bool,
        writable: bool,
    },
    VirtualFile {
        data: Arc<[u8]>,
    },
}

#[derive(Clone)]
struct OpenHandleEntry {
    ino: u64,
    kind: OpenHandleKind,
}

#[derive(Debug)]
struct VacatedReservation {
    item_id: String,
    expiry_task: Option<tokio::task::JoinHandle<()>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PendingFingerprintEntry {
    id: String,
    seq: i64,
    state: String,
    local_size_bytes: Option<u64>,
    name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TreeCacheKey {
    cursor_seq: i64,
    snapshot_complete: bool,
    invalidation_gen: u64,
    pending_fingerprint: Vec<PendingFingerprintEntry>,
}

struct CachedTree {
    key: TreeCacheKey,
    tree: Arc<EffectiveTree>,
}

struct OpenDirSnapshot {
    entries: Vec<(String, INodeNo, FileType)>,
}

struct FuseState {
    next_ino: u64,
    next_fh: u64,
    inodes: HashMap<u64, InodeEntry>,
    item_id_to_ino: HashMap<String, u64>,
    ignored_path_to_ino: HashMap<String, u64>,
    trash_path_to_ino: HashMap<String, u64>,
    virtual_name_to_ino: HashMap<String, u64>,
    status_scope_to_ino: HashMap<StatusDirScope, u64>,
    open_handles: HashMap<u64, OpenHandleEntry>,
    open_dirs: HashMap<u64, OpenDirSnapshot>,
    /// Shared active working files keyed by `item_id`.
    working_files: HashMap<String, Arc<Mutex<SharedWorkingFile>>>,
    /// Vacated synced paths awaiting potential immediate editor recreate (Vim/Emacs
    /// `note.md -> note.md~` backup-by-rename saves).
    vacated_by_path: HashMap<String, VacatedReservation>,
    vacated_item_ids: HashSet<String>,
    /// Local mtime overrides from `utimensat` (`cp -p`, `rsync`).
    mtime_overrides: HashMap<String, SystemTime>,
    /// Known synced folder `item_id -> rel_path` for relocating local-ignored subtrees
    /// when another device renames a folder remotely.
    known_folder_paths: HashMap<String, String>,
    /// Cached `EffectiveTree` projection to avoid O(N^2) SQLite reloads during `ls -l`.
    cached_tree: Option<CachedTree>,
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
            status_scope_to_ino: HashMap::new(),
            open_handles: HashMap::new(),
            open_dirs: HashMap::new(),
            working_files: HashMap::new(),
            vacated_by_path: HashMap::new(),
            vacated_item_ids: HashSet::new(),
            mtime_overrides: HashMap::new(),
            known_folder_paths: HashMap::new(),
            cached_tree: None,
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

    fn get_or_insert_virtual_status(&mut self, scope: StatusDirScope, add_lookup: bool) -> u64 {
        if let Some(&ino) = self.status_scope_to_ino.get(&scope) {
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
                kind: NodeKind::VirtualStatusFile {
                    scope: scope.clone(),
                },
                nlookup: u64::from(add_lookup),
            },
        );
        self.status_scope_to_ino.insert(scope, ino);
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
                NodeKind::VirtualStatusFile { scope } => {
                    if self.status_scope_to_ino.get(scope) == Some(&ino) {
                        self.status_scope_to_ino.remove(scope);
                    }
                }
                NodeKind::Root | NodeKind::Unlinked { .. } => {}
            }
        }
    }

    /// Marks all open handles and any active working file for `item_id` as orphaned so
    /// closing them never queues stale edits while existing readers continue reading.
    fn orphan_item_handles(&mut self, item_id: &str) {
        if let Some(wf) = self.working_files.remove(item_id) {
            if let Ok(mut guard) = wf.lock() {
                guard.orphaned = true;
            }
        }
        for handle in self.open_handles.values_mut() {
            if let OpenHandleKind::Synced {
                item_id: hid,
                orphaned,
                working,
                ..
            } = &mut handle.kind
            {
                if hid == item_id {
                    *orphaned = true;
                    if let Some(wf) = working {
                        if let Ok(mut guard) = wf.lock() {
                            guard.orphaned = true;
                        }
                    }
                }
            }
        }
    }

    /// Rebinds `ino` to a new [`NodeKind`] (used after POSIX `rename()` because the Linux
    /// kernel VFS moves the destination dentry to point at the source's inode number).
    /// When displacing an existing inode (`old_ino`), preserves `old_size` and `old_mtime`
    /// on the displaced inode so existing open readers never see premature EOF.
    fn rebind_inode(
        &mut self,
        ino: u64,
        new_kind: NodeKind,
        displaced_meta: Option<(u64, SystemTime)>,
    ) {
        self.detach_reverse_index(ino);
        let (fallback_size, fallback_mtime) = displaced_meta.unwrap_or((0, SystemTime::now()));
        match &new_kind {
            NodeKind::Synced { item_id, .. } => {
                if let Some(&old_ino) = self.item_id_to_ino.get(item_id) {
                    if old_ino != ino {
                        if let Some(old_entry) = self.inodes.get_mut(&old_ino) {
                            old_entry.kind = NodeKind::Unlinked {
                                size: fallback_size,
                                mtime: fallback_mtime,
                                backing_file: None,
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
                                size: fallback_size,
                                mtime: fallback_mtime,
                                backing_file: None,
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
                                size: fallback_size,
                                mtime: fallback_mtime,
                                backing_file: None,
                            };
                        }
                    }
                }
                self.trash_path_to_ino.insert(rel_path.clone(), ino);
            }
            NodeKind::VirtualFile { name } => {
                self.virtual_name_to_ino.insert(name.clone(), ino);
            }
            NodeKind::VirtualStatusFile { scope } => {
                self.status_scope_to_ino.insert(scope.clone(), ino);
            }
            NodeKind::Root | NodeKind::Unlinked { .. } => {}
        }
        if let Some(entry) = self.inodes.get_mut(&ino) {
            entry.kind = new_kind;
        }
    }

    fn mark_unlinked(
        &mut self,
        ino: u64,
        size: u64,
        mtime: SystemTime,
        backing_file: Option<Arc<File>>,
    ) {
        self.detach_reverse_index(ino);
        if let Some(entry) = self.inodes.get_mut(&ino) {
            entry.kind = NodeKind::Unlinked {
                size,
                mtime,
                backing_file,
            };
        }
    }

    fn maybe_reap_unlinked_inode(&mut self, ino: u64) {
        if ino == INodeNo::ROOT.0 {
            return;
        }
        let is_reapable = self
            .inodes
            .get(&ino)
            .is_some_and(|e| e.nlookup == 0 && matches!(e.kind, NodeKind::Unlinked { .. }));
        if !is_reapable {
            return;
        }
        let has_open_handle = self.open_handles.values().any(|h| h.ino == ino);
        if !has_open_handle {
            self.inodes.remove(&ino);
        }
    }

    fn active_working_size(&self, item_id: &str) -> Option<u64> {
        let wf = self.working_files.get(item_id)?;
        wf.lock().ok().map(|g| g.size)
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
        let affected_status: Vec<(StatusDirScope, u64)> = self
            .status_scope_to_ino
            .iter()
            .filter_map(|(scope, &ino)| match scope {
                StatusDirScope::LocalIgnoredDir { rel_path }
                    if rel_path == old_prefix || rel_path.starts_with(&old_slash) =>
                {
                    Some((scope.clone(), ino))
                }
                _ => None,
            })
            .collect();
        for (old_scope, ino) in affected_status {
            self.status_scope_to_ino.remove(&old_scope);
            if let StatusDirScope::LocalIgnoredDir { rel_path: old_p } = old_scope {
                let new_p = if old_p == old_prefix {
                    new_prefix.to_string()
                } else {
                    format!("{new_prefix}/{}", &old_p[old_slash.len()..])
                };
                let new_scope = StatusDirScope::LocalIgnoredDir { rel_path: new_p };
                self.status_scope_to_ino.insert(new_scope.clone(), ino);
                if let Some(entry) = self.inodes.get_mut(&ino) {
                    entry.kind = NodeKind::VirtualStatusFile { scope: new_scope };
                }
            }
        }
    }

    pub(crate) fn ino_for_item_id(&self, item_id: &str) -> Option<u64> {
        self.item_id_to_ino.get(item_id).copied()
    }
}

/// Callback invoked immediately after a FUSE operation durably queues a `Pending Change`.
pub type LocalMutationHook = Arc<dyn Fn() + Send + Sync>;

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
    recovery_dir: PathBuf,
    uid: u32,
    gid: u32,
    tree_invalidation_gen: Arc<AtomicU64>,
    mount_status_override: Arc<RwLock<Option<String>>>,
    on_local_mutation: Arc<RwLock<Option<LocalMutationHook>>>,
    state: Arc<Mutex<FuseState>>,
}

impl OutpostFuseFs {
    /// Constructs a new [`OutpostFuseFs`] with default hooks (`AllowAllReadGuard` and
    /// [`TrackerIgnoreVirtualEntryProvider`] synthesizing `.trackerignore` at mount root).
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
            Arc::new(TrackerIgnoreVirtualEntryProvider),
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
            .unwrap_or_else(|| storage.paths().data_dir.join("local-trash"));
        let open_handles_dir = options
            .open_handles_dir
            .clone()
            .unwrap_or_else(|| storage.paths().cache_dir.join("open-handles"));
        let recovery_dir = options
            .recovery_dir
            .clone()
            .unwrap_or_else(|| storage.paths().data_dir.join("recovery"));

        ensure_private_dir(&local_ignored_dir)?;
        ensure_private_dir(&local_trash_dir)?;
        ensure_private_dir(&open_handles_dir)?;
        ensure_private_dir(&recovery_dir)?;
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
            recovery_dir,
            uid,
            gid,
            tree_invalidation_gen: Arc::new(AtomicU64::new(0)),
            mount_status_override: Arc::new(RwLock::new(None)),
            on_local_mutation: Arc::new(RwLock::new(None)),
            state: Arc::new(Mutex::new(FuseState::new())),
        })
    }

    /// Attaches a callback invoked immediately after any FUSE operation queues a
    /// `Pending Change` (create, edit/commit, mkdir, rename, move, unlink/rmdir/Trash).
    pub fn with_on_local_mutation(self, hook: LocalMutationHook) -> Self {
        self.set_on_local_mutation(Some(hook));
        self
    }

    /// Sets or clears the callback invoked after any FUSE operation queues a `Pending Change`.
    pub fn set_on_local_mutation(&self, hook: Option<LocalMutationHook>) {
        if let Ok(mut guard) = self.on_local_mutation.write() {
            *guard = hook;
        }
    }

    fn notify_local_mutation(&self) {
        let hook = self.on_local_mutation.read().ok().and_then(|g| g.clone());
        if let Some(cb) = hook {
            cb();
        }
    }

    /// Returns the [`SleepGuard`] wired into this filesystem.
    pub fn sleep_guard(&self) -> Arc<SleepGuard> {
        Arc::clone(&self.sleep_guard)
    }

    /// Returns the durable recovery directory where failed commit working files are preserved.
    pub fn recovery_dir(&self) -> &Path {
        &self.recovery_dir
    }

    /// Forces the cached `EffectiveTree` projection to refresh on the next request.
    pub fn invalidate_tree_cache(&self) {
        self.tree_invalidation_gen.fetch_add(1, Ordering::SeqCst);
    }

    /// Sets or clears an optional mount-status override (such as `"paused"`, `"syncing"`,
    /// or `"error"`) reported by the virtual `.outpost-drive-status.json` metadata file.
    pub fn set_mount_status_override(&self, status: Option<&str>) {
        if let Ok(mut guard) = self.mount_status_override.write() {
            *guard = status.map(ToOwned::to_owned);
        }
    }

    /// Flushes any unclaimed Vim/Emacs backup-rename vacated items immediately into
    /// Outpost server Trash.
    pub fn flush_vacated_trashes(&self) {
        let expired: Vec<String> = {
            let Ok(mut state) = self.state.lock() else {
                return;
            };
            let drained: Vec<_> = state.vacated_by_path.drain().collect();
            let mut ids = Vec::with_capacity(drained.len());
            for (_, mut res) in drained {
                if let Some(handle) = res.expiry_task.take() {
                    handle.abort();
                }
                state.vacated_item_ids.remove(&res.item_id);
                ids.push(res.item_id);
            }
            ids
        };
        let had_expired = !expired.is_empty();
        for id in expired {
            let _ = self.offline_engine.queue_trash(&id);
        }
        self.invalidate_tree_cache();
        if had_expired {
            self.notify_local_mutation();
        }
    }

    /// Returns a shared handle for [`crate::mount::FuseOsSyncAdapter`].
    pub(crate) fn sync_bridge(&self) -> Arc<FuseSyncBridge> {
        Arc::new(FuseSyncBridge {
            state: Arc::clone(&self.state),
            tree_invalidation_gen: Arc::clone(&self.tree_invalidation_gen),
            mount_status_override: Arc::clone(&self.mount_status_override),
            local_ignored_dir: self.local_ignored_dir.clone(),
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

    /// Returns a cached [`EffectiveTree`] projection, rebuilding from SQLite only when
    /// `sync_state`, `tree_invalidation_gen`, or `pending_changes` changed.
    fn load_tree(&self) -> FuseResult<Arc<EffectiveTree>> {
        let sync_state = self.storage.sync_state().map_err(|_| Errno::EIO)?;
        let pending_ops = self
            .storage
            .list_pending_changes()
            .map_err(|_| Errno::EIO)?;
        let inv_gen = self.tree_invalidation_gen.load(Ordering::SeqCst);
        let pending_fingerprint: Vec<PendingFingerprintEntry> = pending_ops
            .iter()
            .map(|p| PendingFingerprintEntry {
                id: p.id.clone(),
                seq: p.seq,
                state: p.state.clone(),
                local_size_bytes: p.local_size_bytes,
                name: p.name.clone(),
            })
            .collect();
        let key = TreeCacheKey {
            cursor_seq: sync_state.cursor_seq,
            snapshot_complete: sync_state.snapshot_complete,
            invalidation_gen: inv_gen,
            pending_fingerprint,
        };

        {
            let state = self.lock_state()?;
            if let Some(cached) = &state.cached_tree {
                if cached.key == key {
                    return Ok(Arc::clone(&cached.tree));
                }
            }
        }

        let built = Arc::new(EffectiveTree::load(&self.storage).map_err(|_| Errno::EIO)?);
        let mut state = self.lock_state()?;
        // Track current synced folder paths so remote folder renames can relocate local-ignored subtrees.
        for item in built.items_by_id.values() {
            if item.is_dir {
                state
                    .known_folder_paths
                    .insert(item.id.clone(), item.rel_path.clone());
            }
        }
        state.cached_tree = Some(CachedTree {
            key,
            tree: Arc::clone(&built),
        });
        Ok(built)
    }

    fn is_item_vacated(&self, item_id: &str) -> bool {
        self.state
            .lock()
            .ok()
            .is_some_and(|s| s.vacated_item_ids.contains(item_id))
    }

    fn claim_vacated_path(&self, rel_path: &str) -> Option<String> {
        let mut state = self.state.lock().ok()?;
        let mut res = state.vacated_by_path.remove(rel_path)?;
        if let Some(handle) = res.expiry_task.take() {
            handle.abort();
        }
        state.vacated_item_ids.remove(&res.item_id);
        Some(res.item_id)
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
        mtime_override: Option<SystemTime>,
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
        let mtime = match (item.is_dir, mtime_override) {
            (true, Some(ov)) => item.modified_at.max(ov),
            (false, Some(ov)) => ov,
            (_, None) => item.modified_at,
        };
        self.make_attr(ino, kind, size, blocks, mtime, perm)
    }

    /// Bumps the local in-memory directory mtime override for `parent_id`
    /// (`None` or `""` for the mount root) so polling watchers observe an
    /// immediate, monotonic mtime change after local mutations without
    /// returning a synthetic `SystemTime::now()` on every idle `stat()`.
    fn touch_dir_mtime(&self, parent_id: Option<&str>) {
        let key = parent_id.unwrap_or("").to_string();
        if let Ok(mut state) = self.lock_state() {
            state.mtime_overrides.insert(key, SystemTime::now());
        }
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

    fn attr_for_virtual_status(&self, ino: u64, size: u64) -> FileAttr {
        self.make_attr(ino, FileType::RegularFile, size, 0, UNIX_EPOCH, 0o444)
    }

    fn status_scope_for_parent(
        &self,
        parent: INodeNo,
        tree: &EffectiveTree,
    ) -> FuseResult<Option<StatusDirScope>> {
        match self.resolve_node_kind(parent.0)? {
            NodeKind::Root => Ok(Some(StatusDirScope::Root)),
            NodeKind::Synced { item_id, is_dir } => {
                if !is_dir {
                    return Err(Errno::ENOTDIR);
                }
                if self.is_item_vacated(&item_id) || !tree.items_by_id.contains_key(&item_id) {
                    return Err(Errno::ENOENT);
                }
                Ok(Some(StatusDirScope::SyncedDir { item_id }))
            }
            NodeKind::LocalIgnored { rel_path, is_dir } => {
                if !is_dir {
                    return Err(Errno::ENOTDIR);
                }
                Ok(Some(StatusDirScope::LocalIgnoredDir { rel_path }))
            }
            NodeKind::LocalTrash { is_dir, .. } => {
                if !is_dir {
                    return Err(Errno::ENOTDIR);
                }
                Ok(None)
            }
            NodeKind::VirtualFile { .. } | NodeKind::VirtualStatusFile { .. } => {
                Err(Errno::ENOTDIR)
            }
            NodeKind::Unlinked { .. } => Err(Errno::ENOENT),
        }
    }

    fn render_virtual_status_bytes(
        &self,
        scope: &StatusDirScope,
        tree: &EffectiveTree,
    ) -> FuseResult<Vec<u8>> {
        let (dir_rel_path, synced_parent_id, local_ignored_children) = match scope {
            StatusDirScope::Root => {
                let ignored: Vec<(String, bool)> = self
                    .list_local_dir_names(&self.local_ignored_dir)
                    .into_iter()
                    .filter(|(name, _)| is_ignored_path(name) && !is_status_metadata_name(name))
                    .collect();
                (String::new(), Some(String::new()), ignored)
            }
            StatusDirScope::SyncedDir { item_id } => {
                let resolved_id = self.resolve_mapped_id(item_id);
                if self.is_item_vacated(&resolved_id) {
                    return Err(Errno::ENOENT);
                }
                let item = tree.items_by_id.get(&resolved_id).ok_or(Errno::ENOENT)?;
                if !item.is_dir {
                    return Err(Errno::ENOTDIR);
                }
                let ignored: Vec<(String, bool)> = self
                    .disk_path_for_ignored(&item.rel_path)
                    .map(|shadow_dir| {
                        self.list_local_dir_names(&shadow_dir)
                            .into_iter()
                            .filter(|(name, _)| {
                                !is_status_metadata_name(name)
                                    && is_ignored_path(&join_rel_path(&item.rel_path, name))
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                (item.rel_path.clone(), Some(item.id.clone()), ignored)
            }
            StatusDirScope::LocalIgnoredDir { rel_path } => {
                let dir_path = self.disk_path_for_ignored(rel_path)?;
                let meta = fs::symlink_metadata(&dir_path).map_err(io_err_to_errno)?;
                if !meta.is_dir() {
                    return Err(Errno::ENOTDIR);
                }
                let ignored: Vec<(String, bool)> = self
                    .list_local_dir_names(&dir_path)
                    .into_iter()
                    .filter(|(name, _)| !is_status_metadata_name(name))
                    .collect();
                (rel_path.clone(), None, ignored)
            }
        };

        let (vacated_item_ids, active_dirty_item_ids) = {
            let state = self.lock_state()?;
            let dirty: HashSet<String> = state
                .working_files
                .iter()
                .filter_map(|(id, wf)| {
                    wf.lock()
                        .ok()
                        .filter(|g| !g.orphaned && g.is_dirty())
                        .map(|_| id.clone())
                })
                .collect();
            (state.vacated_item_ids.clone(), dirty)
        };

        let access = self.access_provider.current_access();
        let mount_override = self
            .mount_status_override
            .read()
            .ok()
            .and_then(|g| g.clone());
        Ok(build_directory_status_json(
            &self.storage,
            &self.content_cache,
            &access,
            tree,
            &dir_rel_path,
            synced_parent_id.as_deref(),
            &local_ignored_children,
            &vacated_item_ids,
            &active_dirty_item_ids,
            mount_override.as_deref(),
        ))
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

    fn stub_marker_path(&self, trash_rel_path: &str) -> PathBuf {
        let encoded = trash_rel_path.replace('/', "__");
        self.local_trash_dir.join(STUB_MARKER_DIR).join(encoded)
    }

    fn mark_trash_stub(&self, trash_rel_path: &str, item_id: &str) -> io::Result<()> {
        let marker = self.stub_marker_path(trash_rel_path);
        if let Some(parent) = marker.parent() {
            ensure_private_dir(parent)?;
        }
        fs::write(&marker, item_id.as_bytes())
    }

    fn is_trash_stub(&self, trash_rel_path: &str) -> bool {
        self.stub_marker_path(trash_rel_path).exists()
    }

    fn remove_trash_stub_marker(&self, trash_rel_path: &str) {
        let _ = fs::remove_file(self.stub_marker_path(trash_rel_path));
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
                if state.item_id_to_ino.get(&item_id) == Some(&ino) {
                    state.item_id_to_ino.remove(&item_id);
                }
                // Keep a single canonical mapping per resolved item_id.
                state.item_id_to_ino.entry(resolved.clone()).or_insert(ino);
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
                if self.is_item_vacated(&item_id) {
                    return Err(Errno::ENOENT);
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
            NodeKind::VirtualFile { .. } | NodeKind::VirtualStatusFile { .. } => {
                Err(Errno::ENOTDIR)
            }
            NodeKind::Unlinked { .. } => Err(Errno::ENOENT),
        }
    }

    fn create_working_file(&self, initial_bytes: &[u8]) -> FuseResult<(PathBuf, File)> {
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
        Ok((path, file))
    }

    /// Streams an existing synced file's content into a fresh private working file,
    /// downloading block-by-block (`CACHE_BLOCK_SIZE`) with per-block interruptible timeout
    /// so large files do not expire a single whole-file timeout.
    async fn hydrate_working_file_from_item(
        &self,
        ctx: &RequestContext,
        item: &EffectiveSyncedItem,
    ) -> FuseResult<(PathBuf, File, u64)> {
        if let Some(staged_path) = item.staged_payload_path.as_ref() {
            let bytes = fs::read(staged_path).map_err(io_err_to_errno)?;
            let len = bytes.len() as u64;
            let (path, file) = self.create_working_file(&bytes)?;
            return Ok((path, file, len));
        }
        if item.size_bytes == 0 {
            let (path, file) = self.create_working_file(&[])?;
            return Ok((path, file, 0));
        }

        let (path, file) = self.create_working_file(&[])?;
        let access = self.access_provider.current_access();
        let mut opened = match &access {
            AccessState::Online { access_token } => {
                let res = self
                    .run_interruptible(ctx, async {
                        self.content_cache
                            .open_file(
                                &item.id,
                                ReadMode::Online {
                                    access_token: access_token.as_str(),
                                },
                            )
                            .await
                            .map_err(drive_err_to_errno)
                    })
                    .await;
                match res {
                    Ok(o) => o,
                    Err(Errno::EINTR) => {
                        let _ = fs::remove_file(&path);
                        return Err(Errno::EINTR);
                    }
                    Err(err) => match self
                        .content_cache
                        .open_file(&item.id, ReadMode::Offline)
                        .await
                    {
                        Ok(o) => o,
                        Err(_) => {
                            let _ = fs::remove_file(&path);
                            return Err(err);
                        }
                    },
                }
            }
            AccessState::Offline => match self
                .content_cache
                .open_file(&item.id, ReadMode::Offline)
                .await
            {
                Ok(o) => o,
                Err(e) => {
                    let _ = fs::remove_file(&path);
                    return Err(drive_err_to_errno(e));
                }
            },
        };

        let mut offset = 0u64;
        while offset < opened.size_bytes {
            let chunk_len = (opened.size_bytes - offset).min(CACHE_BLOCK_SIZE) as usize;
            let chunk = match &access {
                AccessState::Online { access_token } => {
                    let res = self
                        .run_interruptible(ctx, async {
                            self.content_cache
                                .read_opened_range(
                                    &mut opened,
                                    offset,
                                    chunk_len,
                                    ReadMode::Online {
                                        access_token: access_token.as_str(),
                                    },
                                )
                                .await
                                .map_err(drive_err_to_errno)
                        })
                        .await;
                    match res {
                        Ok(b) => b,
                        Err(Errno::EINTR) => {
                            let _ = fs::remove_file(&path);
                            return Err(Errno::EINTR);
                        }
                        Err(err) => match self
                            .content_cache
                            .read_opened_range(&mut opened, offset, chunk_len, ReadMode::Offline)
                            .await
                        {
                            Ok(b) => b,
                            Err(_) => {
                                let _ = fs::remove_file(&path);
                                return Err(err);
                            }
                        },
                    }
                }
                AccessState::Offline => match self
                    .content_cache
                    .read_opened_range(&mut opened, offset, chunk_len, ReadMode::Offline)
                    .await
                {
                    Ok(b) => b,
                    Err(e) => {
                        let _ = fs::remove_file(&path);
                        return Err(drive_err_to_errno(e));
                    }
                },
            };
            if chunk.is_empty() {
                break;
            }
            if let Err(e) = file.write_all_at(&chunk, offset) {
                let _ = fs::remove_file(&path);
                return Err(io_err_to_errno(e));
            }
            offset = offset.saturating_add(chunk.len() as u64);
        }
        Ok((path, file, offset))
    }

    /// Reads the complete current bytes of a synced file (checking shared working file
    /// -> staged `Pending Change` -> `ContentCache` block-by-block).
    async fn read_full_synced_bytes(
        &self,
        ctx: &RequestContext,
        item: &EffectiveSyncedItem,
    ) -> FuseResult<Vec<u8>> {
        if let Some(wf) = self.lock_state()?.working_files.get(&item.id).cloned() {
            let guard = wf.lock().map_err(|_| Errno::EIO)?;
            return read_fd_all(&guard.file, guard.size);
        }
        if let Some(staged_path) = item.staged_payload_path.as_ref() {
            return fs::read(staged_path).map_err(io_err_to_errno);
        }
        if item.size_bytes == 0 {
            return Ok(Vec::new());
        }
        let (tmp_path, tmp_file, len) = self.hydrate_working_file_from_item(ctx, item).await?;
        let res = read_fd_all(&tmp_file, len);
        drop(tmp_file);
        let _ = fs::remove_file(tmp_path);
        res
    }

    /// Obtains or lazily creates the shared per-item working file for `item_id` and
    /// increments its `ref_count` when attaching it to a handle.
    async fn acquire_or_create_working_file(
        &self,
        ctx: &RequestContext,
        item_id: &str,
        truncate_empty: bool,
    ) -> FuseResult<Arc<Mutex<SharedWorkingFile>>> {
        // Fast path: reuse existing shared working file if present.
        {
            let state = self.lock_state()?;
            if let Some(existing) = state.working_files.get(item_id).cloned() {
                let mut wf = existing.lock().map_err(|_| Errno::EIO)?;
                if truncate_empty {
                    wf.file.set_len(0).map_err(io_err_to_errno)?;
                    wf.size = 0;
                    wf.write_gen = wf.write_gen.saturating_add(1);
                }
                wf.ref_count = wf.ref_count.saturating_add(1);
                return Ok(Arc::clone(&existing));
            }
        }

        // Slow path: hydrate outside global FuseState lock.
        let (path, file, size, initial_write_gen) = if truncate_empty {
            let (p, f) = self.create_working_file(&[])?;
            (p, f, 0u64, 1u64)
        } else {
            let tree = self.load_tree()?;
            if let Some(item) = tree.items_by_id.get(item_id) {
                let (p, f, sz) = self.hydrate_working_file_from_item(ctx, item).await?;
                (p, f, sz, 0u64)
            } else {
                let (p, f) = self.create_working_file(&[])?;
                (p, f, 0u64, 0u64)
            }
        };

        // Re-check under lock in case a concurrent handle raced us.
        let mut state = self.lock_state()?;
        if let Some(existing) = state.working_files.get(item_id).cloned() {
            drop(file);
            let _ = fs::remove_file(&path);
            let mut wf = existing.lock().map_err(|_| Errno::EIO)?;
            if truncate_empty {
                wf.file.set_len(0).map_err(io_err_to_errno)?;
                wf.size = 0;
                wf.write_gen = wf.write_gen.saturating_add(1);
            }
            wf.ref_count = wf.ref_count.saturating_add(1);
            return Ok(Arc::clone(&existing));
        }

        let shared = Arc::new(Mutex::new(SharedWorkingFile {
            path,
            file,
            size,
            write_gen: initial_write_gen,
            committed_gen: 0,
            ref_count: 1,
            orphaned: false,
        }));
        state
            .working_files
            .insert(item_id.to_string(), Arc::clone(&shared));
        Ok(shared)
    }

    /// Commits a shared working file to `OfflineWriteEngine` if `write_gen > committed_gen`
    /// and not orphaned. Uses generation snapshotting so concurrent writes landing during
    /// `queue_edit_file` remain dirty for the next flush/release.
    fn commit_working_file(
        &self,
        raw_item_id: &str,
        wf: &Arc<Mutex<SharedWorkingFile>>,
    ) -> FuseResult<()> {
        let (bytes, snapshot_gen) = {
            let guard = wf.lock().map_err(|_| Errno::EIO)?;
            if guard.orphaned || !guard.is_dirty() {
                return Ok(());
            }
            let bytes = read_fd_all(&guard.file, guard.size)?;
            (bytes, guard.write_gen)
        };

        let resolved_id = self.resolve_mapped_id(raw_item_id);
        self.offline_engine
            .queue_edit_file(&resolved_id, &bytes)
            .map_err(drive_err_to_errno)?;
        self.invalidate_tree_cache();

        if let Ok(mut guard) = wf.lock() {
            guard.committed_gen = guard.committed_gen.max(snapshot_gen);
        }
        self.notify_local_mutation();
        Ok(())
    }

    fn commit_handle_if_dirty(&self, fh: u64) -> FuseResult<()> {
        let target = {
            let state = self.lock_state()?;
            match state.open_handles.get(&fh) {
                Some(OpenHandleEntry {
                    kind:
                        OpenHandleKind::Synced {
                            item_id,
                            working: Some(wf),
                            orphaned: false,
                            ..
                        },
                    ..
                }) => Some((item_id.clone(), Arc::clone(wf))),
                _ => None,
            }
        };
        if let Some((item_id, wf)) = target {
            self.commit_working_file(&item_id, &wf)?;
        }
        Ok(())
    }

    fn preserve_failed_working_file(&self, item_id: &str, src_path: &Path) {
        let _ = ensure_private_dir(&self.recovery_dir);
        let safe_id: String = item_id
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let dest = self
            .recovery_dir
            .join(format!("{safe_id}-{}.bin", uuid::Uuid::new_v4()));
        let _ = move_local_path(src_path, &dest);
    }

    fn flush_working_file_for_item(&self, item_id: &str) -> FuseResult<()> {
        let wf = self.lock_state()?.working_files.get(item_id).cloned();
        if let Some(wf) = wf {
            self.commit_working_file(item_id, &wf)?;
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
            if name == STUB_MARKER_DIR {
                continue;
            }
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

    fn resolve_parent_ino_for_dir(&self, kind: &NodeKind, tree: &EffectiveTree) -> INodeNo {
        match kind {
            NodeKind::Root => INodeNo::ROOT,
            NodeKind::Synced { item_id, .. } => {
                let Some(item) = tree.items_by_id.get(item_id) else {
                    return INodeNo::ROOT;
                };
                if item.parent_id.is_empty() {
                    INodeNo::ROOT
                } else {
                    self.state
                        .lock()
                        .ok()
                        .and_then(|s| s.ino_for_item_id(&item.parent_id))
                        .map(INodeNo)
                        .unwrap_or(INodeNo::ROOT)
                }
            }
            NodeKind::LocalIgnored { rel_path, .. } => {
                let Some((parent_rel, _)) = rel_path.rsplit_once('/') else {
                    return INodeNo::ROOT;
                };
                if let Ok(state) = self.state.lock() {
                    if let Some(&pino) = state.ignored_path_to_ino.get(parent_rel) {
                        return INodeNo(pino);
                    }
                    if let Some(synced_parent) =
                        tree.items_by_id.values().find(|i| i.rel_path == parent_rel)
                    {
                        if let Some(&pino) = state.item_id_to_ino.get(&synced_parent.id) {
                            return INodeNo(pino);
                        }
                    }
                }
                INodeNo::ROOT
            }
            NodeKind::LocalTrash { rel_path, .. } => {
                let Some((parent_rel, _)) = rel_path.rsplit_once('/') else {
                    return INodeNo::ROOT;
                };
                self.state
                    .lock()
                    .ok()
                    .and_then(|s| s.trash_path_to_ino.get(parent_rel).copied())
                    .map(INodeNo)
                    .unwrap_or(INodeNo::ROOT)
            }
            NodeKind::VirtualFile { .. }
            | NodeKind::VirtualStatusFile { .. }
            | NodeKind::Unlinked { .. } => INodeNo::ROOT,
        }
    }

    /// Builds effective [`RemoteDriveItem`] snapshots for `ReadGuard::on_readdir` reflecting
    /// pending renames/moves and `mtime_overrides`, while skipping files with locally staged
    /// payloads (since staged files already live locally and are not `online_only`).
    fn effective_online_remote_items(
        &self,
        synced_children: &[&EffectiveSyncedItem],
    ) -> Vec<RemoteDriveItem> {
        let overrides = self
            .lock_state()
            .ok()
            .map(|s| s.mtime_overrides.clone())
            .unwrap_or_default();
        let mut out = Vec::with_capacity(synced_children.len());
        for child in synced_children {
            if child.staged_payload_path.is_some() {
                continue;
            }
            let Some(mut remote) = child.remote.clone() else {
                continue;
            };
            remote.name = child.name.clone();
            remote.path = child.rel_path.clone();
            remote.size_bytes = i64::try_from(child.size_bytes).unwrap_or(i64::MAX);
            if let Some(&override_time) = overrides.get(&child.id) {
                let secs = match override_time.duration_since(UNIX_EPOCH) {
                    Ok(d) => i64::try_from(d.as_secs()).unwrap_or(i64::MAX),
                    Err(e) => -i64::try_from(e.duration().as_secs()).unwrap_or(0),
                };
                remote.modified_at = Some(format_unix_secs_rfc3339(secs));
            }
            out.push(remote);
        }
        out
    }

    fn build_dir_snapshot(&self, ino: INodeNo) -> FuseResult<Vec<(String, INodeNo, FileType)>> {
        let kind = self.resolve_node_kind(ino.0)?;
        let tree = self.load_tree()?;
        let parent_ino = self.resolve_parent_ino_for_dir(&kind, &tree);

        let mut entries: Vec<(String, INodeNo, FileType)> = vec![
            (".".to_string(), ino, FileType::Directory),
            ("..".to_string(), parent_ino, FileType::Directory),
        ];

        match kind {
            NodeKind::Root => {
                let mut seen_names: BTreeMap<String, (INodeNo, FileType)> = BTreeMap::new();

                // 1. Virtual root files (e.g. `.trackerignore`).
                for vfile in self.virtual_entries.root_virtual_files() {
                    let vino = self.lock_state()?.get_or_insert_virtual(&vfile.name, false);
                    seen_names.insert(vfile.name, (INodeNo(vino), FileType::RegularFile));
                }

                // 2. Effective synced root children (skipping ignored/trash/vacated/reserved status).
                let synced_children: Vec<&EffectiveSyncedItem> = tree
                    .children_of("")
                    .into_iter()
                    .filter(|c| {
                        !is_ignored_path(&c.rel_path)
                            && !is_trash_path(&c.rel_path)
                            && !self.is_item_vacated(&c.id)
                            && !is_status_metadata_name(&c.name)
                    })
                    .collect();
                let remote_children = self.effective_online_remote_items(&synced_children);
                self.read_guard.on_readdir("", &remote_children);

                for child in synced_children {
                    let resolved = self.resolve_mapped_id(&child.id);
                    let cino =
                        self.lock_state()?
                            .get_or_insert_synced(&resolved, child.is_dir, false);
                    let ftype = if child.is_dir {
                        FileType::Directory
                    } else {
                        FileType::RegularFile
                    };
                    seen_names.insert(child.name.clone(), (INodeNo(cino), ftype));
                }

                // 3. Local-only ignored entries at root.
                for (name, is_dir) in self.list_local_dir_names(&self.local_ignored_dir) {
                    if !is_ignored_path(&name)
                        || is_status_metadata_name(&name)
                        || seen_names.contains_key(&name)
                    {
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
                if self.is_item_vacated(&item_id) {
                    return Err(Errno::ENOENT);
                }
                let item = tree.items_by_id.get(&item_id).ok_or(Errno::ENOENT)?;
                let mut seen_names: BTreeMap<String, (INodeNo, FileType)> = BTreeMap::new();

                let synced_children: Vec<&EffectiveSyncedItem> = tree
                    .children_of(&item.id)
                    .into_iter()
                    .filter(|c| {
                        !is_ignored_path(&c.rel_path)
                            && !is_trash_path(&c.rel_path)
                            && !self.is_item_vacated(&c.id)
                            && !is_status_metadata_name(&c.name)
                    })
                    .collect();
                let remote_children = self.effective_online_remote_items(&synced_children);
                self.read_guard.on_readdir(&item.rel_path, &remote_children);

                for child in synced_children {
                    let resolved = self.resolve_mapped_id(&child.id);
                    let cino =
                        self.lock_state()?
                            .get_or_insert_synced(&resolved, child.is_dir, false);
                    let ftype = if child.is_dir {
                        FileType::Directory
                    } else {
                        FileType::RegularFile
                    };
                    seen_names.insert(child.name.clone(), (INodeNo(cino), ftype));
                }

                if let Ok(shadow_dir) = self.disk_path_for_ignored(&item.rel_path) {
                    for (name, child_is_dir) in self.list_local_dir_names(&shadow_dir) {
                        let child_rel = join_rel_path(&item.rel_path, &name);
                        if !is_ignored_path(&child_rel)
                            || is_status_metadata_name(&name)
                            || seen_names.contains_key(&name)
                        {
                            continue;
                        }
                        let cino = self.lock_state()?.get_or_insert_ignored(
                            &child_rel,
                            child_is_dir,
                            false,
                        );
                        let ftype = if child_is_dir {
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
                    if is_status_metadata_name(&name) {
                        continue;
                    }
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
            NodeKind::VirtualFile { .. } | NodeKind::VirtualStatusFile { .. } => {
                return Err(Errno::ENOTDIR)
            }
            NodeKind::Unlinked { .. } => return Err(Errno::ENOENT),
        }

        Ok(entries)
    }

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
        self.touch_dir_mtime(Some(src_parent_id));
        if !same_parent {
            self.touch_dir_mtime(dst_parent_id);
        }
        self.invalidate_tree_cache();
        self.notify_local_mutation();
        Ok(())
    }

    fn relocate_ignored_shadow_dir(&self, old_rel: &str, new_rel: &str) -> FuseResult<()> {
        let src_dir = self.disk_path_for_ignored(old_rel)?;
        if !src_dir.exists() {
            return Ok(());
        }
        let dst_dir = Self::ensure_local_parent_dir(&self.local_ignored_dir, new_rel)?;
        move_local_path(&src_dir, &dst_dir).map_err(io_err_to_errno)?;
        if let Ok(mut state) = self.lock_state() {
            state.rewrite_ignored_prefix(old_rel, new_rel);
        }
        Ok(())
    }
}

/// Shared bridge allowing [`crate::mount::FuseOsSyncAdapter`] to invalidate the tree cache,
/// look up inodes for kernel invalidation, and relocate local-ignored subtrees on remote
/// folder renames.
pub(crate) struct FuseSyncBridge {
    state: Arc<Mutex<FuseState>>,
    tree_invalidation_gen: Arc<AtomicU64>,
    mount_status_override: Arc<RwLock<Option<String>>>,
    local_ignored_dir: PathBuf,
}

impl FuseSyncBridge {
    pub(crate) fn set_mount_status_override(&self, status: Option<&str>) {
        if let Ok(mut guard) = self.mount_status_override.write() {
            *guard = status.map(ToOwned::to_owned);
        }
    }

    pub(crate) fn ino_for_item_id(&self, item_id: &str) -> Option<INodeNo> {
        self.state
            .lock()
            .ok()
            .and_then(|s| s.ino_for_item_id(item_id))
            .map(INodeNo)
    }

    pub(crate) fn on_remote_batch(&self, upserted: &[RemoteDriveItem]) {
        // Detect remote folder renames/moves and relocate any local-ignored subtree (e.g. `.git/`).
        let moves: Vec<(String, String)> = {
            let Ok(mut state) = self.state.lock() else {
                self.tree_invalidation_gen.fetch_add(1, Ordering::SeqCst);
                return;
            };
            let mut relocations = Vec::new();
            for item in upserted {
                if item.kind != "folder" {
                    continue;
                }
                let new_rel = item.path.trim_matches('/').to_string();
                if let Some(old_rel) = state
                    .known_folder_paths
                    .insert(item.id.clone(), new_rel.clone())
                {
                    if old_rel != new_rel && !old_rel.is_empty() && !new_rel.is_empty() {
                        relocations.push((old_rel, new_rel));
                    }
                }
            }
            relocations
        };

        for (old_rel, new_rel) in moves {
            if let (Ok(src), Ok(dst)) = (
                safe_join_rel(&self.local_ignored_dir, &old_rel),
                safe_join_rel(&self.local_ignored_dir, &new_rel),
            ) {
                if src.exists() {
                    if let Some(parent) = dst.parent() {
                        let _ = fs::create_dir_all(parent);
                    }
                    if move_local_path(&src, &dst).is_ok() {
                        if let Ok(mut state) = self.state.lock() {
                            state.rewrite_ignored_prefix(&old_rel, &new_rel);
                        }
                    }
                }
            }
        }

        self.tree_invalidation_gen.fetch_add(1, Ordering::SeqCst);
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
    async fn init(&self, config: &mut KernelConfig) -> io::Result<()> {
        // Request FUSE_ATOMIC_O_TRUNC so `open(O_WRONLY | O_TRUNC)` delivers O_TRUNC
        // directly to `open()` rather than a standalone path-based `setattr(size=0)`
        // that would prematurely queue a 0-byte edit before new bytes are written.
        let _ = config.add_capabilities(InitFlags::FUSE_ATOMIC_O_TRUNC);
        Ok(())
    }

    async fn destroy(&self) {
        self.flush_vacated_trashes();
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

        if is_status_metadata_name(name_str) {
            let Some(scope) = self.status_scope_for_parent(parent, &tree)? else {
                return Err(Errno::ENOENT);
            };
            let bytes = self.render_virtual_status_bytes(&scope, &tree)?;
            let ino = self.lock_state()?.get_or_insert_virtual_status(scope, true);
            let attr = self.attr_for_virtual_status(ino, bytes.len() as u64);
            return Ok(EntryResponse::new(
                METADATA_TTL,
                METADATA_TTL,
                attr,
                GENERATION_ZERO,
            ));
        }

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
                if name_str == STUB_MARKER_DIR {
                    return Err(Errno::ENOENT);
                }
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
                if self.is_item_vacated(&item.id) {
                    return Err(Errno::ENOENT);
                }
                let resolved = self.resolve_mapped_id(&item.id);
                let (ino, dirty_size, mtime_ov) = {
                    let mut state = self.lock_state()?;
                    let ino = state.get_or_insert_synced(&resolved, item.is_dir, true);
                    let dirty_size = state.active_working_size(&resolved);
                    let mtime_ov = state.mtime_overrides.get(&resolved).copied();
                    (ino, dirty_size, mtime_ov)
                };
                let attr = self.attr_for_synced(ino, item, dirty_size, mtime_ov);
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
        if let Ok(mut state) = self.state.lock() {
            for f in forgets {
                let ino = f.ino().0;
                if ino == INodeNo::ROOT.0 {
                    continue;
                }
                if let Some(entry) = state.inodes.get_mut(&ino) {
                    entry.nlookup = entry.nlookup.saturating_sub(f.nlookup());
                }
                state.maybe_reap_unlinked_inode(ino);
            }
        }
    }

    async fn getattr(
        &self,
        _context: &RequestContext,
        ino: INodeNo,
        file_handle: Option<FileHandle>,
    ) -> FuseResult<AttrResponse> {
        let kind = self.resolve_node_kind(ino.0)?;
        match kind {
            NodeKind::Root => {
                let tree_mtime = self
                    .load_tree()
                    .map(|t| t.root_mtime())
                    .unwrap_or(UNIX_EPOCH);
                let override_mtime = self
                    .lock_state()
                    .ok()
                    .and_then(|s| s.mtime_overrides.get("").copied())
                    .unwrap_or(UNIX_EPOCH);
                let attr = self.make_attr(
                    INodeNo::ROOT.0,
                    FileType::Directory,
                    0,
                    0,
                    tree_mtime.max(override_mtime),
                    DIR_PERM,
                );
                Ok(AttrResponse::new(METADATA_TTL, attr))
            }
            NodeKind::Synced { item_id, .. } => {
                if self.is_item_vacated(&item_id) {
                    return Err(Errno::ENOENT);
                }
                let tree = self.load_tree()?;
                let item = tree.items_by_id.get(&item_id).ok_or(Errno::ENOENT)?;
                let (dirty_size, mtime_ov) = {
                    let state = self.lock_state()?;
                    (
                        state.active_working_size(&item.id),
                        state.mtime_overrides.get(&item.id).copied(),
                    )
                };
                let attr = self.attr_for_synced(ino.0, item, dirty_size, mtime_ov);
                Ok(AttrResponse::new(METADATA_TTL, attr))
            }
            NodeKind::LocalIgnored { rel_path, .. } => {
                if let Some(fh) = file_handle {
                    if let Ok(state) = self.lock_state() {
                        if let Some(OpenHandleEntry {
                            kind: OpenHandleKind::LocalFile { file, .. },
                            ..
                        }) = state.open_handles.get(&fh.0)
                        {
                            if let Ok(meta) = file.metadata() {
                                let size = meta.len();
                                let mtime = meta.modified().unwrap_or(UNIX_EPOCH);
                                return Ok(AttrResponse::new(
                                    METADATA_TTL,
                                    self.make_attr(
                                        ino.0,
                                        FileType::RegularFile,
                                        size,
                                        bytes_to_stat_blocks(size),
                                        mtime,
                                        FILE_PERM,
                                    ),
                                ));
                            }
                        }
                    }
                }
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
            NodeKind::VirtualStatusFile { scope } => {
                if let Some(fh) = file_handle {
                    if let Ok(state) = self.lock_state() {
                        if let Some(OpenHandleEntry {
                            kind: OpenHandleKind::VirtualFile { data },
                            ..
                        }) = state.open_handles.get(&fh.0)
                        {
                            return Ok(AttrResponse::new(
                                METADATA_TTL,
                                self.attr_for_virtual_status(ino.0, data.len() as u64),
                            ));
                        }
                    }
                }
                let tree = self.load_tree()?;
                let bytes = self.render_virtual_status_bytes(&scope, &tree)?;
                Ok(AttrResponse::new(
                    METADATA_TTL,
                    self.attr_for_virtual_status(ino.0, bytes.len() as u64),
                ))
            }
            NodeKind::Unlinked {
                size,
                mtime,
                backing_file,
            } => {
                let (actual_size, actual_mtime) = backing_file
                    .as_ref()
                    .and_then(|f| f.metadata().ok())
                    .map(|m| (m.len(), m.modified().unwrap_or(mtime)))
                    .unwrap_or((size, mtime));
                let attr = self.make_attr(
                    ino.0,
                    FileType::RegularFile,
                    actual_size,
                    bytes_to_stat_blocks(actual_size),
                    actual_mtime,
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
            NodeKind::Root => self.getattr(context, ino, file_handle).await,
            NodeKind::VirtualFile { .. } => {
                if changes.size.is_some() {
                    return Err(Errno::EROFS);
                }
                self.getattr(context, ino, file_handle).await
            }
            NodeKind::VirtualStatusFile { .. } => {
                if changes.size.is_some()
                    || changes.mode.is_some()
                    || changes.uid.is_some()
                    || changes.gid.is_some()
                    || changes.mtime.is_some()
                    || changes.atime.is_some()
                {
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
                apply_local_times(&disk_path, is_dir, changes.atime, changes.mtime);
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
                apply_local_times(&disk_path, is_dir, changes.atime, changes.mtime);
                self.getattr(context, ino, file_handle).await
            }
            NodeKind::Unlinked { backing_file, .. } => {
                if let Some(new_size) = changes.size {
                    if let Some(f) = &backing_file {
                        f.set_len(new_size).map_err(io_err_to_errno)?;
                    }
                }
                if let (Some(f), Some(mtime)) = (&backing_file, resolve_time_or_now(changes.mtime))
                {
                    let _ = f.set_times(FileTimes::new().set_modified(mtime));
                }
                self.getattr(context, ino, file_handle).await
            }
            NodeKind::Synced { item_id, is_dir } => {
                if let Some(new_size) = changes.size {
                    if is_dir {
                        return Err(Errno::EISDIR);
                    }
                    // Update any active shared working file (whether `file_handle` was passed or path-based truncate!).
                    let existing_wf = self.lock_state()?.working_files.get(&item_id).cloned();
                    if let Some(wf) = existing_wf {
                        {
                            let mut guard = wf.lock().map_err(|_| Errno::EIO)?;
                            guard.file.set_len(new_size).map_err(io_err_to_errno)?;
                            guard.size = new_size;
                            guard.write_gen = guard.write_gen.saturating_add(1);
                        }
                        if file_handle.is_none() {
                            self.commit_working_file(&item_id, &wf)?;
                        }
                    } else if let Some(fh) = file_handle {
                        let is_writable_handle =
                            self.lock_state()?.open_handles.get(&fh.0).is_some_and(|h| {
                                matches!(h.kind, OpenHandleKind::Synced { writable: true, .. })
                            });
                        if is_writable_handle {
                            let wf = self
                                .acquire_or_create_working_file(context, &item_id, new_size == 0)
                                .await?;
                            {
                                let mut guard = wf.lock().map_err(|_| Errno::EIO)?;
                                if new_size != 0 {
                                    guard.file.set_len(new_size).map_err(io_err_to_errno)?;
                                    guard.size = new_size;
                                    guard.write_gen = guard.write_gen.saturating_add(1);
                                }
                            }
                            let mut state = self.lock_state()?;
                            if let Some(OpenHandleEntry {
                                kind: OpenHandleKind::Synced { working, .. },
                                ..
                            }) = state.open_handles.get_mut(&fh.0)
                            {
                                *working = Some(wf);
                            }
                        } else {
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
                            self.invalidate_tree_cache();
                            self.notify_local_mutation();
                        }
                    } else {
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
                        self.invalidate_tree_cache();
                        self.notify_local_mutation();
                    }
                }
                if let Some(mtime) = resolve_time_or_now(changes.mtime) {
                    self.lock_state()?.mtime_overrides.insert(item_id, mtime);
                }
                // `chmod` / `chown` return 0 (silent no-op).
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

        if is_status_metadata_name(name_str) {
            return Err(Errno::EEXIST);
        }
        if parent == INodeNo::ROOT && self.find_virtual_root_file(name_str).is_some() {
            return Err(Errno::EEXIST);
        }

        let child_rel = join_rel_path(&parent_info.rel_path, name_str);
        let zone = classify_zone(&child_rel, parent_info.zone);

        match zone {
            PathZone::LocalTrash => {
                if name_str == STUB_MARKER_DIR {
                    return Err(Errno::EACCES);
                }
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
                if tree
                    .find_child(parent_id.unwrap_or(""), name_str)
                    .is_some_and(|c| !self.is_item_vacated(&c.id))
                {
                    return Err(Errno::EEXIST);
                }
                let rec = self
                    .offline_engine
                    .queue_create_folder(parent_id, name_str)
                    .map_err(drive_err_to_errno)?;
                self.touch_dir_mtime(parent_id);
                self.invalidate_tree_cache();
                self.notify_local_mutation();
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

        if is_status_metadata_name(name_str) {
            return Err(if (flags.0 & libc::O_EXCL) != 0 {
                Errno::EEXIST
            } else {
                Errno::EROFS
            });
        }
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
                if name_str == STUB_MARKER_DIR {
                    return Err(Errno::EACCES);
                }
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
                let file = Arc::new(opts.open(&disk_path).map_err(io_err_to_errno)?);
                self.remove_trash_stub_marker(&child_rel);
                let (ino, fh) = {
                    let mut state = self.lock_state()?;
                    let ino = state.get_or_insert_trash(&child_rel, false, true);
                    let fh = state.alloc_fh();
                    state.open_handles.insert(
                        fh,
                        OpenHandleEntry {
                            ino,
                            kind: OpenHandleKind::LocalFile {
                                file,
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
                let file = Arc::new(opts.open(&disk_path).map_err(io_err_to_errno)?);
                let (ino, fh) = {
                    let mut state = self.lock_state()?;
                    let ino = state.get_or_insert_ignored(&child_rel, false, true);
                    let fh = state.alloc_fh();
                    state.open_handles.insert(
                        fh,
                        OpenHandleEntry {
                            ino,
                            kind: OpenHandleKind::LocalFile {
                                file,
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
                // Vim/Emacs backup-by-rename save pattern (`note.md -> note.md~`, then create `note.md`):
                // reclaim the vacated `item_id` so the new file becomes an in-place edit preserving
                // stable `item_id` and active `Share Link`s!
                if let Some(reclaimed_id) = self.claim_vacated_path(&child_rel) {
                    let wf = self
                        .acquire_or_create_working_file(context, &reclaimed_id, true)
                        .await?;
                    let (ino, fh) = {
                        let mut state = self.lock_state()?;
                        let ino = state.get_or_insert_synced(&reclaimed_id, false, true);
                        let fh = state.alloc_fh();
                        state.open_handles.insert(
                            fh,
                            OpenHandleEntry {
                                ino,
                                kind: OpenHandleKind::Synced {
                                    item_id: reclaimed_id,
                                    opened_cache: None,
                                    working: Some(wf),
                                    append,
                                    writable: true,
                                    orphaned: false,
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
                        SystemTime::now(),
                        FILE_PERM,
                    );
                    return Ok((
                        EntryResponse::new(METADATA_TTL, METADATA_TTL, attr, GENERATION_ZERO),
                        OpenResponse::new(FileHandle(fh), FopenFlags::empty()),
                    ));
                }

                let parent_id = parent_info.synced_parent_id.as_deref();
                if let Some(existing) = tree.find_child(parent_id.unwrap_or(""), name_str) {
                    if (flags.0 & libc::O_EXCL) != 0 {
                        return Err(Errno::EEXIST);
                    }
                    if existing.is_dir {
                        return Err(Errno::EISDIR);
                    }
                    let resolved = self.resolve_mapped_id(&existing.id);
                    let ino = self
                        .lock_state()?
                        .get_or_insert_synced(&resolved, false, false);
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
                self.touch_dir_mtime(parent_id);
                self.invalidate_tree_cache();
                self.notify_local_mutation();
                let item_id = rec.item_id.ok_or(Errno::EIO)?;
                let (work_path, work_file) = self.create_working_file(&[])?;
                let shared = Arc::new(Mutex::new(SharedWorkingFile {
                    path: work_path,
                    file: work_file,
                    size: 0,
                    write_gen: 0,
                    committed_gen: 0,
                    ref_count: 1,
                    orphaned: false,
                }));

                let (ino, fh) = {
                    let mut state = self.lock_state()?;
                    let ino = state.get_or_insert_synced(&item_id, false, true);
                    let fh = state.alloc_fh();
                    state
                        .working_files
                        .insert(item_id.clone(), Arc::clone(&shared));
                    state.open_handles.insert(
                        fh,
                        OpenHandleEntry {
                            ino,
                            kind: OpenHandleKind::Synced {
                                item_id,
                                opened_cache: None,
                                working: Some(shared),
                                append,
                                writable: true,
                                orphaned: false,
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
            NodeKind::VirtualStatusFile { scope } => {
                if writable || trunc {
                    return Err(Errno::EROFS);
                }
                let tree = self.load_tree()?;
                let data: Arc<[u8]> = Arc::from(self.render_virtual_status_bytes(&scope, &tree)?);
                let fh = {
                    let mut state = self.lock_state()?;
                    let fh = state.alloc_fh();
                    state.open_handles.insert(
                        fh,
                        OpenHandleEntry {
                            ino: ino.0,
                            kind: OpenHandleKind::VirtualFile { data },
                        },
                    );
                    fh
                };
                // FOPEN_DIRECT_IO ensures each open reads the fresh snapshotted JSON
                // directly without kernel page-cache truncation or stale caching.
                Ok(OpenResponse::new(
                    FileHandle(fh),
                    FopenFlags::FOPEN_DIRECT_IO,
                ))
            }
            NodeKind::LocalIgnored { rel_path, is_dir } => {
                if is_dir {
                    return Err(Errno::EISDIR);
                }
                let disk_path = self.disk_path_for_ignored(&rel_path)?;
                let mut opts = OpenOptions::new();
                opts.read(true).write(writable);
                if trunc && writable {
                    opts.truncate(true);
                }
                let file = Arc::new(opts.open(&disk_path).map_err(io_err_to_errno)?);
                let fh = {
                    let mut state = self.lock_state()?;
                    let fh = state.alloc_fh();
                    state.open_handles.insert(
                        fh,
                        OpenHandleEntry {
                            ino: ino.0,
                            kind: OpenHandleKind::LocalFile {
                                file,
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
                let mut opts = OpenOptions::new();
                opts.read(true).write(writable);
                if trunc && writable {
                    opts.truncate(true);
                }
                let file = Arc::new(opts.open(&disk_path).map_err(io_err_to_errno)?);
                let fh = {
                    let mut state = self.lock_state()?;
                    let fh = state.alloc_fh();
                    state.open_handles.insert(
                        fh,
                        OpenHandleEntry {
                            ino: ino.0,
                            kind: OpenHandleKind::LocalFile {
                                file,
                                append,
                                writable,
                            },
                        },
                    );
                    fh
                };
                Ok(OpenResponse::new(FileHandle(fh), FopenFlags::empty()))
            }
            NodeKind::Unlinked { backing_file, .. } => {
                let file = backing_file.ok_or(Errno::ENOENT)?;
                let fh = {
                    let mut state = self.lock_state()?;
                    let fh = state.alloc_fh();
                    state.open_handles.insert(
                        fh,
                        OpenHandleEntry {
                            ino: ino.0,
                            kind: OpenHandleKind::LocalFile {
                                file,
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
                if self.is_item_vacated(&item_id) {
                    return Err(Errno::ENOENT);
                }
                let tree = self.load_tree()?;
                let item = tree.items_by_id.get(&item_id).ok_or(Errno::ENOENT)?;

                if trunc && writable {
                    let wf = self
                        .acquire_or_create_working_file(context, &item.id, true)
                        .await?;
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
                                    working: Some(wf),
                                    append,
                                    writable: true,
                                    orphaned: false,
                                },
                            },
                        );
                        fh
                    };
                    return Ok(OpenResponse::new(FileHandle(fh), FopenFlags::empty()));
                }

                // Attach to existing shared working file if one is already open for this item.
                let existing_wf = {
                    let state = self.lock_state()?;
                    state.working_files.get(&item.id).cloned().inspect(|wf| {
                        if let Ok(mut g) = wf.lock() {
                            g.ref_count = g.ref_count.saturating_add(1);
                        }
                    })
                };

                let has_local_payload = item.staged_payload_path.is_some() || existing_wf.is_some();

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
                                Err(Errno::ENOENT) => return Err(Errno::ENOENT),
                                Err(err) => {
                                    // On timeout, sleep, or transport failure, fall back seamlessly
                                    // to durable offline / auto-cached local copy if available.
                                    match self
                                        .content_cache
                                        .open_file(&item.id, ReadMode::Offline)
                                        .await
                                    {
                                        Ok(opened) => Some(opened),
                                        Err(_) if err == Errno::ETIMEDOUT => {
                                            return Err(Errno::ETIMEDOUT);
                                        }
                                        Err(_) => None,
                                    }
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
                                working: existing_wf,
                                append,
                                writable,
                                orphaned: false,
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
            OpenHandleKind::LocalFile { file, .. } => {
                let buf = read_fd_slice(&file, offset, size as usize)?;
                Ok(ReadResponse::new(buf))
            }
            OpenHandleKind::Synced {
                item_id,
                opened_cache,
                working,
                orphaned,
                ..
            } => {
                let resolved_id = self.resolve_mapped_id(&item_id);

                // 1. Read from this handle's attached working file (works even when orphaned!).
                if let Some(wf) = working {
                    let guard = wf.lock().map_err(|_| Errno::EIO)?;
                    let buf = read_fd_slice(&guard.file, offset, size as usize)?;
                    return Ok(ReadResponse::new(buf));
                }

                // 2. If not orphaned, read from any active shared working file on this item.
                if !orphaned {
                    if let Some(wf) = self.lock_state()?.working_files.get(&resolved_id).cloned() {
                        let guard = wf.lock().map_err(|_| Errno::EIO)?;
                        let buf = read_fd_slice(&guard.file, offset, size as usize)?;
                        return Ok(ReadResponse::new(buf));
                    }
                }

                // 3. Read from staged Pending Change payload if present (and not orphaned).
                let tree = self.load_tree()?;
                let item = tree.items_by_id.get(&resolved_id);
                if !orphaned {
                    if let Some(staged) = item.and_then(|i| i.staged_payload_path.as_ref()) {
                        let buf = read_path_slice(staged, offset, size as usize)?;
                        return Ok(ReadResponse::new(buf));
                    }
                }

                // 4. Determine local hydration state.
                let hydration_state = self
                    .content_cache
                    .item_state(&resolved_id)
                    .unwrap_or(ItemHydrationState::OnlineOnly);

                // If the file is already fully local (Cached or AvailableOffline) and the system
                // is sleeping or offline, serve directly from local storage without network waits!
                let is_locally_complete = matches!(
                    hydration_state,
                    ItemHydrationState::Cached | ItemHydrationState::AvailableOffline
                );
                if is_locally_complete && self.sleep_guard.is_sleeping() {
                    let offline_res = if let Some(mut opened) = opened_cache.clone() {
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
                            .read_range(&resolved_id, offset, size as usize, ReadMode::Offline)
                            .await
                    };
                    if let Ok(bytes) = offline_res {
                        return Ok(ReadResponse::new(bytes));
                    }
                }

                // 5. Invoke ReadGuard (e.g. Ticket #1294 thumbnailer guard) for non-complete
                //    (or online_only) reads inside the interruptible wait wrapper!
                if !is_locally_complete {
                    let rel_path = item.map(|i| i.rel_path.as_str()).unwrap_or("");
                    let item_size = item
                        .map(|i| i.size_bytes)
                        .or_else(|| opened_cache.as_ref().map(|o| o.size_bytes))
                        .unwrap_or(0);
                    let mime_type = item.and_then(|i| i.mime_type.as_deref());
                    let mtime_override = self
                        .lock_state()
                        .ok()
                        .and_then(|s| s.mtime_overrides.get(&resolved_id).copied());
                    let mtime = mtime_override
                        .or_else(|| item.map(|i| i.modified_at))
                        .unwrap_or(UNIX_EPOCH);
                    let modified_at_secs = match mtime.duration_since(UNIX_EPOCH) {
                        Ok(d) => i64::try_from(d.as_secs()).unwrap_or(i64::MAX),
                        Err(e) => -i64::try_from(e.duration().as_secs()).unwrap_or(0),
                    };
                    let hidden = item
                        .and_then(|i| i.remote.as_ref())
                        .is_some_and(|r| r.hidden);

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
                                modified_at_secs,
                                hidden,
                            };
                            Ok(self.read_guard.check_read(guard_ctx).await)
                        })
                        .await?;

                    if let ReadGuardDecision::Deny(errno_code) = decision {
                        return Err(Errno::from_i32(errno_code));
                    }
                }

                // 6. Read via ContentCache (durable offline -> auto-cache -> Range download).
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
                            Err(err) => {
                                // On timeout, sleep, or transport drop, still serve locally
                                // available cached/offline bytes before surfacing the error.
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
                file,
                append,
                writable,
            } => {
                if !writable {
                    return Err(Errno::EBADF);
                }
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
                working,
                append,
                writable,
                orphaned,
                ..
            } => {
                if !writable {
                    return Err(Errno::EBADF);
                }
                let resolved_id = self.resolve_mapped_id(&item_id);
                let wf = if let Some(existing) = working {
                    existing
                } else if orphaned {
                    let (p, f) = self.create_working_file(&[])?;
                    let orphan_wf = Arc::new(Mutex::new(SharedWorkingFile {
                        path: p,
                        file: f,
                        size: 0,
                        write_gen: 0,
                        committed_gen: 0,
                        ref_count: 1,
                        orphaned: true,
                    }));
                    let mut state = self.lock_state()?;
                    if let Some(OpenHandleEntry {
                        kind: OpenHandleKind::Synced { working: slot, .. },
                        ..
                    }) = state.open_handles.get_mut(&file_handle.0)
                    {
                        *slot = Some(Arc::clone(&orphan_wf));
                    }
                    orphan_wf
                } else {
                    let wf = self
                        .acquire_or_create_working_file(context, &resolved_id, false)
                        .await?;
                    let mut state = self.lock_state()?;
                    if let Some(OpenHandleEntry {
                        kind: OpenHandleKind::Synced { working: slot, .. },
                        ..
                    }) = state.open_handles.get_mut(&file_handle.0)
                    {
                        *slot = Some(Arc::clone(&wf));
                    }
                    wf
                };

                {
                    let mut guard = wf.lock().map_err(|_| Errno::EIO)?;
                    let write_offset = if append { guard.size } else { offset };
                    guard
                        .file
                        .write_all_at(data.as_ref(), write_offset)
                        .map_err(io_err_to_errno)?;
                    guard.size = guard
                        .size
                        .max(write_offset.saturating_add(data.len() as u64));
                    guard.write_gen = guard.write_gen.saturating_add(1);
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
        let local_file = {
            let state = self.lock_state()?;
            match state.open_handles.get(&file_handle.0) {
                Some(OpenHandleEntry {
                    kind: OpenHandleKind::LocalFile { file, .. },
                    ..
                }) => Some(Arc::clone(file)),
                _ => None,
            }
        };
        if let Some(file) = local_file {
            let _ = file.sync_all();
        }
        Ok(())
    }

    async fn release(
        &self,
        ino: INodeNo,
        file_handle: FileHandle,
        _flags: OpenFlags,
        _lock_owner: Option<LockOwner>,
        _flush: bool,
    ) -> FuseResult<()> {
        let commit_res = self.commit_handle_if_dirty(file_handle.0);

        let cleanup = {
            let mut state = self.lock_state()?;
            let removed = state.open_handles.remove(&file_handle.0);
            state.maybe_reap_unlinked_inode(ino.0);

            if let Some(OpenHandleEntry {
                kind:
                    OpenHandleKind::Synced {
                        item_id,
                        working: Some(wf),
                        ..
                    },
                ..
            }) = removed
            {
                let mut should_remove_from_map = false;
                let mut file_to_dispose: Option<(PathBuf, bool)> = None;
                if let Ok(mut guard) = wf.lock() {
                    guard.ref_count = guard.ref_count.saturating_sub(1);
                    if guard.ref_count == 0 {
                        should_remove_from_map = true;
                        let failed_uncommitted = !guard.orphaned && guard.is_dirty();
                        file_to_dispose = Some((guard.path.clone(), failed_uncommitted));
                    }
                }
                if should_remove_from_map {
                    if let Some(mapped) = state.working_files.get(&item_id) {
                        if Arc::ptr_eq(mapped, &wf) {
                            state.working_files.remove(&item_id);
                        }
                    }
                }
                file_to_dispose.map(|(p, failed)| (item_id, p, failed))
            } else {
                None
            }
        };

        if let Some((item_id, path, failed_uncommitted)) = cleanup {
            if failed_uncommitted || commit_res.is_err() {
                // Preserve user's unsaved bytes in durable recovery directory instead of deleting!
                self.preserve_failed_working_file(&item_id, &path);
            } else {
                let _ = fs::remove_file(path);
            }
        }
        commit_res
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

        if is_status_metadata_name(name_str) {
            return Err(Errno::EROFS);
        }
        if parent == INodeNo::ROOT && self.find_virtual_root_file(name_str).is_some() {
            return Err(Errno::EROFS);
        }

        let child_rel = join_rel_path(&parent_info.rel_path, name_str);
        let zone = classify_zone(&child_rel, parent_info.zone);

        match zone {
            PathZone::LocalTrash => {
                if name_str == STUB_MARKER_DIR {
                    return Err(Errno::EACCES);
                }
                let disk_path = self.disk_path_for_trash(&child_rel)?;
                let meta = fs::symlink_metadata(&disk_path).map_err(io_err_to_errno)?;
                if meta.is_dir() {
                    return Err(Errno::EISDIR);
                }
                let open_fd = File::open(&disk_path).ok().map(Arc::new);
                fs::remove_file(&disk_path).map_err(io_err_to_errno)?;
                self.remove_trash_stub_marker(&child_rel);
                let mut state = self.lock_state()?;
                if let Some(&ino) = state.trash_path_to_ino.get(&child_rel) {
                    state.mark_unlinked(
                        ino,
                        meta.len(),
                        meta.modified().unwrap_or(UNIX_EPOCH),
                        open_fd,
                    );
                    state.maybe_reap_unlinked_inode(ino);
                }
                Ok(())
            }
            PathZone::LocalIgnored => {
                let disk_path = self.disk_path_for_ignored(&child_rel)?;
                let meta = fs::symlink_metadata(&disk_path).map_err(io_err_to_errno)?;
                if meta.is_dir() {
                    return Err(Errno::EISDIR);
                }
                let open_fd = File::open(&disk_path).ok().map(Arc::new);
                fs::remove_file(&disk_path).map_err(io_err_to_errno)?;
                let mut state = self.lock_state()?;
                if let Some(&ino) = state.ignored_path_to_ino.get(&child_rel) {
                    state.mark_unlinked(
                        ino,
                        meta.len(),
                        meta.modified().unwrap_or(UNIX_EPOCH),
                        open_fd,
                    );
                    state.maybe_reap_unlinked_inode(ino);
                }
                Ok(())
            }
            PathZone::Synced => {
                let parent_id = parent_info.synced_parent_id.as_deref().unwrap_or("");
                let item = tree.find_child(parent_id, name_str).ok_or(Errno::ENOENT)?;
                if self.is_item_vacated(&item.id) {
                    return Err(Errno::ENOENT);
                }
                if item.is_dir {
                    return Err(Errno::EISDIR);
                }
                let _ = self
                    .offline_engine
                    .queue_trash(&item.id)
                    .map_err(drive_err_to_errno)?;
                self.touch_dir_mtime(parent_info.synced_parent_id.as_deref());
                self.invalidate_tree_cache();
                self.notify_local_mutation();
                let mut state = self.lock_state()?;
                state.orphan_item_handles(&item.id);
                if let Some(&ino) = state.item_id_to_ino.get(&item.id) {
                    state.mark_unlinked(ino, item.size_bytes, item.modified_at, None);
                    state.maybe_reap_unlinked_inode(ino);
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

        if is_status_metadata_name(name_str) {
            return Err(Errno::ENOTDIR);
        }

        let child_rel = join_rel_path(&parent_info.rel_path, name_str);
        let zone = classify_zone(&child_rel, parent_info.zone);

        match zone {
            PathZone::LocalTrash => {
                if name_str == STUB_MARKER_DIR {
                    return Err(Errno::EACCES);
                }
                let disk_path = self.disk_path_for_trash(&child_rel)?;
                let meta = fs::symlink_metadata(&disk_path).map_err(io_err_to_errno)?;
                if !meta.is_dir() {
                    return Err(Errno::ENOTDIR);
                }
                fs::remove_dir(&disk_path).map_err(io_err_to_errno)?;
                self.remove_trash_stub_marker(&child_rel);
                let mut state = self.lock_state()?;
                if let Some(&ino) = state.trash_path_to_ino.get(&child_rel) {
                    state.mark_unlinked(ino, 0, SystemTime::now(), None);
                    state.maybe_reap_unlinked_inode(ino);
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
                    state.maybe_reap_unlinked_inode(ino);
                }
                Ok(())
            }
            PathZone::Synced => {
                let parent_id = parent_info.synced_parent_id.as_deref().unwrap_or("");
                let item = tree.find_child(parent_id, name_str).ok_or(Errno::ENOENT)?;
                if self.is_item_vacated(&item.id) {
                    return Err(Errno::ENOENT);
                }
                if !item.is_dir {
                    return Err(Errno::ENOTDIR);
                }
                let has_visible_synced_children = tree.children_of(&item.id).into_iter().any(|c| {
                    !is_ignored_path(&c.rel_path)
                        && !is_status_metadata_name(&c.name)
                        && !self.is_item_vacated(&c.id)
                });
                if has_visible_synced_children || self.has_local_ignored_children(&item.rel_path) {
                    return Err(Errno::ENOTEMPTY);
                }
                let _ = self
                    .offline_engine
                    .queue_trash(&item.id)
                    .map_err(drive_err_to_errno)?;
                self.touch_dir_mtime(parent_info.synced_parent_id.as_deref());
                self.invalidate_tree_cache();
                self.notify_local_mutation();
                if let Ok(shadow_dir) = self.disk_path_for_ignored(&item.rel_path) {
                    let _ = fs::remove_dir(shadow_dir);
                }
                let mut state = self.lock_state()?;
                if let Some(&ino) = state.item_id_to_ino.get(&item.id) {
                    state.mark_unlinked(ino, 0, item.modified_at, None);
                    state.maybe_reap_unlinked_inode(ino);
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

        if is_status_metadata_name(src_name) || is_status_metadata_name(dst_name) {
            return Err(Errno::EROFS);
        }
        if (parent == INodeNo::ROOT && self.find_virtual_root_file(src_name).is_some())
            || (new_parent == INodeNo::ROOT && self.find_virtual_root_file(dst_name).is_some())
        {
            return Err(Errno::EROFS);
        }

        let src_rel = join_rel_path(&src_parent.rel_path, src_name);
        let dst_rel = join_rel_path(&dst_parent.rel_path, dst_name);
        let src_zone = classify_zone(&src_rel, src_parent.zone);
        let dst_zone = classify_zone(&dst_rel, dst_parent.zone);

        // Same-path rename: confirm source exists before succeeding as POSIX no-op.
        if src_rel == dst_rel {
            match src_zone {
                PathZone::LocalTrash => {
                    let disk_path = self.disk_path_for_trash(&src_rel)?;
                    let _ = fs::symlink_metadata(&disk_path).map_err(io_err_to_errno)?;
                }
                PathZone::LocalIgnored => {
                    let disk_path = self.disk_path_for_ignored(&src_rel)?;
                    let _ = fs::symlink_metadata(&disk_path).map_err(io_err_to_errno)?;
                }
                PathZone::Synced => {
                    let src_pid = src_parent.synced_parent_id.as_deref().unwrap_or("");
                    let item = tree.find_child(src_pid, src_name).ok_or(Errno::ENOENT)?;
                    if self.is_item_vacated(&item.id) {
                        return Err(Errno::ENOENT);
                    }
                }
            }
            return Ok(());
        }

        match (src_zone, dst_zone) {
            // 1. FreeDesktop `.Trash-$UID/files/...` move of a SYNCED item -> Outpost server Trash!
            (PathZone::Synced, PathZone::LocalTrash) => {
                // Only moves into `.Trash-$UID/files/...` represent FreeDesktop trashing;
                // refuse moving synced items into `.Trash-$UID/info/...` or root.
                if !is_trash_files_entry(&dst_rel) {
                    return Err(Errno::EINVAL);
                }
                let src_parent_id = src_parent.synced_parent_id.as_deref().unwrap_or("");
                let src_item = tree
                    .find_child(src_parent_id, src_name)
                    .ok_or(Errno::ENOENT)?
                    .clone();
                if self.is_item_vacated(&src_item.id) {
                    return Err(Errno::ENOENT);
                }
                let dst_disk = Self::ensure_local_parent_dir(&self.local_trash_dir, &dst_rel)?;
                if no_replace && dst_disk.exists() {
                    return Err(Errno::EEXIST);
                }

                // Prepare local Trash target BEFORE queuing server Trash so a local I/O error
                // never leaves the server item trashed while returning an error!
                if dst_disk.is_dir() {
                    fs::remove_dir_all(&dst_disk).map_err(io_err_to_errno)?;
                } else if dst_disk.exists() {
                    fs::remove_file(&dst_disk).map_err(io_err_to_errno)?;
                }

                let mut moved_ignored_shadow = false;
                let shadow_src = self.disk_path_for_ignored(&src_item.rel_path).ok();
                if src_item.is_dir {
                    // CRITICAL DATA SAFETY: Preserve any local-only ignored subtree (such as
                    // `.git/` with unpushed commits!) inside `.Trash-$UID/files/<folder>/`
                    // instead of deleting it!
                    if let Some(ref shadow) = shadow_src {
                        if shadow.exists() {
                            move_local_path(shadow, &dst_disk).map_err(io_err_to_errno)?;
                            moved_ignored_shadow = true;
                        } else {
                            fs::create_dir_all(&dst_disk).map_err(io_err_to_errno)?;
                        }
                    } else {
                        fs::create_dir_all(&dst_disk).map_err(io_err_to_errno)?;
                    }
                } else {
                    OpenOptions::new()
                        .create(true)
                        .write(true)
                        .truncate(true)
                        .mode(0o600)
                        .open(&dst_disk)
                        .map_err(io_err_to_errno)?;
                }

                if let Err(err) = self.mark_trash_stub(&dst_rel, &src_item.id) {
                    if moved_ignored_shadow {
                        if let Some(ref shadow) = shadow_src {
                            let _ = move_local_path(&dst_disk, shadow);
                        }
                    } else {
                        let _ = remove_any_local(&dst_disk);
                    }
                    return Err(io_err_to_errno(err));
                }

                if let Err(err) = self.offline_engine.queue_trash(&src_item.id) {
                    self.remove_trash_stub_marker(&dst_rel);
                    if moved_ignored_shadow {
                        if let Some(ref shadow) = shadow_src {
                            let _ = move_local_path(&dst_disk, shadow);
                        }
                    } else {
                        let _ = remove_any_local(&dst_disk);
                    }
                    return Err(drive_err_to_errno(err));
                }

                self.invalidate_tree_cache();
                self.notify_local_mutation();
                let mut state = self.lock_state()?;
                state.orphan_item_handles(&src_item.id);
                if let Some(&src_ino) = state.item_id_to_ino.get(&src_item.id) {
                    state.rebind_inode(
                        src_ino,
                        NodeKind::LocalTrash {
                            rel_path: dst_rel,
                            is_dir: src_item.is_dir,
                        },
                        None,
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
                if self.is_trash_stub(&src_rel) {
                    let _ = fs::rename(
                        self.stub_marker_path(&src_rel),
                        self.stub_marker_path(&dst_rel),
                    );
                }
                let mut state = self.lock_state()?;
                if let Some(&src_ino) = state.trash_path_to_ino.get(&src_rel) {
                    state.rebind_inode(
                        src_ino,
                        NodeKind::LocalTrash {
                            rel_path: dst_rel,
                            is_dir: meta.is_dir(),
                        },
                        None,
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
                        None,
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
                        None,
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
                let reclaimed_id = self.claim_vacated_path(&dst_rel);
                let existing_dst = tree
                    .find_child(dst_parent_id.unwrap_or(""), dst_name)
                    .filter(|c| !self.is_item_vacated(&c.id))
                    .cloned();
                if no_replace && existing_dst.is_some() {
                    return Err(Errno::EEXIST);
                }
                let bytes = fs::read(&src_disk).map_err(io_err_to_errno)?;

                let (target_item_id, displaced_meta) = if let Some(vacated_id) = reclaimed_id {
                    self.offline_engine
                        .queue_atomic_save(None, &vacated_id, Some(&bytes))
                        .map_err(drive_err_to_errno)?;
                    (vacated_id, None)
                } else if let Some(dst_item) = existing_dst {
                    if dst_item.is_dir {
                        return Err(Errno::EISDIR);
                    }
                    self.offline_engine
                        .queue_atomic_save(None, &dst_item.id, Some(&bytes))
                        .map_err(drive_err_to_errno)?;
                    (
                        dst_item.id,
                        Some((dst_item.size_bytes, dst_item.modified_at)),
                    )
                } else {
                    let rec = self
                        .offline_engine
                        .queue_create_file(dst_parent_id, dst_name, &bytes)
                        .map_err(drive_err_to_errno)?;
                    (rec.item_id.ok_or(Errno::EIO)?, None)
                };
                self.invalidate_tree_cache();
                self.notify_local_mutation();
                let _ = fs::remove_file(&src_disk);

                let mut state = self.lock_state()?;
                state.orphan_item_handles(&target_item_id);
                if let Some(&src_ino) = state.ignored_path_to_ino.get(&src_rel) {
                    state.rebind_inode(
                        src_ino,
                        NodeKind::Synced {
                            item_id: target_item_id,
                            is_dir: false,
                        },
                        displaced_meta,
                    );
                }
                Ok(())
            }

            // 5. Synced file renamed to an ignored backup filename (e.g. Vim/Emacs `note.md -> note.md~`):
            //    Copy bytes to the local backup and hold a vacated reservation for `src_rel` so
            //    an immediate editor create/rename back to `note.md` preserves `item_id` and
            //    active `Share Link`s (instead of trashing and triggering a Share-Link hold!).
            //    If unclaimed after `backup_rename_grace` (or on unmount), queues server Trash.
            (PathZone::Synced, PathZone::LocalIgnored) => {
                let src_parent_id = src_parent.synced_parent_id.as_deref().unwrap_or("");
                let src_item = tree
                    .find_child(src_parent_id, src_name)
                    .ok_or(Errno::ENOENT)?
                    .clone();
                if self.is_item_vacated(&src_item.id) {
                    return Err(Errno::ENOENT);
                }
                if src_item.is_dir {
                    return Err(Errno::EXDEV);
                }
                let dst_disk = Self::ensure_local_parent_dir(&self.local_ignored_dir, &dst_rel)?;
                if no_replace && dst_disk.exists() {
                    return Err(Errno::EEXIST);
                }
                self.flush_working_file_for_item(&src_item.id)?;
                let bytes = self.read_full_synced_bytes(context, &src_item).await?;
                fs::write(&dst_disk, &bytes).map_err(io_err_to_errno)?;

                let grace = self.options.backup_rename_grace;
                let fs_clone = self.clone();
                let rel_key = src_rel.clone();
                let item_id_for_task = src_item.id.clone();
                let expiry_task = if grace.is_zero() {
                    let _ = self
                        .offline_engine
                        .queue_trash(&src_item.id)
                        .map_err(drive_err_to_errno)?;
                    self.invalidate_tree_cache();
                    self.notify_local_mutation();
                    None
                } else {
                    Some(tokio::spawn(async move {
                        tokio::time::sleep(grace).await;
                        let should_trash = {
                            let Ok(mut state) = fs_clone.state.lock() else {
                                return;
                            };
                            if let Some(res) = state.vacated_by_path.get(&rel_key) {
                                if res.item_id == item_id_for_task {
                                    state.vacated_by_path.remove(&rel_key);
                                    state.vacated_item_ids.remove(&item_id_for_task);
                                    true
                                } else {
                                    false
                                }
                            } else {
                                false
                            }
                        };
                        if should_trash {
                            let _ = fs_clone.offline_engine.queue_trash(&item_id_for_task);
                            fs_clone.invalidate_tree_cache();
                            fs_clone.notify_local_mutation();
                        }
                    }))
                };

                let mut state = self.lock_state()?;
                state.orphan_item_handles(&src_item.id);
                if let Some(task) = expiry_task {
                    state.vacated_item_ids.insert(src_item.id.clone());
                    state.vacated_by_path.insert(
                        src_rel,
                        VacatedReservation {
                            item_id: src_item.id.clone(),
                            expiry_task: Some(task),
                        },
                    );
                }
                if let Some(&src_ino) = state.item_id_to_ino.get(&src_item.id) {
                    state.rebind_inode(
                        src_ino,
                        NodeKind::LocalIgnored {
                            rel_path: dst_rel,
                            is_dir: false,
                        },
                        None,
                    );
                }
                Ok(())
            }

            // 6. LocalTrash -> Synced or LocalIgnored:
            //    Refuse restoring server-trashed 0-byte stubs (`EOPNOTSUPP`) so file managers
            //    can never overwrite or upload an empty file while real bytes sit in Outpost Trash.
            (PathZone::LocalTrash, PathZone::Synced) => {
                if self.is_trash_stub(&src_rel) {
                    return Err(Errno::EOPNOTSUPP);
                }
                // Non-stub files inside `.Trash-$UID` (e.g. a local-only file moved into Trash)
                // should also not accidentally restore as a synced file unless regular non-stub.
                Err(Errno::EOPNOTSUPP)
            }
            (PathZone::LocalTrash, PathZone::LocalIgnored) => {
                let src_disk = self.disk_path_for_trash(&src_rel)?;
                let dst_disk = Self::ensure_local_parent_dir(&self.local_ignored_dir, &dst_rel)?;
                let meta = fs::symlink_metadata(&src_disk).map_err(io_err_to_errno)?;
                if no_replace && dst_disk.exists() {
                    return Err(Errno::EEXIST);
                }
                move_local_path(&src_disk, &dst_disk).map_err(io_err_to_errno)?;
                self.remove_trash_stub_marker(&src_rel);
                let mut state = self.lock_state()?;
                if let Some(&src_ino) = state.trash_path_to_ino.get(&src_rel) {
                    state.rebind_inode(
                        src_ino,
                        NodeKind::LocalIgnored {
                            rel_path: dst_rel,
                            is_dir: meta.is_dir(),
                        },
                        None,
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
                if self.is_item_vacated(&src_item.id) {
                    return Err(Errno::ENOENT);
                }

                // Check for a vacated backup-rename reservation at `dst_rel` (two-step swap save).
                let reclaimed_id = if !src_item.is_dir {
                    self.claim_vacated_path(&dst_rel)
                } else {
                    None
                };

                let dst_item = tree
                    .find_child(dst_parent_key, dst_name)
                    .filter(|c| !self.is_item_vacated(&c.id))
                    .cloned();

                if no_replace && (dst_item.is_some() || reclaimed_id.is_some()) {
                    return Err(Errno::EEXIST);
                }

                if !src_item.is_dir {
                    self.flush_working_file_for_item(&src_item.id)?;
                }

                if let Some(target_id) = reclaimed_id {
                    let refreshed_tree = self.load_tree()?;
                    let refreshed_src = refreshed_tree
                        .items_by_id
                        .get(&src_item.id)
                        .unwrap_or(&src_item);
                    let bytes = self.read_full_synced_bytes(context, refreshed_src).await?;
                    self.offline_engine
                        .queue_atomic_save(Some(&src_item.id), &target_id, Some(&bytes))
                        .map_err(drive_err_to_errno)?;
                    self.invalidate_tree_cache();
                    self.notify_local_mutation();
                    let mut state = self.lock_state()?;
                    state.orphan_item_handles(&src_item.id);
                    state.orphan_item_handles(&target_id);
                    if let Some(&src_ino) = state.item_id_to_ino.get(&src_item.id) {
                        state.rebind_inode(
                            src_ino,
                            NodeKind::Synced {
                                item_id: target_id,
                                is_dir: false,
                            },
                            None,
                        );
                    }
                    return Ok(());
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
                            let has_visible =
                                tree.children_of(&existing_dst.id).into_iter().any(|c| {
                                    !is_ignored_path(&c.rel_path)
                                        && !is_status_metadata_name(&c.name)
                                        && !self.is_item_vacated(&c.id)
                                });
                            if has_visible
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
                            self.relocate_ignored_shadow_dir(&src_item.rel_path, &dst_rel)?;
                            return Ok(());
                        }

                        // Regular file renamed over an existing regular file:
                        // Coalesce into an in-place update preserving `existing_dst.id`
                        // and all active `Share Link`s (Obsidian / LibreOffice / VS Code)!
                        // Never trash `existing_dst` if reading `src_item` fails.
                        let refreshed_tree = self.load_tree()?;
                        let refreshed_src = refreshed_tree
                            .items_by_id
                            .get(&src_item.id)
                            .unwrap_or(&src_item);

                        let bytes = self.read_full_synced_bytes(context, refreshed_src).await?;
                        self.offline_engine
                            .queue_atomic_save(Some(&src_item.id), &existing_dst.id, Some(&bytes))
                            .map_err(drive_err_to_errno)?;
                        self.invalidate_tree_cache();
                        self.notify_local_mutation();

                        let mut state = self.lock_state()?;
                        state.orphan_item_handles(&src_item.id);
                        state.orphan_item_handles(&existing_dst.id);
                        if let Some(&src_ino) = state.item_id_to_ino.get(&src_item.id) {
                            state.rebind_inode(
                                src_ino,
                                NodeKind::Synced {
                                    item_id: existing_dst.id.clone(),
                                    is_dir: false,
                                },
                                Some((existing_dst.size_bytes, existing_dst.modified_at)),
                            );
                        }
                        Ok(())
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
                            self.relocate_ignored_shadow_dir(&src_item.rel_path, &dst_rel)?;
                        }
                        Ok(())
                    }
                }
            }
        }
    }

    async fn opendir(
        &self,
        _context: &RequestContext,
        ino: INodeNo,
        _flags: OpenFlags,
    ) -> FuseResult<OpenResponse> {
        let entries = self.build_dir_snapshot(ino)?;
        let fh = {
            let mut state = self.lock_state()?;
            let fh = state.alloc_fh();
            state.open_dirs.insert(fh, OpenDirSnapshot { entries });
            fh
        };
        Ok(OpenResponse::new(FileHandle(fh), FopenFlags::empty()))
    }

    async fn releasedir(
        &self,
        _ino: INodeNo,
        file_handle: FileHandle,
        _flags: OpenFlags,
    ) -> FuseResult<()> {
        if let Ok(mut state) = self.lock_state() {
            state.open_dirs.remove(&file_handle.0);
        }
        Ok(())
    }

    async fn readdir(
        &self,
        _context: &RequestContext,
        ino: INodeNo,
        file_handle: FileHandle,
        offset: u64,
        mut builder: DirEntListBuilder,
    ) -> FuseResult<DirEntList> {
        let entries = {
            let state = self.lock_state()?;
            state
                .open_dirs
                .get(&file_handle.0)
                .map(|s| s.entries.clone())
        };
        let entries = match entries {
            Some(snap) => snap,
            None => self.build_dir_snapshot(ino)?,
        };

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
        mask: AccessFlags,
    ) -> FuseResult<()> {
        let kind = self.resolve_node_kind(ino.0)?;
        if matches!(
            kind,
            NodeKind::VirtualFile { .. } | NodeKind::VirtualStatusFile { .. }
        ) && mask.contains(AccessFlags::W_OK)
        {
            return Err(Errno::EROFS);
        }
        Ok(())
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
        fs_ref.attr_for_synced(ino, existing, None, None)
    }
}

fn resolve_time_or_now(t: Option<TimeOrNow>) -> Option<SystemTime> {
    match t? {
        TimeOrNow::SpecificTime(st) => Some(st),
        TimeOrNow::Now => Some(SystemTime::now()),
    }
}

fn apply_local_times(
    path: &Path,
    is_dir: bool,
    atime: Option<TimeOrNow>,
    mtime: Option<TimeOrNow>,
) {
    if is_dir {
        return;
    }
    let atime_v = resolve_time_or_now(atime);
    let mtime_v = resolve_time_or_now(mtime);
    if atime_v.is_none() && mtime_v.is_none() {
        return;
    }
    if let Ok(file) = OpenOptions::new().write(true).open(path) {
        let mut times = FileTimes::new();
        if let Some(a) = atime_v {
            times = times.set_accessed(a);
        }
        if let Some(m) = mtime_v {
            times = times.set_modified(m);
        }
        let _ = file.set_times(times);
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

fn read_fd_slice(file: &File, offset: u64, len: usize) -> FuseResult<Vec<u8>> {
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

fn read_fd_all(file: &File, size: u64) -> FuseResult<Vec<u8>> {
    let len = usize::try_from(size).map_err(|_| Errno::EFBIG)?;
    read_fd_slice(file, 0, len)
}

fn read_path_slice(path: &Path, offset: u64, len: usize) -> FuseResult<Vec<u8>> {
    let file = File::open(path).map_err(io_err_to_errno)?;
    read_fd_slice(&file, offset, len)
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

fn remove_any_local(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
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

fn format_unix_secs_rfc3339(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let hour = rem / 3600;
    let minute = (rem % 3600) / 60;
    let second = rem % 60;

    // Howard Hinnant civil-from-days algorithm (UTC Gregorian).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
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

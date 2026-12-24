//! Backup-excluded two-tier local storage keyed by `(instance_url, user_id)` (ADR-0039).
//!
//! Strictly separates:
//! - **Disposable cache tier** (`$XDG_CACHE_HOME/outpost-drive/<account_key>/`):
//!   `CACHEDIR.TAG`, SQLite remote tree snapshot + sync cursor (`cache.sqlite`),
//!   and disposable auto-cache block directory (`blocks/`). Rebuildable cleanly on
//!   `410 sync_cursor_expired` or cache schema bump without touching durable state.
//! - **Forward-only migrated durable tier** (`$XDG_DATA_HOME/outpost-drive/<account_key>/`):
//!   forward-only migrated SQLite DB (`durable.sqlite`) holding account identity,
//!   `Available Offline` marks, `Pending Changes`, unresolved conflicts, lock status,
//!   and durable revocation recovery state, plus the `offline/` directory for
//!   `Available Offline` file bytes (immune to cache wipes), `staged/` for unsent
//!   payloads, and `conflicts/` for read-only server copies.

use std::ffi::OsStr;
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, ErrorCode, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::config::{AccountKey, InstanceUrl};
use crate::error::{DriveError, Result};
use crate::protocol::RevocationAction;

/// Exact 43-byte FreeDesktop Cache Directory Tagging Standard header.
pub const CACHEDIR_TAG_SIGNATURE: &str = "Signature: 8a477f597d28d172789f06886806bc55";

const CACHEDIR_TAG_BODY: &str = "Signature: 8a477f597d28d172789f06886806bc55\n\
# This file is a cache directory tag created by Outpost Drive.\n\
# For information about cache directory tags, see https://bford.info/cachedir/\n";

/// Current schema version for the disposable `cache.sqlite` database.
pub const CACHE_SCHEMA_VERSION: u32 = 2;

/// Current forward-only schema version for the durable `durable.sqlite` database.
pub const DURABLE_SCHEMA_VERSION: u32 = 4;

const APP_DIR_NAME: &str = "outpost-drive";
const ACCOUNT_STATE_INSTANCE_URL: &str = "instance_url";
const ACCOUNT_STATE_USER_ID: &str = "user_id";
const ACCOUNT_STATE_LOCKED: &str = "locked";
const ACCOUNT_STATE_LOCK_REASON: &str = "lock_reason";
const ACCOUNT_STATE_LOCKED_AT: &str = "locked_at";
const ACCOUNT_STATE_PENDING_REVOCATION_ACTION: &str = "pending_revocation_action";
const ACCOUNT_STATE_PENDING_REVOCATION_REASON: &str = "pending_revocation_reason";
const ACCOUNT_STATE_VERIFICATION_PENDING_REASON: &str = "revocation_verification_pending_reason";
const ACCOUNT_STATE_PENDING_CHANGE_SEQ: &str = "pending_change_seq";

/// Root directories for the disposable cache tier and durable data tier.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StorageRoots {
    /// Base directory for disposable cache (`$XDG_CACHE_HOME/outpost-drive`).
    pub cache_root: PathBuf,
    /// Base directory for durable state (`$XDG_DATA_HOME/outpost-drive`).
    pub data_root: PathBuf,
}

/// Summary of an account discovered on disk in the durable tier (used to detect
/// when a different User signs in to an Instance with a locked previous User's data).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredAccountMetadata {
    pub account_key: AccountKey,
    pub lock_status: LockStatus,
    pub pending_revocation: Option<PendingRevocation>,
}

impl StorageRoots {
    /// Resolves `StorageRoots` from standard XDG environment variables
    /// (`XDG_CACHE_HOME`, `XDG_DATA_HOME`, falling back to `$HOME/.cache` and
    /// `$HOME/.local/share`). Per the FreeDesktop XDG spec, empty or relative
    /// XDG env values are ignored in favor of the `$HOME` fallback.
    pub fn from_xdg_env() -> Result<Self> {
        let home = std::env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from);
        let xdg_cache = std::env::var_os("XDG_CACHE_HOME");
        let xdg_data = std::env::var_os("XDG_DATA_HOME");
        Self::resolve_from_env_values(xdg_cache.as_deref(), xdg_data.as_deref(), home.as_deref())
    }

    /// Resolves `StorageRoots` from explicit XDG base directories
    /// (appending `"outpost-drive"` to each).
    pub fn from_xdg_dirs(
        xdg_cache_home: impl Into<PathBuf>,
        xdg_data_home: impl Into<PathBuf>,
    ) -> Self {
        Self {
            cache_root: xdg_cache_home.into().join(APP_DIR_NAME),
            data_root: xdg_data_home.into().join(APP_DIR_NAME),
        }
    }

    /// Deterministic helper used by `from_xdg_env` and unit tests.
    pub fn resolve_from_env_values(
        xdg_cache_home: Option<&OsStr>,
        xdg_data_home: Option<&OsStr>,
        home: Option<&Path>,
    ) -> Result<Self> {
        let cache_base = resolve_xdg_base(xdg_cache_home, home, &[".cache"], "XDG_CACHE_HOME")?;
        let data_base =
            resolve_xdg_base(xdg_data_home, home, &[".local", "share"], "XDG_DATA_HOME")?;
        Ok(Self::from_xdg_dirs(cache_base, data_base))
    }

    /// Computes the canonical cache-tier path for persisted passive update-check state
    /// (`$XDG_CACHE_HOME/outpost-drive/update_check.json`).
    pub fn update_check_state_path(&self) -> PathBuf {
        self.cache_root.join("update_check.json")
    }

    /// Computes all per-account paths keyed by `(instance_url, user_id)`.
    pub fn account_paths(&self, key: &AccountKey) -> AccountStoragePaths {
        let dir_key = key.dir_key();
        let cache_app_dir = self.cache_root.clone();
        let cache_dir = cache_app_dir.join(&dir_key);
        let data_app_dir = self.data_root.clone();
        let data_dir = data_app_dir.join(&dir_key);

        AccountStoragePaths {
            app_cache_tag_path: cache_app_dir.join("CACHEDIR.TAG"),
            cache_tag_path: cache_dir.join("CACHEDIR.TAG"),
            cache_db_path: cache_dir.join("cache.sqlite"),
            blocks_dir: cache_dir.join("blocks"),
            cache_app_dir,
            cache_dir,
            durable_db_path: data_dir.join("durable.sqlite"),
            offline_dir: data_dir.join("offline"),
            staged_dir: data_dir.join("staged"),
            conflicts_dir: data_dir.join("conflicts"),
            data_app_dir,
            data_dir,
        }
    }

    /// Scans the durable root for stored account databases and returns their recorded
    /// `(instance_url, user_id)` identity, lock status, and any pending revocation.
    /// Enables detecting and wiping another User's locked local state on sign-in (ADR-0039).
    pub fn list_stored_accounts(&self) -> Result<Vec<StoredAccountMetadata>> {
        let entries = match fs::read_dir(&self.data_root) {
            Ok(rd) => rd,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(source) => {
                return Err(DriveError::Io {
                    path: self.data_root.clone(),
                    source,
                });
            }
        };

        let mut accounts = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|source| DriveError::Io {
                path: self.data_root.clone(),
                source,
            })?;
            let db_path = entry.path().join("durable.sqlite");
            if !db_path.is_file() {
                continue;
            }
            let conn = Connection::open_with_flags(
                &db_path,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
                    | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
            .map_err(map_db_err)?;
            let _ = conn.busy_timeout(std::time::Duration::from_secs(5));
            let Some(url_raw) = get_account_state(&conn, ACCOUNT_STATE_INSTANCE_URL)? else {
                continue;
            };
            let Some(user_id) = get_account_state(&conn, ACCOUNT_STATE_USER_ID)? else {
                continue;
            };
            let Ok(instance_url) = InstanceUrl::parse(&url_raw) else {
                continue;
            };
            let Ok(account_key) = AccountKey::new(instance_url, user_id) else {
                continue;
            };
            let lock_status = read_lock_status(&conn)?;
            let pending_revocation = read_pending_revocation(&conn)?;
            accounts.push(StoredAccountMetadata {
                account_key,
                lock_status,
                pending_revocation,
            });
        }
        Ok(accounts)
    }
}

fn resolve_xdg_base(
    xdg_var: Option<&OsStr>,
    home: Option<&Path>,
    home_suffix: &[&str],
    var_name: &str,
) -> Result<PathBuf> {
    if let Some(raw) = xdg_var {
        let p = Path::new(raw);
        if !raw.is_empty() && p.is_absolute() {
            return Ok(p.to_path_buf());
        }
    }
    let home = home.filter(|p| p.is_absolute()).ok_or_else(|| {
        DriveError::InvalidConfig(format!(
            "cannot resolve {var_name}: neither an absolute {var_name} nor an absolute HOME is set"
        ))
    })?;
    let mut out = home.to_path_buf();
    for seg in home_suffix {
        out.push(seg);
    }
    Ok(out)
}

/// Concrete filesystem paths for one `(instance_url, user_id)` account.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountStoragePaths {
    pub cache_app_dir: PathBuf,
    pub app_cache_tag_path: PathBuf,
    pub cache_dir: PathBuf,
    pub cache_tag_path: PathBuf,
    pub cache_db_path: PathBuf,
    pub blocks_dir: PathBuf,
    pub data_app_dir: PathBuf,
    pub data_dir: PathBuf,
    pub durable_db_path: PathBuf,
    pub offline_dir: PathBuf,
    pub staged_dir: PathBuf,
    pub conflicts_dir: PathBuf,
}

impl AccountStoragePaths {
    /// Directory holding files on the built-in ignore list (`.git/`, lock files, ...).
    /// They exist only on this device and are never uploaded.
    pub fn local_ignored_dir(&self) -> PathBuf {
        self.data_dir.join("local-ignored")
    }

    /// Returns a safe path inside `offline/` for storing an item's `Available Offline`
    /// bytes, rejecting empty or path-traversal IDs.
    pub fn offline_file_path(&self, item_id: &str) -> Result<PathBuf> {
        validate_safe_item_filename(item_id)?;
        Ok(self.offline_dir.join(item_id))
    }

    /// Returns a safe path inside `blocks/` for storing one 256 KiB auto-cache block,
    /// rejecting empty or path-traversal IDs.
    pub fn block_file_path(&self, item_id: &str, block_index: u64) -> Result<PathBuf> {
        validate_safe_item_filename(item_id)?;
        Ok(self.blocks_dir.join(format!("{item_id}.{block_index}.blk")))
    }

    /// Returns a safe path inside `staged/` for storing an unsent `Pending Changes`
    /// payload file, rejecting empty or path-traversal names.
    pub fn staged_file_path(&self, filename: &str) -> Result<PathBuf> {
        validate_safe_item_filename(filename)?;
        Ok(self.staged_dir.join(filename))
    }

    /// Returns a safe path inside `conflicts/` for storing a read-only server conflict
    /// copy, rejecting empty or path-traversal names.
    pub fn conflict_file_path(&self, filename: &str) -> Result<PathBuf> {
        validate_safe_item_filename(filename)?;
        Ok(self.conflicts_dir.join(filename))
    }

    /// Resolves a stored relative path (such as `"staged/pch_1.bin"` or
    /// `"conflicts/cnf_1.bin"`) strictly inside this account's durable directory.
    pub fn resolve_durable_relative_path(&self, rel: &str) -> Result<PathBuf> {
        let trimmed = rel.trim();
        let (dir_name, file_name) = trimmed.split_once('/').ok_or_else(|| {
            DriveError::InvalidConfig(format!("invalid durable relative path: {rel:?}"))
        })?;
        validate_safe_item_filename(file_name)?;
        match dir_name {
            "staged" => Ok(self.staged_dir.join(file_name)),
            "conflicts" => Ok(self.conflicts_dir.join(file_name)),
            "offline" => Ok(self.offline_dir.join(file_name)),
            _ => Err(DriveError::InvalidConfig(format!(
                "unsupported durable directory in relative path: {rel:?}"
            ))),
        }
    }
}

/// Validates that an item ID is safe as a single filename inside `offline/` or `blocks/`.
pub(crate) fn validate_safe_item_filename(item_id: &str) -> Result<()> {
    let trimmed = item_id.trim();
    if trimmed.is_empty()
        || trimmed != item_id
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
        || trimmed.contains("..")
    {
        return Err(DriveError::InvalidConfig(format!(
            "unsafe item identifier for local storage path: {item_id:?}"
        )));
    }
    Ok(())
}

/// Remote Drive item metadata mirrored from Outpost into the disposable tree snapshot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteDriveItem {
    pub id: String,
    #[serde(default)]
    pub parent_id: String,
    pub name: String,
    pub kind: String,
    #[serde(default)]
    pub size_bytes: i64,
    #[serde(default)]
    pub modified_at: Option<String>,
    pub path: String,
    #[serde(default)]
    pub mime_type: Option<String>,
    #[serde(default)]
    pub write_etag: Option<String>,
    #[serde(default)]
    pub content_sha256: Option<String>,
    #[serde(default)]
    pub last_modified_device_name: Option<String>,
    #[serde(default)]
    pub last_modified_source: Option<String>,
    #[serde(default)]
    pub starred: bool,
    #[serde(default)]
    pub hidden: bool,
}

impl RemoteDriveItem {
    /// Returns `true` when the content version metadata differs between two snapshots
    /// of the same file (ignoring renames, moves, stars, or device-attribution-only changes).
    pub fn content_version_differs(&self, other: &Self) -> bool {
        self.kind != other.kind
            || self.size_bytes != other.size_bytes
            || self.write_etag != other.write_etag
            || self.content_sha256 != other.content_sha256
            || self.modified_at != other.modified_at
    }
}

/// Sync cursor and snapshot state persisted in the disposable cache DB.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SyncState {
    pub cursor_seq: i64,
    pub snapshot_complete: bool,
}

/// Version metadata for an item with blocks cached in the disposable auto-cache.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CachedFileVersion {
    pub item_id: String,
    pub size_bytes: u64,
    pub http_etag: Option<String>,
    pub write_etag: Option<String>,
    pub content_sha256: Option<String>,
    pub modified_at: Option<String>,
    pub last_verified_at: i64,
    pub complete: bool,
}

/// LRU metadata row for a single 256 KiB auto-cache block in `cache.sqlite`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CachedBlockRecord {
    pub item_id: String,
    pub block_index: u64,
    pub size_bytes: u64,
    pub last_accessed_at: i64,
    pub access_seq: i64,
}

/// Durable metadata for a materialized `Available Offline` file in `$XDG_DATA_HOME/.../offline/`.
/// Stored in `durable.sqlite` so freshness across `410` gaps and cache wipes works for both
/// directly marked files and children inherited from recursively marked folders.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OfflineFileRecord {
    pub item_id: String,
    pub size_bytes: u64,
    pub write_etag: Option<String>,
    pub content_sha256: Option<String>,
    pub modified_at: Option<String>,
    pub synced_at: i64,
}

/// Durable `Available Offline` mark (preserved across cache resets and `lock`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AvailableOfflineMark {
    pub item_id: String,
    pub marked_at: i64,
    pub recursive: bool,
    #[serde(default)]
    pub synced_write_etag: Option<String>,
    #[serde(default)]
    pub synced_content_sha256: Option<String>,
}

/// Durable `Pending Changes` queue record (preserved across cache resets and `lock`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingChangeRecord {
    pub id: String,
    pub item_id: Option<String>,
    pub parent_id: Option<String>,
    pub op: String,
    pub payload_path: Option<String>,
    pub expected_write_etag: Option<String>,
    pub idempotency_key: Option<String>,
    pub created_at: i64,
    pub state: String,
    pub last_error: Option<String>,
    #[serde(default)]
    pub seq: i64,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub destination_parent_id: Option<String>,
    #[serde(default)]
    pub local_path: Option<String>,
    #[serde(default)]
    pub local_sha256: Option<String>,
    #[serde(default)]
    pub local_size_bytes: Option<u64>,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub tus_upload_id: Option<String>,
    #[serde(default)]
    pub tus_offset: u64,
    #[serde(default)]
    pub active_job_id: Option<String>,
    #[serde(default)]
    pub trash_impact_confirmed: bool,
    #[serde(default)]
    pub conflict_id: Option<String>,
}

/// Durable unresolved Drive conflict record (preserved across cache resets and `lock`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConflictRecord {
    pub id: String,
    pub item_id: String,
    pub local_path: String,
    pub server_copy_path: Option<String>,
    pub local_modified_at: Option<i64>,
    pub server_modified_at: Option<i64>,
    pub server_write_etag: Option<String>,
    pub server_content_sha256: Option<String>,
    pub server_device_name: Option<String>,
    pub server_source: Option<String>,
    pub reason: String,
    pub created_at: i64,
    #[serde(default)]
    pub pending_change_id: Option<String>,
    #[serde(default)]
    pub local_copy_path: Option<String>,
    #[serde(default)]
    pub local_sha256: Option<String>,
    #[serde(default)]
    pub active_share_count: u64,
    #[serde(default)]
    pub affected_item_count: u64,
    #[serde(default)]
    pub server_name: Option<String>,
    #[serde(default)]
    pub server_parent_id: Option<String>,
    #[serde(default)]
    pub server_item_id: Option<String>,
}

/// Account lock state stored in the durable tier after a `lock` revocation.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct LockStatus {
    pub locked: bool,
    pub reason: Option<String>,
    pub locked_at: Option<i64>,
}

/// Durable record of a confirmed revocation action (`wipe` or `lock`) persisted before
/// teardown begins so a crash mid-wipe resumes as `wipe` rather than degrading to `lock`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingRevocation {
    pub action: RevocationAction,
    pub reason: Option<String>,
}

/// Thread-safe facade over both the disposable cache tier and forward-only durable tier
/// for one `(instance_url, user_id)` account.
pub struct AccountStorage {
    paths: AccountStoragePaths,
    cache_conn: Mutex<Option<Connection>>,
    durable_conn: Mutex<Option<Connection>>,
}

impl AccountStorage {
    /// Opens (and initializes/migrates) both the forward-only durable tier and the
    /// disposable cache tier.
    ///
    /// Opens and validates the durable tier FIRST so a newer durable schema version
    /// fails closed before creating or modifying any cache-tier directories or files.
    pub fn open(roots: &StorageRoots, key: &AccountKey) -> Result<Self> {
        let paths = roots.account_paths(key);

        // Open and migrate durable tier FIRST before touching the cache tier.
        ensure_durable_dirs(&paths)?;
        let durable = open_and_migrate_durable_db(&paths.durable_db_path, key)?;

        ensure_cache_dirs_and_tags(&paths)?;
        let cache = open_or_rebuild_cache_db(&paths)?;

        Ok(Self {
            paths,
            cache_conn: Mutex::new(Some(cache)),
            durable_conn: Mutex::new(Some(durable)),
        })
    }

    /// Returns the account's resolved storage paths.
    pub fn paths(&self) -> &AccountStoragePaths {
        &self.paths
    }

    /// Reads the current sync cursor and snapshot completion state from `cache.sqlite`.
    pub fn sync_state(&self) -> Result<SyncState> {
        self.with_cache(|conn| {
            let row = conn
                .query_row(
                    "SELECT cursor_seq, snapshot_complete FROM sync_meta WHERE id = 1",
                    [],
                    |r| {
                        Ok(SyncState {
                            cursor_seq: r.get(0)?,
                            snapshot_complete: r.get::<_, i64>(1)? != 0,
                        })
                    },
                )
                .optional()
                .map_err(map_db_err)?;
            Ok(row.unwrap_or_default())
        })
    }

    /// Monotonically advances the sync cursor in `cache.sqlite`.
    pub fn set_cursor_seq(&self, cursor_seq: i64) -> Result<()> {
        let now = now_unix_secs();
        self.with_cache(|conn| {
            conn.execute(
                "UPDATE sync_meta SET cursor_seq = MAX(cursor_seq, ?1), updated_at = ?2 WHERE id = 1",
                params![cursor_seq, now],
            )
            .map_err(map_db_err)?;
            Ok(())
        })
    }

    /// Atomically replaces the entire remote Drive tree snapshot in `cache.sqlite`
    /// and sets `cursor_seq` to page 1's `X-Outpost-Latest-Seq`.
    pub fn replace_remote_tree(&self, items: &[RemoteDriveItem], cursor_seq: i64) -> Result<()> {
        let now = now_unix_secs();
        self.with_cache(|conn| {
            let tx = conn.transaction().map_err(map_db_err)?;
            tx.execute("DELETE FROM remote_items", [])
                .map_err(map_db_err)?;
            {
                let mut stmt = tx
                    .prepare(
                        "INSERT OR REPLACE INTO remote_items (
                            id, parent_id, name, kind, size_bytes, modified_at, rel_path,
                            mime_type, write_etag, content_sha256,
                            last_modified_device_name, last_modified_source, starred, hidden
                        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
                    )
                    .map_err(map_db_err)?;
                for item in items {
                    stmt.execute(params![
                        item.id,
                        item.parent_id,
                        item.name,
                        item.kind,
                        item.size_bytes,
                        item.modified_at,
                        item.path,
                        item.mime_type,
                        item.write_etag,
                        item.content_sha256,
                        item.last_modified_device_name,
                        item.last_modified_source,
                        i64::from(item.starred),
                        i64::from(item.hidden),
                    ])
                    .map_err(map_db_err)?;
                }
            }
            tx.execute(
                "UPDATE sync_meta SET cursor_seq = ?1, snapshot_complete = 1, updated_at = ?2 WHERE id = 1",
                params![cursor_seq, now],
            )
            .map_err(map_db_err)?;
            tx.commit().map_err(map_db_err)?;
            Ok(())
        })
    }

    /// Atomically applies a batch of remote upserts and deletes into `cache.sqlite`
    /// and advances `cursor_seq`.
    pub fn apply_remote_batch(
        &self,
        upserts: &[RemoteDriveItem],
        deletes: &[String],
        cursor_seq: i64,
    ) -> Result<()> {
        let now = now_unix_secs();
        self.with_cache(|conn| {
            let tx = conn.transaction().map_err(map_db_err)?;
            if !upserts.is_empty() {
                let mut stmt = tx
                    .prepare(
                        "INSERT OR REPLACE INTO remote_items (
                            id, parent_id, name, kind, size_bytes, modified_at, rel_path,
                            mime_type, write_etag, content_sha256,
                            last_modified_device_name, last_modified_source, starred, hidden
                        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
                    )
                    .map_err(map_db_err)?;
                for item in upserts {
                    stmt.execute(params![
                        item.id,
                        item.parent_id,
                        item.name,
                        item.kind,
                        item.size_bytes,
                        item.modified_at,
                        item.path,
                        item.mime_type,
                        item.write_etag,
                        item.content_sha256,
                        item.last_modified_device_name,
                        item.last_modified_source,
                        i64::from(item.starred),
                        i64::from(item.hidden),
                    ])
                    .map_err(map_db_err)?;
                }
            }
            if !deletes.is_empty() {
                let mut del_stmt = tx
                    .prepare("DELETE FROM remote_items WHERE id = ?1")
                    .map_err(map_db_err)?;
                for id in deletes {
                    del_stmt.execute(params![id]).map_err(map_db_err)?;
                }
            }
            tx.execute(
                "UPDATE sync_meta SET cursor_seq = MAX(cursor_seq, ?1), updated_at = ?2 WHERE id = 1",
                params![cursor_seq, now],
            )
            .map_err(map_db_err)?;
            tx.commit().map_err(map_db_err)?;
            Ok(())
        })
    }

    /// Upserts one remote Drive item into `cache.sqlite`, optionally advancing `cursor_seq`.
    pub fn upsert_remote_item(
        &self,
        item: &RemoteDriveItem,
        cursor_seq: Option<i64>,
    ) -> Result<()> {
        let now = now_unix_secs();
        self.with_cache(|conn| {
            let tx = conn.transaction().map_err(map_db_err)?;
            tx.execute(
                "INSERT OR REPLACE INTO remote_items (
                    id, parent_id, name, kind, size_bytes, modified_at, rel_path,
                    mime_type, write_etag, content_sha256,
                    last_modified_device_name, last_modified_source, starred, hidden
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
                params![
                    item.id,
                    item.parent_id,
                    item.name,
                    item.kind,
                    item.size_bytes,
                    item.modified_at,
                    item.path,
                    item.mime_type,
                    item.write_etag,
                    item.content_sha256,
                    item.last_modified_device_name,
                    item.last_modified_source,
                    i64::from(item.starred),
                    i64::from(item.hidden),
                ],
            )
            .map_err(map_db_err)?;
            if let Some(seq) = cursor_seq {
                tx.execute(
                    "UPDATE sync_meta SET cursor_seq = MAX(cursor_seq, ?1), updated_at = ?2 WHERE id = 1",
                    params![seq, now],
                )
                .map_err(map_db_err)?;
            }
            tx.commit().map_err(map_db_err)?;
            Ok(())
        })
    }

    /// Removes one remote Drive item from `cache.sqlite`, optionally advancing `cursor_seq`.
    pub fn delete_remote_item(&self, item_id: &str, cursor_seq: Option<i64>) -> Result<()> {
        let now = now_unix_secs();
        self.with_cache(|conn| {
            let tx = conn.transaction().map_err(map_db_err)?;
            tx.execute("DELETE FROM remote_items WHERE id = ?1", params![item_id])
                .map_err(map_db_err)?;
            if let Some(seq) = cursor_seq {
                tx.execute(
                    "UPDATE sync_meta SET cursor_seq = MAX(cursor_seq, ?1), updated_at = ?2 WHERE id = 1",
                    params![seq, now],
                )
                .map_err(map_db_err)?;
            }
            tx.commit().map_err(map_db_err)?;
            Ok(())
        })
    }

    /// Fetches one remote Drive item by stable ID from `cache.sqlite`.
    pub fn get_remote_item(&self, item_id: &str) -> Result<Option<RemoteDriveItem>> {
        self.with_cache(|conn| {
            conn.query_row(
                "SELECT id, parent_id, name, kind, size_bytes, modified_at, rel_path,
                        mime_type, write_etag, content_sha256,
                        last_modified_device_name, last_modified_source, starred, hidden
                 FROM remote_items WHERE id = ?1",
                params![item_id],
                row_to_remote_item,
            )
            .optional()
            .map_err(map_db_err)
        })
    }

    /// Fetches one remote Drive item by normalized relative path from `cache.sqlite`.
    pub fn get_remote_item_by_path(&self, rel_path: &str) -> Result<Option<RemoteDriveItem>> {
        let normalized = rel_path.trim().trim_matches('/');
        self.with_cache(|conn| {
            conn.query_row(
                "SELECT id, parent_id, name, kind, size_bytes, modified_at, rel_path,
                        mime_type, write_etag, content_sha256,
                        last_modified_device_name, last_modified_source, starred, hidden
                 FROM remote_items WHERE rel_path = ?1",
                params![normalized],
                row_to_remote_item,
            )
            .optional()
            .map_err(map_db_err)
        })
    }

    /// Reads the cached file version metadata for `item_id` from `cache.sqlite`.
    pub fn get_cached_file_version(&self, item_id: &str) -> Result<Option<CachedFileVersion>> {
        self.with_cache(|conn| {
            conn.query_row(
                "SELECT item_id, size_bytes, http_etag, write_etag, content_sha256,
                        modified_at, last_verified_at, complete
                 FROM cached_file_versions WHERE item_id = ?1",
                params![item_id],
                |r| {
                    Ok(CachedFileVersion {
                        item_id: r.get(0)?,
                        size_bytes: r.get::<_, i64>(1)?.max(0) as u64,
                        http_etag: r.get(2)?,
                        write_etag: r.get(3)?,
                        content_sha256: r.get(4)?,
                        modified_at: r.get(5)?,
                        last_verified_at: r.get(6)?,
                        complete: r.get::<_, i64>(7)? != 0,
                    })
                },
            )
            .optional()
            .map_err(map_db_err)
        })
    }

    /// Upserts version metadata for an item with auto-cached blocks in `cache.sqlite`.
    pub fn upsert_cached_file_version(&self, version: &CachedFileVersion) -> Result<()> {
        let size_i64 = i64::try_from(version.size_bytes).unwrap_or(i64::MAX);
        self.with_cache(|conn| {
            conn.execute(
                "INSERT OR REPLACE INTO cached_file_versions (
                    item_id, size_bytes, http_etag, write_etag, content_sha256,
                    modified_at, last_verified_at, complete
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    version.item_id,
                    size_i64,
                    version.http_etag,
                    version.write_etag,
                    version.content_sha256,
                    version.modified_at,
                    version.last_verified_at,
                    i64::from(version.complete),
                ],
            )
            .map_err(map_db_err)?;
            Ok(())
        })
    }

    /// Updates `complete` flag on `cached_file_versions` for `item_id`.
    pub fn set_cached_file_complete(&self, item_id: &str, complete: bool) -> Result<()> {
        self.with_cache(|conn| {
            conn.execute(
                "UPDATE cached_file_versions SET complete = ?2 WHERE item_id = ?1",
                params![item_id, i64::from(complete)],
            )
            .map_err(map_db_err)?;
            Ok(())
        })
    }

    /// Records or updates a cached 256 KiB block in `cache.sqlite` with a monotonically
    /// increasing `access_seq` for deterministic LRU eviction.
    pub fn upsert_cached_block(
        &self,
        item_id: &str,
        block_index: u64,
        size_bytes: u64,
        accessed_at: i64,
    ) -> Result<()> {
        let idx_i64 = i64::try_from(block_index).map_err(|_| {
            DriveError::InvalidConfig(format!("block_index out of range: {block_index}"))
        })?;
        let size_i64 = i64::try_from(size_bytes).unwrap_or(i64::MAX);
        self.with_cache(|conn| {
            let tx = conn.transaction().map_err(map_db_err)?;
            let seq = next_cache_access_seq(&tx)?;
            tx.execute(
                "INSERT OR REPLACE INTO cached_blocks (
                    item_id, block_index, size_bytes, last_accessed_at, access_seq
                 ) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![item_id, idx_i64, size_i64, accessed_at, seq],
            )
            .map_err(map_db_err)?;
            tx.commit().map_err(map_db_err)?;
            Ok(())
        })
    }

    /// Refreshes LRU recency (`last_accessed_at`, `access_seq`) for an existing cached block.
    /// Returns `true` if the block row existed.
    pub fn touch_cached_block(
        &self,
        item_id: &str,
        block_index: u64,
        accessed_at: i64,
    ) -> Result<bool> {
        let idx_i64 = i64::try_from(block_index).map_err(|_| {
            DriveError::InvalidConfig(format!("block_index out of range: {block_index}"))
        })?;
        self.with_cache(|conn| {
            let tx = conn.transaction().map_err(map_db_err)?;
            let seq = next_cache_access_seq(&tx)?;
            let changed = tx
                .execute(
                    "UPDATE cached_blocks SET last_accessed_at = ?3, access_seq = ?4
                     WHERE item_id = ?1 AND block_index = ?2",
                    params![item_id, idx_i64, accessed_at, seq],
                )
                .map_err(map_db_err)?;
            tx.commit().map_err(map_db_err)?;
            Ok(changed > 0)
        })
    }

    /// Lists all cached block indices for `item_id` in ascending order.
    pub fn list_cached_block_indices(&self, item_id: &str) -> Result<Vec<u64>> {
        self.with_cache(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT block_index FROM cached_blocks
                     WHERE item_id = ?1 ORDER BY block_index ASC",
                )
                .map_err(map_db_err)?;
            let rows = stmt
                .query_map(params![item_id], |r| Ok(r.get::<_, i64>(0)?.max(0) as u64))
                .map_err(map_db_err)?
                .collect::<std::result::Result<Vec<_>, _>>()
                .map_err(map_db_err)?;
            Ok(rows)
        })
    }

    /// Returns the total byte count currently stored in auto-cache blocks ONLY
    /// (never counting `Available Offline` files or staged `Pending Changes`).
    pub fn total_cached_block_bytes(&self) -> Result<u64> {
        self.with_cache(|conn| {
            let total: i64 = conn
                .query_row(
                    "SELECT COALESCE(SUM(size_bytes), 0) FROM cached_blocks",
                    [],
                    |r| r.get(0),
                )
                .map_err(map_db_err)?;
            Ok(total.max(0) as u64)
        })
    }

    /// Lists cached blocks ordered strictly least-recently-used first by monotonic
    /// `access_seq ASC` (immune to backward wall-clock/NTP jumps).
    pub fn list_lru_cached_blocks(&self, limit: usize) -> Result<Vec<CachedBlockRecord>> {
        let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
        self.with_cache(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT item_id, block_index, size_bytes, last_accessed_at, access_seq
                     FROM cached_blocks
                     ORDER BY access_seq ASC
                     LIMIT ?1",
                )
                .map_err(map_db_err)?;
            let rows = stmt
                .query_map(params![limit_i64], |r| {
                    Ok(CachedBlockRecord {
                        item_id: r.get(0)?,
                        block_index: r.get::<_, i64>(1)?.max(0) as u64,
                        size_bytes: r.get::<_, i64>(2)?.max(0) as u64,
                        last_accessed_at: r.get(3)?,
                        access_seq: r.get(4)?,
                    })
                })
                .map_err(map_db_err)?
                .collect::<std::result::Result<Vec<_>, _>>()
                .map_err(map_db_err)?;
            Ok(rows)
        })
    }

    /// Deletes a single cached block row from `cache.sqlite` and returns its recorded byte size.
    /// Also clears `cached_file_versions.complete` (and drops the version row when no blocks
    /// remain for a non-zero-byte file).
    pub fn delete_cached_block(&self, item_id: &str, block_index: u64) -> Result<Option<u64>> {
        let idx_i64 = i64::try_from(block_index).map_err(|_| {
            DriveError::InvalidConfig(format!("block_index out of range: {block_index}"))
        })?;
        self.with_cache(|conn| {
            let tx = conn.transaction().map_err(map_db_err)?;
            let size: Option<i64> = tx
                .query_row(
                    "SELECT size_bytes FROM cached_blocks WHERE item_id = ?1 AND block_index = ?2",
                    params![item_id, idx_i64],
                    |r| r.get(0),
                )
                .optional()
                .map_err(map_db_err)?;
            if size.is_some() {
                tx.execute(
                    "DELETE FROM cached_blocks WHERE item_id = ?1 AND block_index = ?2",
                    params![item_id, idx_i64],
                )
                .map_err(map_db_err)?;
                let remaining: i64 = tx
                    .query_row(
                        "SELECT COUNT(*) FROM cached_blocks WHERE item_id = ?1",
                        params![item_id],
                        |r| r.get(0),
                    )
                    .map_err(map_db_err)?;
                if remaining == 0 {
                    tx.execute(
                        "DELETE FROM cached_file_versions WHERE item_id = ?1 AND size_bytes > 0",
                        params![item_id],
                    )
                    .map_err(map_db_err)?;
                } else {
                    tx.execute(
                        "UPDATE cached_file_versions SET complete = 0 WHERE item_id = ?1",
                        params![item_id],
                    )
                    .map_err(map_db_err)?;
                }
            }
            tx.commit().map_err(map_db_err)?;
            Ok(size.map(|s| s.max(0) as u64))
        })
    }

    /// Deletes all cached block metadata and `cached_file_versions` for `item_id`,
    /// returning `(removed_block_indices, total_bytes_removed)`.
    pub fn delete_cached_file_and_blocks(&self, item_id: &str) -> Result<(Vec<u64>, u64)> {
        self.with_cache(|conn| {
            let tx = conn.transaction().map_err(map_db_err)?;
            let mut indices = Vec::new();
            let mut total_bytes = 0u64;
            {
                let mut stmt = tx
                    .prepare(
                        "SELECT block_index, size_bytes FROM cached_blocks
                         WHERE item_id = ?1 ORDER BY block_index ASC",
                    )
                    .map_err(map_db_err)?;
                let rows = stmt
                    .query_map(params![item_id], |r| {
                        Ok((
                            r.get::<_, i64>(0)?.max(0) as u64,
                            r.get::<_, i64>(1)?.max(0) as u64,
                        ))
                    })
                    .map_err(map_db_err)?;
                for row in rows {
                    let (idx, sz) = row.map_err(map_db_err)?;
                    indices.push(idx);
                    total_bytes = total_bytes.saturating_add(sz);
                }
            }
            tx.execute(
                "DELETE FROM cached_blocks WHERE item_id = ?1",
                params![item_id],
            )
            .map_err(map_db_err)?;
            tx.execute(
                "DELETE FROM cached_file_versions WHERE item_id = ?1",
                params![item_id],
            )
            .map_err(map_db_err)?;
            tx.commit().map_err(map_db_err)?;
            Ok((indices, total_bytes))
        })
    }

    /// Clears all auto-cache block and version rows from `cache.sqlite` (leaving `remote_items`
    /// and `sync_meta` intact), returning the total auto-cache bytes cleared.
    pub fn clear_all_cached_blocks(&self) -> Result<u64> {
        self.with_cache(|conn| {
            let tx = conn.transaction().map_err(map_db_err)?;
            let total: i64 = tx
                .query_row(
                    "SELECT COALESCE(SUM(size_bytes), 0) FROM cached_blocks",
                    [],
                    |r| r.get(0),
                )
                .map_err(map_db_err)?;
            tx.execute("DELETE FROM cached_blocks", [])
                .map_err(map_db_err)?;
            tx.execute("DELETE FROM cached_file_versions", [])
                .map_err(map_db_err)?;
            tx.commit().map_err(map_db_err)?;
            Ok(total.max(0) as u64)
        })
    }

    /// Lists all remote Drive items ordered by `id`.
    pub fn list_remote_items(&self) -> Result<Vec<RemoteDriveItem>> {
        self.with_cache(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT id, parent_id, name, kind, size_bytes, modified_at, rel_path,
                            mime_type, write_etag, content_sha256,
                            last_modified_device_name, last_modified_source, starred, hidden
                     FROM remote_items ORDER BY id ASC",
                )
                .map_err(map_db_err)?;
            let rows = stmt
                .query_map([], row_to_remote_item)
                .map_err(map_db_err)?
                .collect::<std::result::Result<Vec<_>, _>>()
                .map_err(map_db_err)?;
            Ok(rows)
        })
    }

    /// Lists direct children of `parent_id` (empty string for Workspace root).
    pub fn list_remote_children(&self, parent_id: &str) -> Result<Vec<RemoteDriveItem>> {
        self.with_cache(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT id, parent_id, name, kind, size_bytes, modified_at, rel_path,
                            mime_type, write_etag, content_sha256,
                            last_modified_device_name, last_modified_source, starred, hidden
                     FROM remote_items WHERE parent_id = ?1 ORDER BY name ASC, id ASC",
                )
                .map_err(map_db_err)?;
            let rows = stmt
                .query_map(params![parent_id], row_to_remote_item)
                .map_err(map_db_err)?
                .collect::<std::result::Result<Vec<_>, _>>()
                .map_err(map_db_err)?;
            Ok(rows)
        })
    }

    /// Wipes and recreates ONLY the disposable cache tier (`cache.sqlite`, `blocks/`,
    /// `CACHEDIR.TAG`). Never touches the durable tier (`durable.sqlite`, `offline/`,
    /// `staged/`, `conflicts/`).
    pub fn reset_disposable_cache(&self) -> Result<()> {
        let mut guard = lock_mutex(&self.cache_conn, "cache_conn")?;
        *guard = None;
        remove_dir_if_exists(&self.paths.cache_dir)?;
        ensure_cache_dirs_and_tags(&self.paths)?;
        let fresh = open_or_rebuild_cache_db(&self.paths)?;
        *guard = Some(fresh);
        Ok(())
    }

    /// Closes `cache.sqlite` and completely removes this account's disposable cache
    /// directory. Used during `lock` and `wipe` revocation teardown.
    pub fn delete_cache_tier(&self) -> Result<()> {
        let mut guard = lock_mutex(&self.cache_conn, "cache_conn")?;
        *guard = None;
        remove_dir_if_exists(&self.paths.cache_dir)
    }

    /// Closes `durable.sqlite` and completely removes this account's durable directory
    /// (`durable.sqlite`, `offline/`, `staged/`, `conflicts/`). Used ONLY on terminal
    /// `wipe` revocation or explicit sign-out discard.
    pub fn delete_durable_tier(&self) -> Result<()> {
        let mut guard = lock_mutex(&self.durable_conn, "durable_conn")?;
        *guard = None;
        remove_dir_if_exists(&self.paths.data_dir)
    }

    /// Returns the current forward-only schema version of `durable.sqlite`.
    pub fn durable_schema_version(&self) -> Result<u32> {
        self.with_durable(|conn| {
            conn.query_row("PRAGMA user_version", [], |r| r.get::<_, u32>(0))
                .map_err(map_db_err)
        })
    }

    /// Persists an `Available Offline` mark in `durable.sqlite`.
    pub fn set_available_offline_mark(&self, mark: &AvailableOfflineMark) -> Result<()> {
        self.with_durable(|conn| {
            conn.execute(
                "INSERT OR REPLACE INTO available_offline_marks (
                    item_id, marked_at, recursive, synced_write_etag, synced_content_sha256
                 ) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    mark.item_id,
                    mark.marked_at,
                    i64::from(mark.recursive),
                    mark.synced_write_etag,
                    mark.synced_content_sha256,
                ],
            )
            .map_err(map_db_err)?;
            Ok(())
        })
    }

    /// Removes an `Available Offline` mark from `durable.sqlite`.
    pub fn remove_available_offline_mark(&self, item_id: &str) -> Result<()> {
        self.with_durable(|conn| {
            conn.execute(
                "DELETE FROM available_offline_marks WHERE item_id = ?1",
                params![item_id],
            )
            .map_err(map_db_err)?;
            Ok(())
        })
    }

    /// Lists all durable `Available Offline` marks.
    pub fn list_available_offline_marks(&self) -> Result<Vec<AvailableOfflineMark>> {
        self.with_durable(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT item_id, marked_at, recursive, synced_write_etag, synced_content_sha256
                     FROM available_offline_marks ORDER BY marked_at ASC, item_id ASC",
                )
                .map_err(map_db_err)?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(AvailableOfflineMark {
                        item_id: r.get(0)?,
                        marked_at: r.get(1)?,
                        recursive: r.get::<_, i64>(2)? != 0,
                        synced_write_etag: r.get(3)?,
                        synced_content_sha256: r.get(4)?,
                    })
                })
                .map_err(map_db_err)?
                .collect::<std::result::Result<Vec<_>, _>>()
                .map_err(map_db_err)?;
            Ok(rows)
        })
    }

    /// Updates the synced version columns on a direct `Available Offline` mark if present.
    pub fn update_available_offline_mark_synced(
        &self,
        item_id: &str,
        synced_write_etag: Option<&str>,
        synced_content_sha256: Option<&str>,
    ) -> Result<()> {
        self.with_durable(|conn| {
            conn.execute(
                "UPDATE available_offline_marks
                 SET synced_write_etag = ?2, synced_content_sha256 = ?3
                 WHERE item_id = ?1",
                params![item_id, synced_write_etag, synced_content_sha256],
            )
            .map_err(map_db_err)?;
            Ok(())
        })
    }

    /// Persists durable metadata for a materialized `Available Offline` file in `durable.sqlite`.
    pub fn upsert_offline_file(&self, record: &OfflineFileRecord) -> Result<()> {
        let size_i64 = i64::try_from(record.size_bytes).unwrap_or(i64::MAX);
        self.with_durable(|conn| {
            conn.execute(
                "INSERT OR REPLACE INTO offline_files (
                    item_id, size_bytes, write_etag, content_sha256, modified_at, synced_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    record.item_id,
                    size_i64,
                    record.write_etag,
                    record.content_sha256,
                    record.modified_at,
                    record.synced_at,
                ],
            )
            .map_err(map_db_err)?;
            Ok(())
        })
    }

    /// Reads durable metadata for a materialized `Available Offline` file.
    pub fn get_offline_file(&self, item_id: &str) -> Result<Option<OfflineFileRecord>> {
        self.with_durable(|conn| {
            conn.query_row(
                "SELECT item_id, size_bytes, write_etag, content_sha256, modified_at, synced_at
                 FROM offline_files WHERE item_id = ?1",
                params![item_id],
                |r| {
                    Ok(OfflineFileRecord {
                        item_id: r.get(0)?,
                        size_bytes: r.get::<_, i64>(1)?.max(0) as u64,
                        write_etag: r.get(2)?,
                        content_sha256: r.get(3)?,
                        modified_at: r.get(4)?,
                        synced_at: r.get(5)?,
                    })
                },
            )
            .optional()
            .map_err(map_db_err)
        })
    }

    /// Lists all durable `offline_files` records.
    pub fn list_offline_files(&self) -> Result<Vec<OfflineFileRecord>> {
        self.with_durable(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT item_id, size_bytes, write_etag, content_sha256, modified_at, synced_at
                     FROM offline_files ORDER BY item_id ASC",
                )
                .map_err(map_db_err)?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(OfflineFileRecord {
                        item_id: r.get(0)?,
                        size_bytes: r.get::<_, i64>(1)?.max(0) as u64,
                        write_etag: r.get(2)?,
                        content_sha256: r.get(3)?,
                        modified_at: r.get(4)?,
                        synced_at: r.get(5)?,
                    })
                })
                .map_err(map_db_err)?
                .collect::<std::result::Result<Vec<_>, _>>()
                .map_err(map_db_err)?;
            Ok(rows)
        })
    }

    /// Removes one `offline_files` record from `durable.sqlite`.
    pub fn remove_offline_file(&self, item_id: &str) -> Result<()> {
        self.with_durable(|conn| {
            conn.execute(
                "DELETE FROM offline_files WHERE item_id = ?1",
                params![item_id],
            )
            .map_err(map_db_err)?;
            Ok(())
        })
    }

    /// Clears all `offline_files` records (used during `lock` revocation while preserving
    /// `available_offline_marks` so items re-sync after re-authentication).
    pub fn clear_offline_files(&self) -> Result<()> {
        self.with_durable(|conn| {
            conn.execute("DELETE FROM offline_files", [])
                .map_err(map_db_err)?;
            Ok(())
        })
    }

    /// Records a per-item exclusion overriding an ancestor folder's recursive
    /// `Available Offline` mark (set when the user runs `Free Up Space` on a child
    /// inside an `Available Offline` folder).
    pub fn add_available_offline_exclusion(&self, item_id: &str, excluded_at: i64) -> Result<()> {
        self.with_durable(|conn| {
            conn.execute(
                "INSERT OR REPLACE INTO available_offline_exclusions (item_id, excluded_at)
                 VALUES (?1, ?2)",
                params![item_id, excluded_at],
            )
            .map_err(map_db_err)?;
            Ok(())
        })
    }

    /// Removes a per-item `Available Offline` exclusion.
    pub fn remove_available_offline_exclusion(&self, item_id: &str) -> Result<()> {
        self.with_durable(|conn| {
            conn.execute(
                "DELETE FROM available_offline_exclusions WHERE item_id = ?1",
                params![item_id],
            )
            .map_err(map_db_err)?;
            Ok(())
        })
    }

    /// Lists all excluded item IDs.
    pub fn list_available_offline_exclusions(&self) -> Result<Vec<String>> {
        self.with_durable(|conn| {
            let mut stmt = conn
                .prepare("SELECT item_id FROM available_offline_exclusions ORDER BY item_id ASC")
                .map_err(map_db_err)?;
            let rows = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(map_db_err)?
                .collect::<std::result::Result<Vec<_>, _>>()
                .map_err(map_db_err)?;
            Ok(rows)
        })
    }

    /// Atomically removes `available_offline_marks`, `available_offline_exclusions`, and
    /// `offline_files` entries for all `item_ids`, returning how many marks were removed.
    pub fn remove_available_offline_subtree_records(&self, item_ids: &[String]) -> Result<usize> {
        if item_ids.is_empty() {
            return Ok(0);
        }
        self.with_durable(|conn| {
            let tx = conn.transaction().map_err(map_db_err)?;
            let mut removed_marks = 0usize;
            {
                let mut del_mark = tx
                    .prepare("DELETE FROM available_offline_marks WHERE item_id = ?1")
                    .map_err(map_db_err)?;
                let mut del_excl = tx
                    .prepare("DELETE FROM available_offline_exclusions WHERE item_id = ?1")
                    .map_err(map_db_err)?;
                let mut del_file = tx
                    .prepare("DELETE FROM offline_files WHERE item_id = ?1")
                    .map_err(map_db_err)?;
                for id in item_ids {
                    removed_marks += del_mark.execute(params![id]).map_err(map_db_err)?;
                    del_excl.execute(params![id]).map_err(map_db_err)?;
                    del_file.execute(params![id]).map_err(map_db_err)?;
                }
            }
            tx.commit().map_err(map_db_err)?;
            Ok(removed_marks)
        })
    }

    /// Atomically verifies no unsent `Pending Changes` or unresolved `conflicts` touch
    /// `subtree_ids` / `target_path`, removes `available_offline_marks`,
    /// `available_offline_exclusions`, and `offline_files` for `subtree_ids`, and optionally
    /// records an ancestor exclusion on `exclude_target_id` — all inside one `durable.sqlite`
    /// transaction so concurrent Pending Changes or crashes can never leave partial state.
    pub fn atomic_free_up_space_durable(
        &self,
        target_id: &str,
        target_path: &str,
        target_is_folder: bool,
        subtree_ids: &[String],
        exclude_target_if_marked_ancestor: Option<i64>,
    ) -> Result<usize> {
        let subtree_set: std::collections::BTreeSet<&str> =
            subtree_ids.iter().map(String::as_str).collect();
        let target_prefix = format!("{target_path}/");

        self.with_durable(|conn| {
            let tx = conn.transaction().map_err(map_db_err)?;

            let mut pending_count = 0usize;
            {
                let mut stmt = tx
                    .prepare("SELECT item_id, parent_id FROM pending_changes")
                    .map_err(map_db_err)?;
                let rows = stmt
                    .query_map([], |r| {
                        Ok((
                            r.get::<_, Option<String>>(0)?,
                            r.get::<_, Option<String>>(1)?,
                        ))
                    })
                    .map_err(map_db_err)?;
                for row in rows {
                    let (item_id, parent_id) = row.map_err(map_db_err)?;
                    if item_id
                        .as_deref()
                        .is_some_and(|id| subtree_set.contains(id))
                        || parent_id
                            .as_deref()
                            .is_some_and(|pid| subtree_set.contains(pid))
                    {
                        pending_count += 1;
                    }
                }
            }

            let mut conflicts_count = 0usize;
            {
                let mut stmt = tx
                    .prepare("SELECT item_id, local_path FROM conflicts")
                    .map_err(map_db_err)?;
                let rows = stmt
                    .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                    .map_err(map_db_err)?;
                for row in rows {
                    let (item_id, local_path) = row.map_err(map_db_err)?;
                    let cp = local_path.trim().trim_matches('/');
                    if subtree_set.contains(item_id.as_str())
                        || cp == target_path
                        || (target_is_folder && cp.starts_with(&target_prefix))
                    {
                        conflicts_count += 1;
                    }
                }
            }

            if pending_count > 0 || conflicts_count > 0 {
                return Err(DriveError::FreeUpSpaceBlocked {
                    item_id: target_id.to_string(),
                    pending_changes: pending_count,
                    conflicts: conflicts_count,
                });
            }

            let mut removed_marks = 0usize;
            {
                let mut del_mark = tx
                    .prepare("DELETE FROM available_offline_marks WHERE item_id = ?1")
                    .map_err(map_db_err)?;
                let mut del_excl = tx
                    .prepare("DELETE FROM available_offline_exclusions WHERE item_id = ?1")
                    .map_err(map_db_err)?;
                let mut del_file = tx
                    .prepare("DELETE FROM offline_files WHERE item_id = ?1")
                    .map_err(map_db_err)?;
                for id in subtree_ids {
                    removed_marks += del_mark.execute(params![id]).map_err(map_db_err)?;
                    del_excl.execute(params![id]).map_err(map_db_err)?;
                    del_file.execute(params![id]).map_err(map_db_err)?;
                }
            }

            if let Some(excluded_at) = exclude_target_if_marked_ancestor {
                tx.execute(
                    "INSERT OR REPLACE INTO available_offline_exclusions (item_id, excluded_at)
                     VALUES (?1, ?2)",
                    params![target_id, excluded_at],
                )
                .map_err(map_db_err)?;
            }

            tx.commit().map_err(map_db_err)?;
            Ok(removed_marks)
        })
    }

    /// Returns `true` if any `pending_changes` row references `item_id` (as `item_id` or `parent_id`).
    pub fn is_item_referenced_by_pending_change(&self, item_id: &str) -> Result<bool> {
        self.with_durable(|conn| {
            let count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM pending_changes WHERE item_id = ?1 OR parent_id = ?1",
                    params![item_id],
                    |r| r.get(0),
                )
                .map_err(map_db_err)?;
            Ok(count > 0)
        })
    }

    /// Allocates the next strictly monotonic sequence number for a new `Pending Changes`
    /// record inside `durable.sqlite`.
    pub fn next_pending_change_seq(&self) -> Result<i64> {
        self.with_durable(|conn| {
            let tx = conn.transaction().map_err(map_db_err)?;
            let next = alloc_pending_change_seq_tx(&tx)?;
            tx.commit().map_err(map_db_err)?;
            Ok(next)
        })
    }

    /// Persists a durable `Pending Changes` record in `durable.sqlite`.
    /// When `record.seq == 0`, allocates the next monotonic sequence number atomically.
    pub fn upsert_pending_change(&self, record: &PendingChangeRecord) -> Result<()> {
        let depends_json = if record.depends_on.is_empty() {
            None
        } else {
            Some(
                serde_json::to_string(&record.depends_on)
                    .map_err(|e| DriveError::StorageDb(format!("encode depends_on: {e}")))?,
            )
        };
        let size_i64 = record
            .local_size_bytes
            .map(|s| i64::try_from(s).unwrap_or(i64::MAX));
        let tus_offset_i64 = i64::try_from(record.tus_offset).unwrap_or(i64::MAX);

        self.with_durable(|conn| {
            let tx = conn.transaction().map_err(map_db_err)?;
            let seq = if record.seq > 0 {
                let existing_counter = get_account_state(&tx, ACCOUNT_STATE_PENDING_CHANGE_SEQ)?
                    .and_then(|v| v.parse::<i64>().ok())
                    .unwrap_or(0);
                if record.seq > existing_counter {
                    set_account_state(
                        &tx,
                        ACCOUNT_STATE_PENDING_CHANGE_SEQ,
                        &record.seq.to_string(),
                    )?;
                }
                record.seq
            } else {
                alloc_pending_change_seq_tx(&tx)?
            };
            tx.execute(
                "INSERT OR REPLACE INTO pending_changes (
                    id, item_id, parent_id, op, payload_path,
                    expected_write_etag, idempotency_key, created_at, state, last_error,
                    seq, name, destination_parent_id, local_path, local_sha256,
                    local_size_bytes, depends_on, tus_upload_id, tus_offset,
                    active_job_id, trash_impact_confirmed, conflict_id
                ) VALUES (
                    ?1, ?2, ?3, ?4, ?5,
                    ?6, ?7, ?8, ?9, ?10,
                    ?11, ?12, ?13, ?14, ?15,
                    ?16, ?17, ?18, ?19,
                    ?20, ?21, ?22
                )",
                params![
                    record.id,
                    record.item_id,
                    record.parent_id,
                    record.op,
                    record.payload_path,
                    record.expected_write_etag,
                    record.idempotency_key,
                    record.created_at,
                    record.state,
                    record.last_error,
                    seq,
                    record.name,
                    record.destination_parent_id,
                    record.local_path,
                    record.local_sha256,
                    size_i64,
                    depends_json,
                    record.tus_upload_id,
                    tus_offset_i64,
                    record.active_job_id,
                    i64::from(record.trash_impact_confirmed),
                    record.conflict_id,
                ],
            )
            .map_err(map_db_err)?;
            tx.commit().map_err(map_db_err)?;
            Ok(())
        })
    }

    /// Reads one durable `Pending Changes` record by ID.
    pub fn get_pending_change(&self, id: &str) -> Result<Option<PendingChangeRecord>> {
        self.with_durable(|conn| {
            conn.query_row(
                "SELECT id, item_id, parent_id, op, payload_path,
                        expected_write_etag, idempotency_key, created_at, state, last_error,
                        seq, name, destination_parent_id, local_path, local_sha256,
                        local_size_bytes, depends_on, tus_upload_id, tus_offset,
                        active_job_id, trash_impact_confirmed, conflict_id
                 FROM pending_changes WHERE id = ?1",
                params![id],
                row_to_pending_change,
            )
            .optional()
            .map_err(map_db_err)
        })
    }

    /// Atomically updates an existing `pending_changes` row ONLY if its current `state`
    /// is still `expected_state` (compare-and-set). Returns `Ok(true)` if updated, or
    /// `Ok(false)` if another worker transitioned the row out of `expected_state` (e.g.
    /// from `queued` to `in_progress`).
    pub fn update_pending_change_if_state(
        &self,
        record: &PendingChangeRecord,
        expected_state: &str,
    ) -> Result<bool> {
        let depends_json = if record.depends_on.is_empty() {
            None
        } else {
            Some(
                serde_json::to_string(&record.depends_on)
                    .map_err(|e| DriveError::StorageDb(format!("encode depends_on: {e}")))?,
            )
        };
        let size_i64 = record
            .local_size_bytes
            .map(|s| i64::try_from(s).unwrap_or(i64::MAX));
        let tus_offset_i64 = i64::try_from(record.tus_offset).unwrap_or(i64::MAX);

        self.with_durable(|conn| {
            let changed = conn
                .execute(
                    "UPDATE pending_changes SET
                        item_id = ?2,
                        parent_id = ?3,
                        op = ?4,
                        payload_path = ?5,
                        expected_write_etag = ?6,
                        idempotency_key = ?7,
                        created_at = ?8,
                        state = ?9,
                        last_error = ?10,
                        name = ?11,
                        destination_parent_id = ?12,
                        local_path = ?13,
                        local_sha256 = ?14,
                        local_size_bytes = ?15,
                        depends_on = ?16,
                        tus_upload_id = ?17,
                        tus_offset = ?18,
                        active_job_id = ?19,
                        trash_impact_confirmed = ?20,
                        conflict_id = ?21
                     WHERE id = ?1 AND state = ?22",
                    params![
                        record.id,
                        record.item_id,
                        record.parent_id,
                        record.op,
                        record.payload_path,
                        record.expected_write_etag,
                        record.idempotency_key,
                        record.created_at,
                        record.state,
                        record.last_error,
                        record.name,
                        record.destination_parent_id,
                        record.local_path,
                        record.local_sha256,
                        size_i64,
                        depends_json,
                        record.tus_upload_id,
                        tus_offset_i64,
                        record.active_job_id,
                        i64::from(record.trash_impact_confirmed),
                        record.conflict_id,
                        expected_state,
                    ],
                )
                .map_err(map_db_err)?;
            Ok(changed > 0)
        })
    }

    /// Atomically inserts or updates `edit_record` AND deletes `temp_op_id` inside one
    /// `durable.sqlite` transaction (only when `temp_op_id` is still in `state = 'queued'`).
    /// Returns `Ok(true)` if the temp op was deleted atomically, or `Ok(false)` if the
    /// temp op had already left `queued` (e.g. started uploading).
    pub fn atomic_commit_edit_and_drop_queued_temp(
        &self,
        edit_record: &PendingChangeRecord,
        coalesce_existing_queued: bool,
        temp_op_id: Option<&str>,
    ) -> Result<(PendingChangeRecord, bool)> {
        let depends_json = if edit_record.depends_on.is_empty() {
            None
        } else {
            Some(
                serde_json::to_string(&edit_record.depends_on)
                    .map_err(|e| DriveError::StorageDb(format!("encode depends_on: {e}")))?,
            )
        };
        let size_i64 = edit_record
            .local_size_bytes
            .map(|s| i64::try_from(s).unwrap_or(i64::MAX));
        let tus_offset_i64 = i64::try_from(edit_record.tus_offset).unwrap_or(i64::MAX);

        self.with_durable(|conn| {
            let tx = conn.transaction().map_err(map_db_err)?;

            let mut dropped_temp = false;
            if let Some(tid) = temp_op_id {
                let removed = tx
                    .execute(
                        "DELETE FROM pending_changes WHERE id = ?1 AND state = 'queued'",
                        params![tid],
                    )
                    .map_err(map_db_err)?;
                dropped_temp = removed > 0;
            }

            let mut final_rec = edit_record.clone();
            if coalesce_existing_queued {
                let updated = tx
                    .execute(
                        "UPDATE pending_changes SET
                            payload_path = ?2,
                            local_sha256 = ?3,
                            local_size_bytes = ?4,
                            idempotency_key = ?5,
                            state = 'queued',
                            tus_upload_id = NULL,
                            tus_offset = 0,
                            active_job_id = NULL,
                            last_error = NULL
                         WHERE id = ?1 AND state IN ('queued', 'failed')",
                        params![
                            final_rec.id,
                            final_rec.payload_path,
                            final_rec.local_sha256,
                            size_i64,
                            final_rec.idempotency_key,
                        ],
                    )
                    .map_err(map_db_err)?;
                if updated == 0 {
                    // Existing op started uploading concurrently -> insert as a fresh queued edit.
                    final_rec.id = format!("pch_{}", uuid::Uuid::new_v4().simple());
                    final_rec.op = "edit".to_string();
                    let seq = alloc_pending_change_seq_tx(&tx)?;
                    final_rec.seq = seq;
                    tx.execute(
                        "INSERT INTO pending_changes (
                            id, item_id, parent_id, op, payload_path,
                            expected_write_etag, idempotency_key, created_at, state, last_error,
                            seq, name, destination_parent_id, local_path, local_sha256,
                            local_size_bytes, depends_on, tus_upload_id, tus_offset,
                            active_job_id, trash_impact_confirmed, conflict_id
                        ) VALUES (
                            ?1, ?2, ?3, ?4, ?5,
                            ?6, ?7, ?8, ?9, ?10,
                            ?11, ?12, ?13, ?14, ?15,
                            ?16, ?17, ?18, ?19,
                            ?20, ?21, ?22
                        )",
                        params![
                            final_rec.id,
                            final_rec.item_id,
                            final_rec.parent_id,
                            final_rec.op,
                            final_rec.payload_path,
                            final_rec.expected_write_etag,
                            final_rec.idempotency_key,
                            final_rec.created_at,
                            final_rec.state,
                            final_rec.last_error,
                            final_rec.seq,
                            final_rec.name,
                            final_rec.destination_parent_id,
                            final_rec.local_path,
                            final_rec.local_sha256,
                            size_i64,
                            depends_json,
                            final_rec.tus_upload_id,
                            tus_offset_i64,
                            final_rec.active_job_id,
                            i64::from(final_rec.trash_impact_confirmed),
                            final_rec.conflict_id,
                        ],
                    )
                    .map_err(map_db_err)?;
                }
            } else {
                let seq = if final_rec.seq > 0 {
                    final_rec.seq
                } else {
                    alloc_pending_change_seq_tx(&tx)?
                };
                final_rec.seq = seq;
                tx.execute(
                    "INSERT OR REPLACE INTO pending_changes (
                        id, item_id, parent_id, op, payload_path,
                        expected_write_etag, idempotency_key, created_at, state, last_error,
                        seq, name, destination_parent_id, local_path, local_sha256,
                        local_size_bytes, depends_on, tus_upload_id, tus_offset,
                        active_job_id, trash_impact_confirmed, conflict_id
                    ) VALUES (
                        ?1, ?2, ?3, ?4, ?5,
                        ?6, ?7, ?8, ?9, ?10,
                        ?11, ?12, ?13, ?14, ?15,
                        ?16, ?17, ?18, ?19,
                        ?20, ?21, ?22
                    )",
                    params![
                        final_rec.id,
                        final_rec.item_id,
                        final_rec.parent_id,
                        final_rec.op,
                        final_rec.payload_path,
                        final_rec.expected_write_etag,
                        final_rec.idempotency_key,
                        final_rec.created_at,
                        final_rec.state,
                        final_rec.last_error,
                        final_rec.seq,
                        final_rec.name,
                        final_rec.destination_parent_id,
                        final_rec.local_path,
                        final_rec.local_sha256,
                        size_i64,
                        depends_json,
                        final_rec.tus_upload_id,
                        tus_offset_i64,
                        final_rec.active_job_id,
                        i64::from(final_rec.trash_impact_confirmed),
                        final_rec.conflict_id,
                    ],
                )
                .map_err(map_db_err)?;
            }

            let stored = tx
                .query_row(
                    "SELECT id, item_id, parent_id, op, payload_path,
                            expected_write_etag, idempotency_key, created_at, state, last_error,
                            seq, name, destination_parent_id, local_path, local_sha256,
                            local_size_bytes, depends_on, tus_upload_id, tus_offset,
                            active_job_id, trash_impact_confirmed, conflict_id
                     FROM pending_changes WHERE id = ?1",
                    params![final_rec.id],
                    row_to_pending_change,
                )
                .map_err(map_db_err)?;
            tx.commit().map_err(map_db_err)?;
            Ok((stored, dropped_temp))
        })
    }

    /// Deletes one durable `Pending Changes` record by ID, returning `true` if a row was removed.
    pub fn delete_pending_change(&self, id: &str) -> Result<bool> {
        self.with_durable(|conn| {
            let changed = conn
                .execute("DELETE FROM pending_changes WHERE id = ?1", params![id])
                .map_err(map_db_err)?;
            Ok(changed > 0)
        })
    }

    /// Lists all durable `Pending Changes` in causal sequence order.
    pub fn list_pending_changes(&self) -> Result<Vec<PendingChangeRecord>> {
        self.with_durable(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT id, item_id, parent_id, op, payload_path,
                            expected_write_etag, idempotency_key, created_at, state, last_error,
                            seq, name, destination_parent_id, local_path, local_sha256,
                            local_size_bytes, depends_on, tus_upload_id, tus_offset,
                            active_job_id, trash_impact_confirmed, conflict_id
                     FROM pending_changes ORDER BY seq ASC, created_at ASC, id ASC",
                )
                .map_err(map_db_err)?;
            let rows = stmt
                .query_map([], row_to_pending_change)
                .map_err(map_db_err)?
                .collect::<std::result::Result<Vec<_>, _>>()
                .map_err(map_db_err)?;
            Ok(rows)
        })
    }

    /// Atomically completes `completed_op_id`, removes it from `depends_on` lists of
    /// subsequent ops, optionally substitutes a local temporary ID (`temp_id -> server_id`)
    /// across all durable tables, and chains `new_write_etag` into subsequent queued
    /// operations on `target_item_id`.
    pub fn complete_pending_change_and_chain(
        &self,
        completed_op_id: &str,
        temp_to_server_id: Option<(&str, &str)>,
        target_item_id: Option<&str>,
        old_expected_etag: Option<&str>,
        new_write_etag: Option<&str>,
    ) -> Result<()> {
        self.complete_pending_change_and_chain_with_rebase(
            completed_op_id,
            temp_to_server_id,
            target_item_id,
            old_expected_etag,
            new_write_etag,
            false,
        )
    }

    /// Same as [`Self::complete_pending_change_and_chain`], with `rebase_all_for_item`
    /// updating `expected_write_etag` on ALL non-conflicted remaining ops for `target_item_id`
    /// (used after `KeepMine` resolves a conflict where follow-up edits still carried the
    /// pre-conflict ETag).
    pub fn complete_pending_change_and_chain_with_rebase(
        &self,
        completed_op_id: &str,
        temp_to_server_id: Option<(&str, &str)>,
        target_item_id: Option<&str>,
        old_expected_etag: Option<&str>,
        new_write_etag: Option<&str>,
        rebase_all_for_item: bool,
    ) -> Result<()> {
        let now = now_unix_secs();
        self.with_durable(|conn| {
            let tx = conn.transaction().map_err(map_db_err)?;

            tx.execute(
                "DELETE FROM pending_changes WHERE id = ?1",
                params![completed_op_id],
            )
            .map_err(map_db_err)?;

            // Remove completed_op_id from explicit depends_on JSON arrays of remaining ops.
            let mut dep_updates: Vec<(String, Option<String>)> = Vec::new();
            {
                let mut stmt = tx
                    .prepare(
                        "SELECT id, depends_on FROM pending_changes WHERE depends_on IS NOT NULL",
                    )
                    .map_err(map_db_err)?;
                let rows = stmt
                    .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                    .map_err(map_db_err)?;
                for row in rows {
                    let (op_id, raw) = row.map_err(map_db_err)?;
                    if let Ok(mut deps) = serde_json::from_str::<Vec<String>>(&raw) {
                        let before = deps.len();
                        deps.retain(|d| d != completed_op_id);
                        if deps.len() != before {
                            let encoded = if deps.is_empty() {
                                None
                            } else {
                                serde_json::to_string(&deps).ok()
                            };
                            dep_updates.push((op_id, encoded));
                        }
                    }
                }
            }
            for (op_id, encoded) in dep_updates {
                tx.execute(
                    "UPDATE pending_changes SET depends_on = ?2 WHERE id = ?1",
                    params![op_id, encoded],
                )
                .map_err(map_db_err)?;
            }

            if let Some((temp_id, server_id)) = temp_to_server_id {
                tx.execute(
                    "INSERT OR REPLACE INTO temp_id_mappings (temp_id, server_id, created_at)
                     VALUES (?1, ?2, ?3)",
                    params![temp_id, server_id, now],
                )
                .map_err(map_db_err)?;
                tx.execute(
                    "UPDATE pending_changes SET item_id = ?2 WHERE item_id = ?1",
                    params![temp_id, server_id],
                )
                .map_err(map_db_err)?;
                tx.execute(
                    "UPDATE pending_changes SET parent_id = ?2 WHERE parent_id = ?1",
                    params![temp_id, server_id],
                )
                .map_err(map_db_err)?;
                tx.execute(
                    "UPDATE pending_changes SET destination_parent_id = ?2 WHERE destination_parent_id = ?1",
                    params![temp_id, server_id],
                )
                .map_err(map_db_err)?;
                tx.execute(
                    "UPDATE OR REPLACE available_offline_marks SET item_id = ?2 WHERE item_id = ?1",
                    params![temp_id, server_id],
                )
                .map_err(map_db_err)?;
                tx.execute(
                    "UPDATE OR REPLACE available_offline_exclusions SET item_id = ?2 WHERE item_id = ?1",
                    params![temp_id, server_id],
                )
                .map_err(map_db_err)?;
                tx.execute(
                    "UPDATE OR REPLACE offline_files SET item_id = ?2 WHERE item_id = ?1",
                    params![temp_id, server_id],
                )
                .map_err(map_db_err)?;
                tx.execute(
                    "UPDATE conflicts SET server_parent_id = ?2 WHERE server_parent_id = ?1",
                    params![temp_id, server_id],
                )
                .map_err(map_db_err)?;
            }

            if let (Some(item_id), Some(new_etag)) = (
                target_item_id.filter(|s| !s.is_empty()),
                new_write_etag.filter(|s| !s.is_empty()),
            ) {
                if rebase_all_for_item {
                    tx.execute(
                        "UPDATE pending_changes
                         SET expected_write_etag = ?2
                         WHERE item_id = ?1
                           AND state != 'conflict'",
                        params![item_id, new_etag],
                    )
                    .map_err(map_db_err)?;
                } else {
                    match old_expected_etag.filter(|s| !s.is_empty()) {
                        Some(old_etag) => {
                            tx.execute(
                                "UPDATE pending_changes
                                 SET expected_write_etag = ?2
                                 WHERE item_id = ?1
                                   AND state != 'conflict'
                                   AND (expected_write_etag IS NULL OR expected_write_etag = '' OR expected_write_etag = ?3)",
                                params![item_id, new_etag, old_etag],
                            )
                            .map_err(map_db_err)?;
                        }
                        None => {
                            tx.execute(
                                "UPDATE pending_changes
                                 SET expected_write_etag = ?2
                                 WHERE item_id = ?1
                                   AND state != 'conflict'
                                   AND (expected_write_etag IS NULL OR expected_write_etag = '')",
                                params![item_id, new_etag],
                            )
                            .map_err(map_db_err)?;
                        }
                    }
                }
            }

            tx.commit().map_err(map_db_err)?;
            Ok(())
        })
    }

    /// Resolves a previously mapped local temporary ID to its assigned server Drive item ID.
    pub fn resolve_temp_id(&self, temp_id: &str) -> Result<Option<String>> {
        self.with_durable(|conn| {
            conn.query_row(
                "SELECT server_id FROM temp_id_mappings WHERE temp_id = ?1",
                params![temp_id],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .map_err(map_db_err)
        })
    }

    /// Persists an unresolved conflict record in `durable.sqlite`.
    pub fn upsert_conflict(&self, record: &ConflictRecord) -> Result<()> {
        let active_shares = i64::try_from(record.active_share_count).unwrap_or(i64::MAX);
        let affected_items = i64::try_from(record.affected_item_count).unwrap_or(i64::MAX);
        self.with_durable(|conn| {
            conn.execute(
                "INSERT OR REPLACE INTO conflicts (
                    id, item_id, local_path, server_copy_path,
                    local_modified_at, server_modified_at, server_write_etag,
                    server_content_sha256, server_device_name, server_source,
                    reason, created_at,
                    pending_change_id, local_copy_path, local_sha256,
                    active_share_count, affected_item_count, server_name, server_parent_id,
                    server_item_id
                ) VALUES (
                    ?1, ?2, ?3, ?4,
                    ?5, ?6, ?7,
                    ?8, ?9, ?10,
                    ?11, ?12,
                    ?13, ?14, ?15,
                    ?16, ?17, ?18, ?19,
                    ?20
                )",
                params![
                    record.id,
                    record.item_id,
                    record.local_path,
                    record.server_copy_path,
                    record.local_modified_at,
                    record.server_modified_at,
                    record.server_write_etag,
                    record.server_content_sha256,
                    record.server_device_name,
                    record.server_source,
                    record.reason,
                    record.created_at,
                    record.pending_change_id,
                    record.local_copy_path,
                    record.local_sha256,
                    active_shares,
                    affected_items,
                    record.server_name,
                    record.server_parent_id,
                    record.server_item_id,
                ],
            )
            .map_err(map_db_err)?;
            Ok(())
        })
    }

    /// Reads one durable conflict record by conflict ID.
    pub fn get_conflict(&self, id: &str) -> Result<Option<ConflictRecord>> {
        self.with_durable(|conn| {
            conn.query_row(
                "SELECT id, item_id, local_path, server_copy_path,
                        local_modified_at, server_modified_at, server_write_etag,
                        server_content_sha256, server_device_name, server_source,
                        reason, created_at,
                        pending_change_id, local_copy_path, local_sha256,
                        active_share_count, affected_item_count, server_name, server_parent_id,
                        server_item_id
                 FROM conflicts WHERE id = ?1",
                params![id],
                row_to_conflict,
            )
            .optional()
            .map_err(map_db_err)
        })
    }

    /// Reads the earliest durable conflict record associated with `item_id`.
    pub fn get_conflict_by_item_id(&self, item_id: &str) -> Result<Option<ConflictRecord>> {
        self.with_durable(|conn| {
            conn.query_row(
                "SELECT id, item_id, local_path, server_copy_path,
                        local_modified_at, server_modified_at, server_write_etag,
                        server_content_sha256, server_device_name, server_source,
                        reason, created_at,
                        pending_change_id, local_copy_path, local_sha256,
                        active_share_count, affected_item_count, server_name, server_parent_id,
                        server_item_id
                 FROM conflicts WHERE item_id = ?1 ORDER BY created_at ASC, id ASC LIMIT 1",
                params![item_id],
                row_to_conflict,
            )
            .optional()
            .map_err(map_db_err)
        })
    }

    /// Lists all durable conflict records referencing `item_id` (or colliding with `item_id`).
    pub fn list_conflicts_by_item_id(&self, item_id: &str) -> Result<Vec<ConflictRecord>> {
        self.with_durable(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT id, item_id, local_path, server_copy_path,
                            local_modified_at, server_modified_at, server_write_etag,
                            server_content_sha256, server_device_name, server_source,
                            reason, created_at,
                            pending_change_id, local_copy_path, local_sha256,
                            active_share_count, affected_item_count, server_name, server_parent_id,
                            server_item_id
                     FROM conflicts WHERE item_id = ?1 OR server_item_id = ?1
                     ORDER BY created_at ASC, id ASC",
                )
                .map_err(map_db_err)?;
            let rows = stmt
                .query_map(params![item_id], row_to_conflict)
                .map_err(map_db_err)?
                .collect::<std::result::Result<Vec<_>, _>>()
                .map_err(map_db_err)?;
            Ok(rows)
        })
    }

    /// Deletes one durable conflict record by conflict ID.
    pub fn delete_conflict(&self, id: &str) -> Result<bool> {
        self.with_durable(|conn| {
            let changed = conn
                .execute("DELETE FROM conflicts WHERE id = ?1", params![id])
                .map_err(map_db_err)?;
            Ok(changed > 0)
        })
    }

    /// Lists all durable unresolved conflicts.
    pub fn list_conflicts(&self) -> Result<Vec<ConflictRecord>> {
        self.with_durable(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT id, item_id, local_path, server_copy_path,
                            local_modified_at, server_modified_at, server_write_etag,
                            server_content_sha256, server_device_name, server_source,
                            reason, created_at,
                            pending_change_id, local_copy_path, local_sha256,
                            active_share_count, affected_item_count, server_name, server_parent_id,
                            server_item_id
                     FROM conflicts ORDER BY created_at ASC, id ASC",
                )
                .map_err(map_db_err)?;
            let rows = stmt
                .query_map([], row_to_conflict)
                .map_err(map_db_err)?
                .collect::<std::result::Result<Vec<_>, _>>()
                .map_err(map_db_err)?;
            Ok(rows)
        })
    }

    /// Reads the durable account lock status.
    pub fn lock_status(&self) -> Result<LockStatus> {
        self.with_durable(|conn| read_lock_status(conn))
    }

    /// Marks the account as locked in `durable.sqlite` while preserving durable state.
    pub fn mark_locked(&self, reason: Option<&str>) -> Result<()> {
        let now = now_unix_secs();
        self.with_durable(|conn| {
            let tx = conn.transaction().map_err(map_db_err)?;
            set_account_state(&tx, ACCOUNT_STATE_LOCKED, "true")?;
            if let Some(r) = reason.filter(|s| !s.trim().is_empty()) {
                set_account_state(&tx, ACCOUNT_STATE_LOCK_REASON, r.trim())?;
            } else {
                tx.execute(
                    "DELETE FROM account_state WHERE key = ?1",
                    params![ACCOUNT_STATE_LOCK_REASON],
                )
                .map_err(map_db_err)?;
            }
            set_account_state(&tx, ACCOUNT_STATE_LOCKED_AT, &now.to_string())?;
            tx.commit().map_err(map_db_err)?;
            Ok(())
        })
    }

    /// Clears the locked marker in `durable.sqlite` (e.g. after the same User signs back in).
    pub fn clear_locked(&self) -> Result<()> {
        self.with_durable(|conn| {
            let tx = conn.transaction().map_err(map_db_err)?;
            for key in [
                ACCOUNT_STATE_LOCKED,
                ACCOUNT_STATE_LOCK_REASON,
                ACCOUNT_STATE_LOCKED_AT,
            ] {
                tx.execute("DELETE FROM account_state WHERE key = ?1", params![key])
                    .map_err(map_db_err)?;
            }
            tx.commit().map_err(map_db_err)?;
            Ok(())
        })
    }

    /// Durably records a confirmed revocation action (`wipe` or `lock`) BEFORE
    /// deleting credentials or local state so an interrupted wipe resumes as `wipe`.
    pub fn set_pending_revocation(
        &self,
        action: RevocationAction,
        reason: Option<&str>,
    ) -> Result<()> {
        self.with_durable(|conn| {
            let tx = conn.transaction().map_err(map_db_err)?;
            set_account_state(
                &tx,
                ACCOUNT_STATE_PENDING_REVOCATION_ACTION,
                action.as_str(),
            )?;
            if let Some(r) = reason.filter(|s| !s.trim().is_empty()) {
                set_account_state(&tx, ACCOUNT_STATE_PENDING_REVOCATION_REASON, r.trim())?;
            } else {
                tx.execute(
                    "DELETE FROM account_state WHERE key = ?1",
                    params![ACCOUNT_STATE_PENDING_REVOCATION_REASON],
                )
                .map_err(map_db_err)?;
            }
            tx.commit().map_err(map_db_err)?;
            Ok(())
        })
    }

    /// Reads any interrupted revocation action persisted in `durable.sqlite`.
    pub fn pending_revocation(&self) -> Result<Option<PendingRevocation>> {
        self.with_durable(|conn| read_pending_revocation(conn))
    }

    /// Clears the pending revocation marker after teardown finishes.
    pub fn clear_pending_revocation(&self) -> Result<()> {
        self.with_durable(|conn| {
            let tx = conn.transaction().map_err(map_db_err)?;
            for key in [
                ACCOUNT_STATE_PENDING_REVOCATION_ACTION,
                ACCOUNT_STATE_PENDING_REVOCATION_REASON,
            ] {
                tx.execute("DELETE FROM account_state WHERE key = ?1", params![key])
                    .map_err(map_db_err)?;
            }
            tx.commit().map_err(map_db_err)?;
            Ok(())
        })
    }

    /// Records that an SSE `auth.revoked` signal is awaiting server confirmation via
    /// `POST /api/v1/oauth/token` (persisted across transient network/5xx retries).
    pub fn set_revocation_verification_pending(&self, reason: Option<&str>) -> Result<()> {
        self.with_durable(|conn| {
            set_account_state(
                conn,
                ACCOUNT_STATE_VERIFICATION_PENDING_REASON,
                reason.unwrap_or(""),
            )
        })
    }

    /// Returns `Some(reason)` when an unconfirmed revocation signal is still pending verification.
    pub fn revocation_verification_pending(&self) -> Result<Option<String>> {
        self.with_durable(|conn| get_account_state(conn, ACCOUNT_STATE_VERIFICATION_PENDING_REASON))
    }

    /// Clears the pending verification marker once the server confirms `StillValid`, `Lock`, or `Wipe`.
    pub fn clear_revocation_verification_pending(&self) -> Result<()> {
        self.with_durable(|conn| {
            conn.execute(
                "DELETE FROM account_state WHERE key = ?1",
                params![ACCOUNT_STATE_VERIFICATION_PENDING_REASON],
            )
            .map_err(map_db_err)?;
            Ok(())
        })
    }

    fn with_cache<T>(&self, f: impl FnOnce(&mut Connection) -> Result<T>) -> Result<T> {
        let mut guard = lock_mutex(&self.cache_conn, "cache_conn")?;
        let conn = guard.as_mut().ok_or_else(|| {
            DriveError::StorageDb("disposable cache database is closed or deleted".to_string())
        })?;
        f(conn)
    }

    fn with_durable<T>(&self, f: impl FnOnce(&mut Connection) -> Result<T>) -> Result<T> {
        let mut guard = lock_mutex(&self.durable_conn, "durable_conn")?;
        let conn = guard.as_mut().ok_or_else(|| {
            DriveError::StorageDb("durable database is closed or deleted".to_string())
        })?;
        f(conn)
    }
}

fn alloc_pending_change_seq_tx(tx: &rusqlite::Transaction<'_>) -> Result<i64> {
    let current = get_account_state(tx, ACCOUNT_STATE_PENDING_CHANGE_SEQ)?
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(0);
    let max_existing: i64 = tx
        .query_row(
            "SELECT COALESCE(MAX(seq), 0) FROM pending_changes",
            [],
            |r| r.get(0),
        )
        .map_err(map_db_err)?;
    let next = current.max(max_existing).saturating_add(1);
    set_account_state(tx, ACCOUNT_STATE_PENDING_CHANGE_SEQ, &next.to_string())?;
    Ok(next)
}

fn row_to_pending_change(r: &rusqlite::Row<'_>) -> rusqlite::Result<PendingChangeRecord> {
    let depends_raw: Option<String> = r.get(16)?;
    let depends_on = depends_raw
        .as_deref()
        .and_then(|s| serde_json::from_str::<Vec<String>>(s).ok())
        .unwrap_or_default();
    let local_size_bytes = r.get::<_, Option<i64>>(15)?.map(|v| v.max(0) as u64);
    let tus_offset = r.get::<_, i64>(18)?.max(0) as u64;
    Ok(PendingChangeRecord {
        id: r.get(0)?,
        item_id: r.get(1)?,
        parent_id: r.get(2)?,
        op: r.get(3)?,
        payload_path: r.get(4)?,
        expected_write_etag: r.get(5)?,
        idempotency_key: r.get(6)?,
        created_at: r.get(7)?,
        state: r.get(8)?,
        last_error: r.get(9)?,
        seq: r.get(10)?,
        name: r.get(11)?,
        destination_parent_id: r.get(12)?,
        local_path: r.get(13)?,
        local_sha256: r.get(14)?,
        local_size_bytes,
        depends_on,
        tus_upload_id: r.get(17)?,
        tus_offset,
        active_job_id: r.get(19)?,
        trash_impact_confirmed: r.get::<_, i64>(20)? != 0,
        conflict_id: r.get(21)?,
    })
}

fn row_to_conflict(r: &rusqlite::Row<'_>) -> rusqlite::Result<ConflictRecord> {
    Ok(ConflictRecord {
        id: r.get(0)?,
        item_id: r.get(1)?,
        local_path: r.get(2)?,
        server_copy_path: r.get(3)?,
        local_modified_at: r.get(4)?,
        server_modified_at: r.get(5)?,
        server_write_etag: r.get(6)?,
        server_content_sha256: r.get(7)?,
        server_device_name: r.get(8)?,
        server_source: r.get(9)?,
        reason: r.get(10)?,
        created_at: r.get(11)?,
        pending_change_id: r.get(12)?,
        local_copy_path: r.get(13)?,
        local_sha256: r.get(14)?,
        active_share_count: r.get::<_, i64>(15)?.max(0) as u64,
        affected_item_count: r.get::<_, i64>(16)?.max(0) as u64,
        server_name: r.get(17)?,
        server_parent_id: r.get(18)?,
        server_item_id: r.get(19)?,
    })
}

fn next_cache_access_seq(tx: &rusqlite::Transaction<'_>) -> Result<i64> {
    tx.execute(
        "UPDATE sync_meta SET cache_access_seq = cache_access_seq + 1 WHERE id = 1",
        [],
    )
    .map_err(map_db_err)?;
    tx.query_row(
        "SELECT cache_access_seq FROM sync_meta WHERE id = 1",
        [],
        |r| r.get::<_, i64>(0),
    )
    .map_err(map_db_err)
}

fn lock_mutex<'a, T>(mutex: &'a Mutex<T>, label: &str) -> Result<MutexGuard<'a, T>> {
    mutex
        .lock()
        .map_err(|_| DriveError::StorageDb(format!("storage mutex poisoned ({label})")))
}

fn read_lock_status(conn: &Connection) -> Result<LockStatus> {
    let locked = get_account_state(conn, ACCOUNT_STATE_LOCKED)?
        .map(|v| v == "true")
        .unwrap_or(false);
    let reason = get_account_state(conn, ACCOUNT_STATE_LOCK_REASON)?;
    let locked_at =
        get_account_state(conn, ACCOUNT_STATE_LOCKED_AT)?.and_then(|v| v.parse::<i64>().ok());
    Ok(LockStatus {
        locked,
        reason,
        locked_at,
    })
}

fn read_pending_revocation(conn: &Connection) -> Result<Option<PendingRevocation>> {
    let Some(raw) = get_account_state(conn, ACCOUNT_STATE_PENDING_REVOCATION_ACTION)? else {
        return Ok(None);
    };
    let Some(action) = RevocationAction::parse_wire(&raw) else {
        return Ok(None);
    };
    let reason = get_account_state(conn, ACCOUNT_STATE_PENDING_REVOCATION_REASON)?;
    Ok(Some(PendingRevocation { action, reason }))
}

fn get_account_state(conn: &Connection, key: &str) -> Result<Option<String>> {
    conn.query_row(
        "SELECT value FROM account_state WHERE key = ?1",
        params![key],
        |r| r.get::<_, String>(0),
    )
    .optional()
    .map_err(map_db_err)
}

fn set_account_state(conn: &Connection, key: &str, value: &str) -> Result<()> {
    conn.execute(
        "INSERT OR REPLACE INTO account_state (key, value) VALUES (?1, ?2)",
        params![key, value],
    )
    .map_err(map_db_err)?;
    Ok(())
}

fn row_to_remote_item(r: &rusqlite::Row<'_>) -> rusqlite::Result<RemoteDriveItem> {
    Ok(RemoteDriveItem {
        id: r.get(0)?,
        parent_id: r.get(1)?,
        name: r.get(2)?,
        kind: r.get(3)?,
        size_bytes: r.get(4)?,
        modified_at: r.get(5)?,
        path: r.get(6)?,
        mime_type: r.get(7)?,
        write_etag: r.get(8)?,
        content_sha256: r.get(9)?,
        last_modified_device_name: r.get(10)?,
        last_modified_source: r.get(11)?,
        starred: r.get::<_, i64>(12)? != 0,
        hidden: r.get::<_, i64>(13)? != 0,
    })
}

fn ensure_cache_dirs_and_tags(paths: &AccountStoragePaths) -> Result<()> {
    ensure_private_dir(&paths.cache_app_dir)?;
    write_cachedir_tag(&paths.app_cache_tag_path)?;
    ensure_private_dir(&paths.cache_dir)?;
    write_cachedir_tag(&paths.cache_tag_path)?;
    ensure_private_dir(&paths.blocks_dir)?;
    Ok(())
}

fn ensure_durable_dirs(paths: &AccountStoragePaths) -> Result<()> {
    ensure_private_dir(&paths.data_app_dir)?;
    ensure_private_dir(&paths.data_dir)?;
    ensure_private_dir(&paths.offline_dir)?;
    ensure_private_dir(&paths.staged_dir)?;
    ensure_private_dir(&paths.conflicts_dir)?;
    Ok(())
}

pub(crate) fn ensure_private_dir(path: &Path) -> Result<()> {
    fs::create_dir_all(path).map_err(|source| DriveError::Io {
        path: path.to_path_buf(),
        source,
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).map_err(|source| {
            DriveError::Io {
                path: path.to_path_buf(),
                source,
            }
        })?;
    }
    Ok(())
}

/// Ensures `path` exists with `0600` permissions on Unix BEFORE SQLite opens it,
/// closing any brief window where a newly created DB file inherits default umask perms.
fn ensure_private_db_file(path: &Path) -> Result<()> {
    let mut opts = OpenOptions::new();
    opts.create(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path).map_err(|source| DriveError::Io {
        path: path.to_path_buf(),
        source,
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).map_err(|source| {
            DriveError::Io {
                path: path.to_path_buf(),
                source,
            }
        })?;
    }
    Ok(())
}

fn write_cachedir_tag(path: &Path) -> Result<()> {
    if let Ok(existing) = fs::read_to_string(path) {
        if existing.starts_with(CACHEDIR_TAG_SIGNATURE) {
            return Ok(());
        }
    }
    let mut opts = OpenOptions::new();
    opts.create(true).write(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    use std::io::Write;
    let mut f = opts.open(path).map_err(|source| DriveError::Io {
        path: path.to_path_buf(),
        source,
    })?;
    f.write_all(CACHEDIR_TAG_BODY.as_bytes())
        .map_err(|source| DriveError::Io {
            path: path.to_path_buf(),
            source,
        })?;
    Ok(())
}

pub(crate) fn remove_dir_if_exists(path: &Path) -> Result<()> {
    match fs::remove_dir_all(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => {
            // Clear read-only flags on nested files (e.g. 0444 conflict copies) and retry.
            clear_readonly_recursive(path);
            match fs::remove_dir_all(path) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(source) => Err(DriveError::Io {
                    path: path.to_path_buf(),
                    source,
                }),
            }
        }
    }
}

fn clear_readonly_recursive(path: &Path) {
    let Ok(entries) = fs::read_dir(path) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if let Ok(meta) = fs::symlink_metadata(&p) {
            if meta.is_dir() {
                clear_readonly_recursive(&p);
            } else {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = fs::set_permissions(&p, fs::Permissions::from_mode(0o600));
                }
                #[cfg(not(unix))]
                {
                    let mut perms = meta.permissions();
                    perms.set_readonly(false);
                    let _ = fs::set_permissions(&p, perms);
                }
            }
        }
    }
}

fn remove_sqlite_files(db_path: &Path) -> Result<()> {
    let wal = PathBuf::from(format!("{}-wal", db_path.display()));
    let shm = PathBuf::from(format!("{}-shm", db_path.display()));
    for p in [db_path, &wal, &shm] {
        match fs::remove_file(p) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(source) => {
                return Err(DriveError::Io {
                    path: p.to_path_buf(),
                    source,
                });
            }
        }
    }
    Ok(())
}

fn is_sqlite_corruption(err: &rusqlite::Error) -> bool {
    matches!(
        err.sqlite_error_code(),
        Some(ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase)
    )
}

enum CacheOpenOutcome {
    Ready(Connection),
    RebuildRequired,
}

fn open_or_rebuild_cache_db(paths: &AccountStoragePaths) -> Result<Connection> {
    match try_open_cache_db(&paths.cache_db_path)? {
        CacheOpenOutcome::Ready(conn) => Ok(conn),
        CacheOpenOutcome::RebuildRequired => {
            // Rebuild disposable cache ONLY when missing, schema version mismatched,
            // missing tables, or confirmed SQLite corruption (never on busy/permission/disk-full).
            remove_sqlite_files(&paths.cache_db_path)?;
            ensure_cache_dirs_and_tags(paths)?;
            init_fresh_cache_db(&paths.cache_db_path)
        }
    }
}

fn try_open_cache_db(db_path: &Path) -> Result<CacheOpenOutcome> {
    if !db_path.exists() {
        return Ok(CacheOpenOutcome::RebuildRequired);
    }
    let conn = match Connection::open(db_path) {
        Ok(c) => c,
        Err(err) if is_sqlite_corruption(&err) => return Ok(CacheOpenOutcome::RebuildRequired),
        Err(err) => return Err(map_db_err(err)),
    };
    if let Err(err) = configure_sqlite_raw(&conn, "NORMAL") {
        if is_sqlite_corruption(&err) {
            return Ok(CacheOpenOutcome::RebuildRequired);
        }
        return Err(map_db_err(err));
    }
    ensure_private_db_file(db_path)?;
    let version: u32 = match conn.query_row("PRAGMA user_version", [], |r| r.get(0)) {
        Ok(v) => v,
        Err(err) if is_sqlite_corruption(&err) => return Ok(CacheOpenOutcome::RebuildRequired),
        Err(err) => return Err(map_db_err(err)),
    };
    if version != CACHE_SCHEMA_VERSION {
        return Ok(CacheOpenOutcome::RebuildRequired);
    }
    let table_count: i64 = match conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('sync_meta', 'remote_items', 'cached_file_versions', 'cached_blocks')",
        [],
        |r| r.get(0),
    ) {
        Ok(c) => c,
        Err(err) if is_sqlite_corruption(&err) => return Ok(CacheOpenOutcome::RebuildRequired),
        Err(err) => return Err(map_db_err(err)),
    };
    if table_count != 4 {
        return Ok(CacheOpenOutcome::RebuildRequired);
    }
    Ok(CacheOpenOutcome::Ready(conn))
}

fn init_fresh_cache_db(db_path: &Path) -> Result<Connection> {
    ensure_private_db_file(db_path)?;
    let mut conn = Connection::open(db_path).map_err(map_db_err)?;
    configure_sqlite(&conn, "NORMAL")?;
    let now = now_unix_secs();
    let tx = conn.transaction().map_err(map_db_err)?;
    tx.execute_batch(
        "CREATE TABLE sync_meta (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            cursor_seq INTEGER NOT NULL DEFAULT 0,
            snapshot_complete INTEGER NOT NULL DEFAULT 0,
            cache_access_seq INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE remote_items (
            id TEXT PRIMARY KEY,
            parent_id TEXT NOT NULL DEFAULT '',
            name TEXT NOT NULL,
            kind TEXT NOT NULL,
            size_bytes INTEGER NOT NULL DEFAULT 0,
            modified_at TEXT,
            rel_path TEXT NOT NULL,
            mime_type TEXT,
            write_etag TEXT,
            content_sha256 TEXT,
            last_modified_device_name TEXT,
            last_modified_source TEXT,
            starred INTEGER NOT NULL DEFAULT 0,
            hidden INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX idx_remote_items_parent_id ON remote_items(parent_id);
        CREATE INDEX idx_remote_items_rel_path ON remote_items(rel_path);
        CREATE TABLE cached_file_versions (
            item_id TEXT PRIMARY KEY,
            size_bytes INTEGER NOT NULL,
            http_etag TEXT,
            write_etag TEXT,
            content_sha256 TEXT,
            modified_at TEXT,
            last_verified_at INTEGER NOT NULL DEFAULT 0,
            complete INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE cached_blocks (
            item_id TEXT NOT NULL,
            block_index INTEGER NOT NULL,
            size_bytes INTEGER NOT NULL,
            last_accessed_at INTEGER NOT NULL,
            access_seq INTEGER NOT NULL,
            PRIMARY KEY (item_id, block_index)
        );
        CREATE INDEX idx_cached_blocks_lru ON cached_blocks(last_accessed_at ASC, access_seq ASC);",
    )
    .map_err(map_db_err)?;
    tx.execute(
        "INSERT INTO sync_meta (id, cursor_seq, snapshot_complete, cache_access_seq, updated_at) VALUES (1, 0, 0, 0, ?1)",
        params![now],
    )
    .map_err(map_db_err)?;
    tx.pragma_update(None, "user_version", CACHE_SCHEMA_VERSION)
        .map_err(map_db_err)?;
    tx.commit().map_err(map_db_err)?;
    Ok(conn)
}

fn open_and_migrate_durable_db(db_path: &Path, key: &AccountKey) -> Result<Connection> {
    ensure_private_db_file(db_path)?;
    let mut conn = Connection::open(db_path).map_err(map_db_err)?;
    configure_sqlite(&conn, "FULL")?;

    let current_version: u32 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(map_db_err)?;

    if current_version > DURABLE_SCHEMA_VERSION {
        return Err(DriveError::StorageSchemaTooNew {
            found: current_version,
            supported: DURABLE_SCHEMA_VERSION,
        });
    }

    if current_version < 1 {
        let now = now_unix_secs();
        let tx = conn.transaction().map_err(map_db_err)?;
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS schema_migrations (
                version INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                applied_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS available_offline_marks (
                item_id TEXT PRIMARY KEY,
                marked_at INTEGER NOT NULL,
                recursive INTEGER NOT NULL DEFAULT 1,
                synced_write_etag TEXT,
                synced_content_sha256 TEXT
            );
            CREATE TABLE IF NOT EXISTS pending_changes (
                id TEXT PRIMARY KEY,
                item_id TEXT,
                parent_id TEXT,
                op TEXT NOT NULL,
                payload_path TEXT,
                expected_write_etag TEXT,
                idempotency_key TEXT,
                created_at INTEGER NOT NULL,
                state TEXT NOT NULL DEFAULT 'queued',
                last_error TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_pending_changes_item_id ON pending_changes(item_id);
            CREATE TABLE IF NOT EXISTS conflicts (
                id TEXT PRIMARY KEY,
                item_id TEXT NOT NULL UNIQUE,
                local_path TEXT NOT NULL,
                server_copy_path TEXT,
                local_modified_at INTEGER,
                server_modified_at INTEGER,
                server_write_etag TEXT,
                server_content_sha256 TEXT,
                server_device_name TEXT,
                server_source TEXT,
                reason TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS account_state (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );",
        )
        .map_err(map_db_err)?;
        tx.execute(
            "INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (1, '0001_initial_durable_schema', ?1)",
            params![now],
        )
        .map_err(map_db_err)?;
        tx.pragma_update(None, "user_version", 1u32)
            .map_err(map_db_err)?;
        tx.commit().map_err(map_db_err)?;
    }

    if current_version < 2 {
        let now = now_unix_secs();
        let tx = conn.transaction().map_err(map_db_err)?;
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS offline_files (
                item_id TEXT PRIMARY KEY,
                size_bytes INTEGER NOT NULL DEFAULT 0,
                write_etag TEXT,
                content_sha256 TEXT,
                modified_at TEXT,
                synced_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS available_offline_exclusions (
                item_id TEXT PRIMARY KEY,
                excluded_at INTEGER NOT NULL
            );",
        )
        .map_err(map_db_err)?;
        tx.execute(
            "INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (2, '0002_offline_files_and_exclusions', ?1)",
            params![now],
        )
        .map_err(map_db_err)?;
        tx.pragma_update(None, "user_version", 2u32)
            .map_err(map_db_err)?;
        tx.commit().map_err(map_db_err)?;
    }

    if current_version < 3 {
        let now = now_unix_secs();
        let tx = conn.transaction().map_err(map_db_err)?;
        tx.execute_batch(
            "ALTER TABLE pending_changes ADD COLUMN seq INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE pending_changes ADD COLUMN name TEXT;
             ALTER TABLE pending_changes ADD COLUMN destination_parent_id TEXT;
             ALTER TABLE pending_changes ADD COLUMN local_path TEXT;
             ALTER TABLE pending_changes ADD COLUMN local_sha256 TEXT;
             ALTER TABLE pending_changes ADD COLUMN local_size_bytes INTEGER;
             ALTER TABLE pending_changes ADD COLUMN depends_on TEXT;
             ALTER TABLE pending_changes ADD COLUMN tus_upload_id TEXT;
             ALTER TABLE pending_changes ADD COLUMN tus_offset INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE pending_changes ADD COLUMN active_job_id TEXT;
             ALTER TABLE pending_changes ADD COLUMN trash_impact_confirmed INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE pending_changes ADD COLUMN conflict_id TEXT;
             UPDATE pending_changes SET seq = rowid WHERE seq = 0;
             CREATE INDEX IF NOT EXISTS idx_pending_changes_seq ON pending_changes(seq ASC, created_at ASC, id ASC);

             ALTER TABLE conflicts ADD COLUMN pending_change_id TEXT;
             ALTER TABLE conflicts ADD COLUMN local_copy_path TEXT;
             ALTER TABLE conflicts ADD COLUMN local_sha256 TEXT;
             ALTER TABLE conflicts ADD COLUMN active_share_count INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE conflicts ADD COLUMN affected_item_count INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE conflicts ADD COLUMN server_name TEXT;
             ALTER TABLE conflicts ADD COLUMN server_parent_id TEXT;

             CREATE TABLE IF NOT EXISTS temp_id_mappings (
                 temp_id TEXT PRIMARY KEY,
                 server_id TEXT NOT NULL,
                 created_at INTEGER NOT NULL
             );",
        )
        .map_err(map_db_err)?;
        tx.execute(
            "INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (3, '0003_pending_changes_causal_and_conflicts', ?1)",
            params![now],
        )
        .map_err(map_db_err)?;
        tx.pragma_update(None, "user_version", 3u32)
            .map_err(map_db_err)?;
        tx.commit().map_err(map_db_err)?;
    }

    if current_version < 4 {
        let now = now_unix_secs();
        let tx = conn.transaction().map_err(map_db_err)?;
        // Rebuild conflicts table to remove UNIQUE(item_id) so two distinct pending changes
        // (e.g. an edit conflict and a colliding create) can never erase each other's conflict,
        // and add server_item_id to keep colliding server targets distinct from local item_id.
        tx.execute_batch(
            "CREATE TABLE conflicts_v4 (
                id TEXT PRIMARY KEY,
                item_id TEXT NOT NULL,
                local_path TEXT NOT NULL,
                server_copy_path TEXT,
                local_modified_at INTEGER,
                server_modified_at INTEGER,
                server_write_etag TEXT,
                server_content_sha256 TEXT,
                server_device_name TEXT,
                server_source TEXT,
                reason TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                pending_change_id TEXT UNIQUE,
                local_copy_path TEXT,
                local_sha256 TEXT,
                active_share_count INTEGER NOT NULL DEFAULT 0,
                affected_item_count INTEGER NOT NULL DEFAULT 0,
                server_name TEXT,
                server_parent_id TEXT,
                server_item_id TEXT
            );
            INSERT INTO conflicts_v4 (
                id, item_id, local_path, server_copy_path,
                local_modified_at, server_modified_at, server_write_etag,
                server_content_sha256, server_device_name, server_source,
                reason, created_at,
                pending_change_id, local_copy_path, local_sha256,
                active_share_count, affected_item_count, server_name, server_parent_id,
                server_item_id
            )
            SELECT
                id, item_id, local_path, server_copy_path,
                local_modified_at, server_modified_at, server_write_etag,
                server_content_sha256, server_device_name, server_source,
                reason, created_at,
                pending_change_id, local_copy_path, local_sha256,
                active_share_count, affected_item_count, server_name, server_parent_id,
                NULL
            FROM conflicts;
            DROP TABLE conflicts;
            ALTER TABLE conflicts_v4 RENAME TO conflicts;
            CREATE INDEX IF NOT EXISTS idx_conflicts_item_id ON conflicts(item_id);",
        )
        .map_err(map_db_err)?;
        tx.execute(
            "INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (4, '0004_conflicts_keyed_by_pending_change', ?1)",
            params![now],
        )
        .map_err(map_db_err)?;
        tx.pragma_update(None, "user_version", 4u32)
            .map_err(map_db_err)?;
        tx.commit().map_err(map_db_err)?;
    }

    // Record (or verify) the (instance_url, user_id) identity inside durable.sqlite so
    // callers can discover locked state belonging to another User on the same Instance.
    let existing_url = get_account_state(&conn, ACCOUNT_STATE_INSTANCE_URL)?;
    let existing_uid = get_account_state(&conn, ACCOUNT_STATE_USER_ID)?;
    match (existing_url, existing_uid) {
        (Some(u), Some(uid)) => {
            if u != key.instance_url.as_str() || uid != key.user_id {
                return Err(DriveError::StorageDb(format!(
                    "durable database identity mismatch: expected ({}, {}), found ({u}, {uid})",
                    key.instance_url, key.user_id
                )));
            }
        }
        _ => {
            let tx = conn.transaction().map_err(map_db_err)?;
            set_account_state(&tx, ACCOUNT_STATE_INSTANCE_URL, key.instance_url.as_str())?;
            set_account_state(&tx, ACCOUNT_STATE_USER_ID, &key.user_id)?;
            tx.commit().map_err(map_db_err)?;
        }
    }

    Ok(conn)
}

fn configure_sqlite(conn: &Connection, synchronous: &str) -> Result<()> {
    configure_sqlite_raw(conn, synchronous).map_err(map_db_err)
}

fn configure_sqlite_raw(conn: &Connection, synchronous: &str) -> rusqlite::Result<()> {
    conn.execute_batch(&format!(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = {synchronous};
         PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;"
    ))
}

fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn map_db_err(err: rusqlite::Error) -> DriveError {
    DriveError::StorageDb(err.to_string())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use crate::config::InstanceUrl;

    fn sample_key(url: &str, user_id: &str) -> AccountKey {
        AccountKey::new(InstanceUrl::parse(url).unwrap(), user_id).unwrap()
    }

    fn sample_item(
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
            size_bytes: if kind == "file" { 128 } else { 0 },
            modified_at: Some("2026-12-22T12:00:00Z".to_string()),
            path: path.to_string(),
            mime_type: (kind == "file").then(|| "text/plain".to_string()),
            write_etag: (kind == "file").then(|| "etag-1".to_string()),
            content_sha256: (kind == "file").then(|| {
                "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855".to_string()
            }),
            last_modified_device_name: Some("ThinkPad".to_string()),
            last_modified_source: Some("drive".to_string()),
            starred: false,
            hidden: false,
        }
    }

    #[test]
    fn xdg_resolution_honors_absolute_env_and_falls_back_for_relative_or_empty() {
        let home = Path::new("/home/alice");
        let resolved = StorageRoots::resolve_from_env_values(
            Some(OsStr::new("/var/cache/custom")),
            Some(OsStr::new("/var/data/custom")),
            Some(home),
        )
        .unwrap();
        assert_eq!(
            resolved.cache_root,
            PathBuf::from("/var/cache/custom/outpost-drive")
        );
        assert_eq!(
            resolved.data_root,
            PathBuf::from("/var/data/custom/outpost-drive")
        );

        let fallback = StorageRoots::resolve_from_env_values(
            Some(OsStr::new("relative/cache")),
            Some(OsStr::new("")),
            Some(home),
        )
        .unwrap();
        assert_eq!(
            fallback.cache_root,
            PathBuf::from("/home/alice/.cache/outpost-drive")
        );
        assert_eq!(
            fallback.data_root,
            PathBuf::from("/home/alice/.local/share/outpost-drive")
        );
    }

    #[test]
    fn accounts_are_isolated_discoverable_and_tagged_with_cachedir_tag() {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));

        let key_a = sample_key("https://one.example.test", "usr_1");
        let key_b = sample_key("https://one.example.test", "usr_2");
        let key_c = sample_key("https://two.example.test", "usr_1");

        assert_ne!(key_a.dir_key(), key_b.dir_key());
        assert_ne!(key_a.dir_key(), key_c.dir_key());
        assert_eq!(key_a.dir_key().len(), 64);

        let store_a = AccountStorage::open(&roots, &key_a).unwrap();
        let store_b = AccountStorage::open(&roots, &key_b).unwrap();
        store_a.mark_locked(Some("password_changed")).unwrap();

        for tag_path in [
            &store_a.paths().app_cache_tag_path,
            &store_a.paths().cache_tag_path,
        ] {
            let content = fs::read_to_string(tag_path).unwrap();
            assert!(
                content.starts_with(CACHEDIR_TAG_SIGNATURE),
                "invalid CACHEDIR.TAG at {}: {content:?}",
                tag_path.display()
            );
        }

        // Durable tier MUST NOT contain CACHEDIR.TAG so cache cleaners never wipe offline/ or durable.sqlite.
        assert!(!store_a.paths().data_dir.join("CACHEDIR.TAG").exists());
        assert!(!store_a.paths().data_app_dir.join("CACHEDIR.TAG").exists());
        assert!(store_a.paths().offline_dir.is_dir());
        assert!(store_a.paths().staged_dir.is_dir());
        assert!(store_a.paths().conflicts_dir.is_dir());

        store_a
            .replace_remote_tree(
                &[sample_item("drv_1", "", "readme.md", "file", "readme.md")],
                10,
            )
            .unwrap();
        assert_eq!(store_a.list_remote_items().unwrap().len(), 1);
        assert!(store_b.list_remote_items().unwrap().is_empty());

        // Discovery finds both stored accounts with their (instance_url, user_id) and lock status.
        let discovered = roots.list_stored_accounts().unwrap();
        assert_eq!(discovered.len(), 2);
        let found_a = discovered
            .iter()
            .find(|a| a.account_key == key_a)
            .expect("key_a discovered");
        assert!(found_a.lock_status.locked);
        assert_eq!(
            found_a.lock_status.reason.as_deref(),
            Some("password_changed")
        );
    }

    #[test]
    fn cache_reset_schema_bump_and_corrupt_cache_rebuild_without_touching_durable_tier() {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let key = sample_key("https://cloud.example.test", "usr_42");
        let store = AccountStorage::open(&roots, &key).unwrap();

        let item = sample_item("drv_1", "", "notes.md", "file", "notes.md");
        store.replace_remote_tree(&[item], 55).unwrap();
        let block_file = store.paths().blocks_dir.join("drv_1.0.blk");
        fs::write(&block_file, b"cached-block-bytes").unwrap();

        store
            .set_available_offline_mark(&AvailableOfflineMark {
                item_id: "drv_1".to_string(),
                marked_at: 100,
                recursive: true,
                synced_write_etag: Some("etag-1".to_string()),
                synced_content_sha256: None,
            })
            .unwrap();
        let offline_file = store.paths().offline_file_path("drv_1").unwrap();
        fs::write(&offline_file, b"important-offline-bytes").unwrap();
        store
            .upsert_pending_change(&PendingChangeRecord {
                id: "pch_1".to_string(),
                item_id: Some("drv_1".to_string()),
                parent_id: None,
                op: "upload".to_string(),
                payload_path: Some("staged/pch_1.bin".to_string()),
                expected_write_etag: Some("etag-1".to_string()),
                idempotency_key: Some("idem-1".to_string()),
                created_at: 101,
                state: "queued".to_string(),
                last_error: None,
                ..Default::default()
            })
            .unwrap();
        store
            .upsert_conflict(&ConflictRecord {
                id: "cnf_1".to_string(),
                item_id: "drv_1".to_string(),
                local_path: "notes.md".to_string(),
                server_copy_path: Some("conflicts/cnf_1.bin".to_string()),
                local_modified_at: Some(102),
                server_modified_at: Some(103),
                server_write_etag: Some("etag-2".to_string()),
                server_content_sha256: None,
                server_device_name: Some("Phone".to_string()),
                server_source: Some("mobile".to_string()),
                reason: "version_conflict".to_string(),
                created_at: 104,
                ..Default::default()
            })
            .unwrap();

        store.reset_disposable_cache().unwrap();
        assert_eq!(store.sync_state().unwrap(), SyncState::default());
        assert!(store.list_remote_items().unwrap().is_empty());
        assert!(!block_file.exists());
        assert!(store.paths().cache_tag_path.is_file());

        assert_eq!(store.list_available_offline_marks().unwrap().len(), 1);
        assert_eq!(fs::read(&offline_file).unwrap(), b"important-offline-bytes");
        assert_eq!(store.list_pending_changes().unwrap().len(), 1);
        assert_eq!(store.list_conflicts().unwrap().len(), 1);

        // Corrupt cache.sqlite (NotADatabase) rebuilds cleanly without touching durable tier.
        drop(store);
        fs::write(
            &roots.account_paths(&key).cache_db_path,
            b"not a valid sqlite file at all",
        )
        .unwrap();
        let reopened = AccountStorage::open(&roots, &key).unwrap();
        assert_eq!(reopened.sync_state().unwrap(), SyncState::default());
        assert_eq!(reopened.list_available_offline_marks().unwrap().len(), 1);
        assert_eq!(fs::read(&offline_file).unwrap(), b"important-offline-bytes");
    }

    #[test]
    fn durable_db_refuses_future_schema_version_before_touching_cache_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let key = sample_key("https://cloud.example.test", "usr_99");
        let store = AccountStorage::open(&roots, &key).unwrap();
        assert_eq!(
            store.durable_schema_version().unwrap(),
            DURABLE_SCHEMA_VERSION
        );
        let durable_path = store.paths().durable_db_path.clone();
        let cache_dir = store.paths().cache_dir.clone();
        drop(store);

        // Remove cache_dir and bump durable user_version to simulate a newer client's durable DB.
        fs::remove_dir_all(&cache_dir).unwrap();
        {
            let conn = Connection::open(&durable_path).unwrap();
            conn.pragma_update(None, "user_version", DURABLE_SCHEMA_VERSION + 5)
                .unwrap();
        }

        let err = AccountStorage::open(&roots, &key)
            .err()
            .expect("future durable schema version must fail closed");
        assert!(matches!(
            err,
            DriveError::StorageSchemaTooNew {
                found,
                supported: DURABLE_SCHEMA_VERSION
            } if found == DURABLE_SCHEMA_VERSION + 5
        ));
        assert!(
            !cache_dir.exists(),
            "future durable schema failure must not create cache directories"
        );
    }

    #[test]
    fn offline_file_path_rejects_path_traversal_ids() {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let key = sample_key("https://cloud.example.test", "usr_1");
        let paths = roots.account_paths(&key);

        assert!(paths.offline_file_path("").is_err());
        assert!(paths.offline_file_path("..").is_err());
        assert!(paths.offline_file_path("../escape").is_err());
        assert!(paths.offline_file_path("a/b").is_err());
        assert!(paths.offline_file_path("a\\b").is_err());
        let ok = paths.offline_file_path("drv_0194abc").unwrap();
        assert_eq!(ok, paths.offline_dir.join("drv_0194abc"));
        let blk = paths.block_file_path("drv_0194abc", 3).unwrap();
        assert_eq!(blk, paths.blocks_dir.join("drv_0194abc.3.blk"));
        assert!(paths.block_file_path("../escape", 0).is_err());
    }

    #[test]
    fn durable_v1_migrates_forward_to_v2_preserving_marks_and_pending_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let key = sample_key("https://cloud.example.test", "usr_migrate");
        let paths = roots.account_paths(&key);
        ensure_durable_dirs(&paths).unwrap();

        // Hand-craft a v1 durable.sqlite matching #1286's exact initial schema.
        {
            let conn = Connection::open(&paths.durable_db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE schema_migrations (
                    version INTEGER PRIMARY KEY,
                    name TEXT NOT NULL,
                    applied_at INTEGER NOT NULL
                );
                CREATE TABLE available_offline_marks (
                    item_id TEXT PRIMARY KEY,
                    marked_at INTEGER NOT NULL,
                    recursive INTEGER NOT NULL DEFAULT 1,
                    synced_write_etag TEXT,
                    synced_content_sha256 TEXT
                );
                CREATE TABLE pending_changes (
                    id TEXT PRIMARY KEY,
                    item_id TEXT,
                    parent_id TEXT,
                    op TEXT NOT NULL,
                    payload_path TEXT,
                    expected_write_etag TEXT,
                    idempotency_key TEXT,
                    created_at INTEGER NOT NULL,
                    state TEXT NOT NULL DEFAULT 'queued',
                    last_error TEXT
                );
                CREATE TABLE conflicts (
                    id TEXT PRIMARY KEY,
                    item_id TEXT NOT NULL UNIQUE,
                    local_path TEXT NOT NULL,
                    server_copy_path TEXT,
                    local_modified_at INTEGER,
                    server_modified_at INTEGER,
                    server_write_etag TEXT,
                    server_content_sha256 TEXT,
                    server_device_name TEXT,
                    server_source TEXT,
                    reason TEXT NOT NULL,
                    created_at INTEGER NOT NULL
                );
                CREATE TABLE account_state (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                INSERT INTO schema_migrations VALUES (1, '0001_initial_durable_schema', 100);
                INSERT INTO account_state VALUES ('instance_url', 'https://cloud.example.test');
                INSERT INTO account_state VALUES ('user_id', 'usr_migrate');
                INSERT INTO available_offline_marks VALUES ('drv_1', 100, 1, 'etag-1', NULL);
                INSERT INTO pending_changes VALUES ('pch_1', 'drv_1', NULL, 'upload', 'staged/p.bin', 'etag-1', 'idem-1', 101, 'queued', NULL);
                PRAGMA user_version = 1;",
            )
            .unwrap();
        }

        let store = AccountStorage::open(&roots, &key).unwrap();
        assert_eq!(
            store.durable_schema_version().unwrap(),
            DURABLE_SCHEMA_VERSION
        );
        assert_eq!(store.list_available_offline_marks().unwrap().len(), 1);
        assert_eq!(store.list_pending_changes().unwrap().len(), 1);

        // v2 tables work cleanly and survive cache resets.
        store
            .upsert_offline_file(&OfflineFileRecord {
                item_id: "drv_1".to_string(),
                size_bytes: 42,
                write_etag: Some("etag-1".to_string()),
                content_sha256: Some("abc".to_string()),
                modified_at: Some("2026-12-22T00:00:00Z".to_string()),
                synced_at: 200,
            })
            .unwrap();
        store.add_available_offline_exclusion("drv_2", 201).unwrap();
        store.reset_disposable_cache().unwrap();
        assert_eq!(
            store.get_offline_file("drv_1").unwrap().unwrap().size_bytes,
            42
        );
        assert_eq!(
            store.list_available_offline_exclusions().unwrap(),
            vec!["drv_2".to_string()]
        );
    }

    #[test]
    fn cached_blocks_track_deterministic_lru_order_with_same_timestamp() {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let key = sample_key("https://cloud.example.test", "usr_lru");
        let store = AccountStorage::open(&roots, &key).unwrap();

        store.upsert_cached_block("drv_a", 0, 1024, 1000).unwrap();
        store.upsert_cached_block("drv_b", 0, 2048, 1000).unwrap();
        store.upsert_cached_block("drv_c", 0, 4096, 1000).unwrap();
        assert_eq!(store.total_cached_block_bytes().unwrap(), 7168);

        // Touch drv_a at the SAME timestamp: access_seq must move it behind drv_b and drv_c!
        assert!(store.touch_cached_block("drv_a", 0, 1000).unwrap());
        let lru = store.list_lru_cached_blocks(10).unwrap();
        let order: Vec<&str> = lru.iter().map(|b| b.item_id.as_str()).collect();
        assert_eq!(order, vec!["drv_b", "drv_c", "drv_a"]);
    }

    #[test]
    fn complete_pending_change_atomically_substitutes_temp_ids_and_chains_write_etag() {
        let tmp = tempfile::tempdir().unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let key = sample_key("https://cloud.example.test", "usr_chain");
        let store = AccountStorage::open(&roots, &key).unwrap();

        // Queue: create_folder(local_fld) -> create_file(local_file in local_fld) -> rename(local_file) -> edit(local_file)
        store
            .upsert_pending_change(&PendingChangeRecord {
                id: "op_1".to_string(),
                item_id: Some("local_fld".to_string()),
                op: "create_folder".to_string(),
                name: Some("Reports".to_string()),
                created_at: 100,
                state: "queued".to_string(),
                ..Default::default()
            })
            .unwrap();
        store
            .upsert_pending_change(&PendingChangeRecord {
                id: "op_2".to_string(),
                item_id: Some("local_file".to_string()),
                parent_id: Some("local_fld".to_string()),
                op: "create_file".to_string(),
                name: Some("draft.md".to_string()),
                created_at: 100,
                state: "queued".to_string(),
                depends_on: vec!["op_1".to_string()],
                ..Default::default()
            })
            .unwrap();
        store
            .upsert_pending_change(&PendingChangeRecord {
                id: "op_3".to_string(),
                item_id: Some("local_file".to_string()),
                parent_id: Some("local_fld".to_string()),
                op: "rename".to_string(),
                name: Some("final.md".to_string()),
                created_at: 100,
                state: "queued".to_string(),
                depends_on: vec!["op_2".to_string()],
                ..Default::default()
            })
            .unwrap();
        store
            .upsert_pending_change(&PendingChangeRecord {
                id: "op_4".to_string(),
                item_id: Some("local_file".to_string()),
                parent_id: Some("local_fld".to_string()),
                op: "edit".to_string(),
                name: Some("final.md".to_string()),
                created_at: 100,
                state: "queued".to_string(),
                depends_on: vec!["op_3".to_string()],
                ..Default::default()
            })
            .unwrap();

        // Complete op_1 (folder create) -> substitutes local_fld -> itm_fld_1.
        store
            .complete_pending_change_and_chain(
                "op_1",
                Some(("local_fld", "itm_fld_1")),
                None,
                None,
                None,
            )
            .unwrap();
        assert_eq!(
            store.resolve_temp_id("local_fld").unwrap().as_deref(),
            Some("itm_fld_1")
        );
        let op2 = store.get_pending_change("op_2").unwrap().unwrap();
        assert_eq!(op2.parent_id.as_deref(), Some("itm_fld_1"));
        assert!(op2.depends_on.is_empty());

        // Complete op_2 (file create) -> substitutes local_file -> itm_file_1 and chains etag-v1.
        store
            .complete_pending_change_and_chain(
                "op_2",
                Some(("local_file", "itm_file_1")),
                Some("itm_file_1"),
                None,
                Some("\"etag-v1\""),
            )
            .unwrap();
        let op3 = store.get_pending_change("op_3").unwrap().unwrap();
        assert_eq!(op3.item_id.as_deref(), Some("itm_file_1"));
        assert_eq!(op3.expected_write_etag.as_deref(), Some("\"etag-v1\""));
        let op4 = store.get_pending_change("op_4").unwrap().unwrap();
        assert_eq!(op4.item_id.as_deref(), Some("itm_file_1"));
        assert_eq!(op4.expected_write_etag.as_deref(), Some("\"etag-v1\""));

        // Complete op_3 (rename) -> chains etag-v2 into op_4!
        store
            .complete_pending_change_and_chain(
                "op_3",
                None,
                Some("itm_file_1"),
                Some("\"etag-v1\""),
                Some("\"etag-v2\""),
            )
            .unwrap();
        let op4_after = store.get_pending_change("op_4").unwrap().unwrap();
        assert_eq!(
            op4_after.expected_write_etag.as_deref(),
            Some("\"etag-v2\"")
        );
    }
}

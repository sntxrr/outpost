//! Durable `Pending Changes` queue, atomic temp-write + rename coalescing,
//! causal dependency scheduler, simple + `tus` v1.0 resumable upload replay,
//! `write_etag` chaining, S3 `202 Accepted` job waiting, active Share-Link
//! Trash-impact holds, and first-class conflict resolution (Ticket #1291 / ADR-0039).

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use sha2::{Digest, Sha256};

use crate::adapter::{ContentStore, LocalContentStore};
use crate::content::{Clock, SystemClock};
use crate::error::{DriveError, Result};
use crate::http::{DriveHttpClient, DriveJobStatus, DriveMutationOutcome, UploadCollisionPolicy};
use crate::ignore::is_ignored_path;
use crate::sse::SseEvent;
use crate::storage::{
    ensure_private_dir, AccountStorage, ConflictRecord, OfflineFileRecord, PendingChangeRecord,
    RemoteDriveItem,
};

/// Durable `Pending Changes` operation identifiers.
pub const OP_CREATE_FOLDER: &str = "create_folder";
pub const OP_CREATE_FILE: &str = "create_file";
pub const OP_EDIT: &str = "edit";
pub const OP_RENAME: &str = "rename";
pub const OP_MOVE: &str = "move";
pub const OP_TRASH: &str = "trash";

/// Durable `Pending Changes` lifecycle states.
pub const STATE_QUEUED: &str = "queued";
pub const STATE_IN_PROGRESS: &str = "in_progress";
pub const STATE_WAITING_JOB: &str = "waiting_job";
pub const STATE_CONFLICT: &str = "conflict";
pub const STATE_TRASH_IMPACT_HOLD: &str = "trash_impact_hold";
pub const STATE_FAILED: &str = "failed";

/// Durable conflict reason tags.
pub const CONFLICT_REASON_VERSION: &str = "version_conflict";
pub const CONFLICT_REASON_EDIT_VS_REMOTE_DELETE: &str = "edit_vs_remote_delete";
pub const CONFLICT_REASON_NAME_COLLISION: &str = "name_collision";
pub const CONFLICT_REASON_TRASH_SHARE_LINK_IMPACT: &str = "trash_share_link_impact";

/// Prefix for locally minted temporary item IDs before server creation completes.
pub const LOCAL_TEMP_ID_PREFIX: &str = "local_";

/// Default simple upload threshold matching Outpost server `MaxSimpleUploadBytes` (25 MiB).
pub const DEFAULT_SIMPLE_UPLOAD_MAX_BYTES: u64 = 25 * 1024 * 1024;

/// Default `tus` v1.0 chunk size matching Outpost server `DefaultTUSChunkBytes` (16 MiB).
pub const DEFAULT_TUS_CHUNK_BYTES: usize = 16 * 1024 * 1024;

const DEFAULT_JOB_WAIT_TIMEOUT: Duration = Duration::from_secs(60);
const DEFAULT_MAX_STORAGE_BUSY_RETRIES: usize = 8;
const MAX_TUS_OFFSET_RECOVERY_RETRIES: usize = 4;
const MAX_CONFLICT_COPY_ATTEMPTS: usize = 100;

/// Returns `true` when `item_id` is a locally allocated temporary ID awaiting server creation.
pub fn is_local_temp_id(item_id: &str) -> bool {
    item_id.starts_with(LOCAL_TEMP_ID_PREFIX)
}

/// Configuration for [`OfflineWriteEngine`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReplayConfig {
    /// Files up to this byte size use simple upload (`POST /api/v1/drive/items/upload`);
    /// larger files use `tus` v1.0 resumable chunk uploads (`/api/v1/uploads`).
    pub simple_upload_max_bytes: u64,
    /// Chunk size used for `tus` v1.0 `PATCH` requests.
    pub tus_chunk_bytes: usize,
    /// Include hidden dotfiles/dotfolders when fetching server items (`show_hidden=true`).
    pub show_hidden: bool,
    /// Maximum time to wait for an asynchronous S3 `202 Accepted` job to finish.
    pub job_wait_timeout: Duration,
    /// Maximum retries when an S3 mutation returns `409 storage_job_conflict` while waiting
    /// on an existing Workspace S3 job.
    pub max_storage_busy_retries: usize,
    /// Optional cap on how many `tus` chunks one `replay_next` call uploads before yielding
    /// [`ReplayStepOutcome::PartialUpload`] (primarily used by tests to exercise crash/disconnect
    /// resumption deterministically without sleeps).
    pub max_tus_chunks_per_step: Option<usize>,
}

impl Default for ReplayConfig {
    fn default() -> Self {
        Self {
            simple_upload_max_bytes: DEFAULT_SIMPLE_UPLOAD_MAX_BYTES,
            tus_chunk_bytes: DEFAULT_TUS_CHUNK_BYTES,
            show_hidden: true,
            job_wait_timeout: DEFAULT_JOB_WAIT_TIMEOUT,
            max_storage_busy_retries: DEFAULT_MAX_STORAGE_BUSY_RETRIES,
            max_tus_chunks_per_step: None,
        }
    }
}

/// User-selected conflict resolution strategy (ADR-0039).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConflictResolution {
    /// Keep the User's local version (re-uploading/re-applying with latest server `write_etag`).
    KeepMine,
    /// Keep the server's version (discarding conflicting local changes and restoring server bytes).
    KeepServer,
    /// Restore the server's version at the original path and save the User's local version as
    /// `<name> (Conflict from <device> <YYYY-MM-DD>).<ext>`.
    KeepBoth,
}

/// User-selected confirmation for a Trash operation held due to active `Share Link`s.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrashImpactResolution {
    /// Explicitly confirm moving to Trash and revoking affected `Share Link`s.
    TrashAndRevokeShareLinks,
    /// Cancel the offline Trash operation and keep the item + its `Share Link`s intact.
    KeepFile,
}

/// Outcome of resolving one conflict record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConflictResolutionOutcome {
    ResolvedKeepMine {
        item: Option<RemoteDriveItem>,
    },
    ResolvedKeepServer {
        item: Option<RemoteDriveItem>,
    },
    ResolvedKeepBoth {
        server_item: Option<RemoteDriveItem>,
        conflict_copy: RemoteDriveItem,
    },
    /// Resolving encountered another concurrent server modification; the conflict
    /// record has been refreshed with the latest server version.
    Reconflicted(ConflictRecord),
}

/// Aggregate result of resolving multiple conflicts in bulk.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct BulkConflictResolutionReport {
    pub resolved: Vec<(String, ConflictResolutionOutcome)>,
    pub failed: Vec<(String, String)>,
}

/// Outcome of replaying a single runnable `Pending Change`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReplayStepOutcome {
    Completed {
        op_id: String,
        op: String,
        item_id: Option<String>,
        new_write_etag: Option<String>,
        used_tus: bool,
        waited_job_id: Option<String>,
    },
    /// Identical content (`content_sha256` or byte match) or already-trashed target
    /// resolved cleanly with zero conflict clutter.
    SelfHealed {
        op_id: String,
        item_id: String,
        reason: String,
    },
    /// `tus` upload persisted chunk progress and yielded cleanly (e.g. `max_tus_chunks_per_step`).
    PartialUpload {
        op_id: String,
        tus_upload_id: String,
        offset: u64,
        total_bytes: u64,
    },
    /// Genuine divergence held as a first-class conflict; local version stays live and
    /// independent subtrees remain unblocked.
    HeldConflict {
        op_id: String,
        conflict: ConflictRecord,
    },
    /// Trash operation paused because `POST /api/v1/drive/trash/impact` reported active
    /// `Share Link`s requiring explicit User confirmation.
    HeldTrashImpact {
        op_id: String,
        conflict: ConflictRecord,
    },
    /// No further runnable `Pending Changes` exist (queue is empty or all remaining ops
    /// depend on paused conflicts/holds).
    NoRunnableOps,
}

/// Summary of draining all currently runnable `Pending Changes`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ReplayReport {
    pub completed: Vec<ReplayStepOutcome>,
    pub self_healed: Vec<ReplayStepOutcome>,
    pub partial_uploads: Vec<ReplayStepOutcome>,
    pub conflicts_held: Vec<ConflictRecord>,
    pub trash_impact_held: Vec<ConflictRecord>,
    pub failed: Vec<(String, String)>,
}

/// Durable `Pending Changes` queueing, causal replay, and first-class conflict
/// resolution engine for Outpost Drive.
pub struct OfflineWriteEngine {
    client: DriveHttpClient,
    storage: Arc<AccountStorage>,
    content_store: Arc<dyn ContentStore>,
    local_content: LocalContentStore,
    config: ReplayConfig,
    clock: Arc<dyn Clock>,
}

impl OfflineWriteEngine {
    /// Creates an `OfflineWriteEngine` with the default [`SystemClock`].
    pub fn new(
        client: DriveHttpClient,
        storage: Arc<AccountStorage>,
        content_store: Arc<dyn ContentStore>,
        config: ReplayConfig,
    ) -> Self {
        Self::with_clock(
            client,
            storage,
            content_store,
            config,
            Arc::new(SystemClock),
        )
    }

    /// Creates an `OfflineWriteEngine` with an injectable [`Clock`] for deterministic
    /// timestamps and conflict copy dates (`YYYY-MM-DD`).
    pub fn with_clock(
        client: DriveHttpClient,
        storage: Arc<AccountStorage>,
        content_store: Arc<dyn ContentStore>,
        config: ReplayConfig,
        clock: Arc<dyn Clock>,
    ) -> Self {
        let local_content = LocalContentStore::new(storage.paths().clone());
        Self {
            client,
            storage,
            content_store,
            local_content,
            config,
            clock,
        }
    }

    /// Returns the underlying two-tier storage.
    pub fn storage(&self) -> &Arc<AccountStorage> {
        &self.storage
    }

    /// Returns the active [`ReplayConfig`].
    pub fn config(&self) -> ReplayConfig {
        self.config
    }

    /// Replaces the engine's [`ReplayConfig`] (e.g. updating thresholds after fetching
    /// server capabilities).
    pub fn set_config(&mut self, config: ReplayConfig) {
        self.config = config;
    }

    fn ensure_writable(&self) -> Result<()> {
        let status = self.storage.lock_status()?;
        if status.locked {
            return Err(DriveError::AccountLocked {
                reason: status.reason,
            });
        }
        Ok(())
    }

    /// Queues an offline folder creation durably in `durable.sqlite`, assigning a local
    /// temporary ID (`local_<uuid>`) that dependent child creates/moves can reference
    /// immediately before reconnect.
    pub fn queue_create_folder(
        &self,
        parent_id: Option<&str>,
        name: &str,
    ) -> Result<PendingChangeRecord> {
        self.ensure_writable()?;
        let name = validate_item_name(name)?;
        let parent_id_norm = normalize_optional_id(parent_id);
        let local_path = self.compute_child_path(parent_id_norm.as_deref(), &name)?;
        if is_ignored_path(&local_path) {
            return Err(DriveError::InvalidConfig(format!(
                "path matches built-in Outpost Drive ignore list: {local_path}"
            )));
        }

        let op_id = new_op_id();
        let temp_id = new_local_temp_id();
        let now = self.clock.now_unix_secs();
        let record = PendingChangeRecord {
            id: op_id,
            item_id: Some(temp_id),
            parent_id: parent_id_norm,
            op: OP_CREATE_FOLDER.to_string(),
            name: Some(name),
            local_path: Some(local_path),
            idempotency_key: Some(uuid::Uuid::new_v4().to_string()),
            created_at: now,
            state: STATE_QUEUED.to_string(),
            ..Default::default()
        };
        self.storage.upsert_pending_change(&record)?;
        self.storage
            .get_pending_change(&record.id)?
            .ok_or_else(|| DriveError::StorageDb("inserted pending change vanished".to_string()))
    }

    /// Queues an offline file creation durably in `durable.sqlite` + `staged/`, assigning
    /// a local temporary ID (`local_<uuid>`).
    pub fn queue_create_file(
        &self,
        parent_id: Option<&str>,
        name: &str,
        bytes: &[u8],
    ) -> Result<PendingChangeRecord> {
        self.ensure_writable()?;
        let name = validate_item_name(name)?;
        let parent_id_norm = normalize_optional_id(parent_id);
        let local_path = self.compute_child_path(parent_id_norm.as_deref(), &name)?;
        if is_ignored_path(&local_path) {
            return Err(DriveError::InvalidConfig(format!(
                "path matches built-in Outpost Drive ignore list: {local_path}"
            )));
        }

        let op_id = new_op_id();
        let temp_id = new_local_temp_id();
        let (rel_staged, sha256_hex) = self.stage_payload_bytes(&op_id, bytes)?;
        let now = self.clock.now_unix_secs();
        let record = PendingChangeRecord {
            id: op_id,
            item_id: Some(temp_id),
            parent_id: parent_id_norm,
            op: OP_CREATE_FILE.to_string(),
            payload_path: Some(rel_staged),
            idempotency_key: Some(uuid::Uuid::new_v4().to_string()),
            created_at: now,
            state: STATE_QUEUED.to_string(),
            name: Some(name),
            local_path: Some(local_path),
            local_sha256: Some(sha256_hex),
            local_size_bytes: Some(bytes.len() as u64),
            ..Default::default()
        };
        self.storage.upsert_pending_change(&record)?;
        self.storage
            .get_pending_change(&record.id)?
            .ok_or_else(|| DriveError::StorageDb("inserted pending change vanished".to_string()))
    }

    /// Queues an offline file edit durably in `durable.sqlite` + `staged/`.
    ///
    /// Coalesces consecutive back-to-back unsent edits (or edits directly on an unsent
    /// `create_file` with no intervening rename/move) into a single staged payload while
    /// preserving the original `expected_write_etag` and stable `item_id`.
    pub fn queue_edit_file(&self, item_id: &str, bytes: &[u8]) -> Result<PendingChangeRecord> {
        self.ensure_writable()?;
        let item_id = item_id.trim();
        if item_id.is_empty() {
            return Err(DriveError::InvalidConfig(
                "item_id must not be empty for edit".to_string(),
            ));
        }

        let all_ops = self.storage.list_pending_changes()?;
        let latest_for_item = all_ops
            .iter()
            .rev()
            .find(|op| op.item_id.as_deref() == Some(item_id));

        // Coalesce into an immediately preceding queued create_file or edit on the same item.
        if let Some(prev) = latest_for_item {
            if prev.state == STATE_QUEUED && (prev.op == OP_CREATE_FILE || prev.op == OP_EDIT) {
                let (rel_staged, sha256_hex) = self.stage_payload_bytes(&prev.id, bytes)?;
                let mut updated = prev.clone();
                if let Some(old_rel) = updated.payload_path.as_deref() {
                    if old_rel != rel_staged {
                        let _ = self.remove_durable_rel_file(old_rel);
                    }
                }
                updated.payload_path = Some(rel_staged);
                updated.local_sha256 = Some(sha256_hex);
                updated.local_size_bytes = Some(bytes.len() as u64);
                updated.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
                updated.tus_upload_id = None;
                updated.tus_offset = 0;
                updated.last_error = None;
                self.storage.upsert_pending_change(&updated)?;
                return self
                    .storage
                    .get_pending_change(&updated.id)?
                    .ok_or_else(|| {
                        DriveError::StorageDb("updated pending change vanished".to_string())
                    });
            }
        }

        let ItemContext {
            parent_id,
            name,
            local_path,
            expected_etag,
        } = self.resolve_item_context(item_id, &all_ops)?;
        let op_id = new_op_id();
        let (rel_staged, sha256_hex) = self.stage_payload_bytes(&op_id, bytes)?;
        let now = self.clock.now_unix_secs();
        let record = PendingChangeRecord {
            id: op_id,
            item_id: Some(item_id.to_string()),
            parent_id,
            op: OP_EDIT.to_string(),
            payload_path: Some(rel_staged),
            expected_write_etag: expected_etag,
            idempotency_key: Some(uuid::Uuid::new_v4().to_string()),
            created_at: now,
            state: STATE_QUEUED.to_string(),
            name,
            local_path,
            local_sha256: Some(sha256_hex),
            local_size_bytes: Some(bytes.len() as u64),
            ..Default::default()
        };
        self.storage.upsert_pending_change(&record)?;
        self.storage
            .get_pending_change(&record.id)?
            .ok_or_else(|| DriveError::StorageDb("inserted pending change vanished".to_string()))
    }

    /// Coalesces an atomic editor save (`write temp file -> rename temp onto existing target`)
    /// into an in-place [`OP_EDIT`] on `target_item_id`, preserving `target_item_id`'s stable
    /// server ID, `Share Link`s, and `expected_write_etag` while discarding any queued temp
    /// `create_file` operation.
    pub fn queue_atomic_save(
        &self,
        temp_item_id: Option<&str>,
        target_item_id: &str,
        override_bytes: Option<&[u8]>,
    ) -> Result<PendingChangeRecord> {
        self.ensure_writable()?;
        let mut temp_op_to_drop: Option<PendingChangeRecord> = None;
        let payload_bytes = match override_bytes {
            Some(b) => b.to_vec(),
            None => {
                let tid = temp_item_id.ok_or_else(|| {
                    DriveError::InvalidConfig(
                        "queue_atomic_save requires either temp_item_id or override_bytes"
                            .to_string(),
                    )
                })?;
                let ops = self.storage.list_pending_changes()?;
                let create_op = ops
                    .into_iter()
                    .find(|o| o.item_id.as_deref() == Some(tid) && o.op == OP_CREATE_FILE)
                    .ok_or_else(|| DriveError::ItemNotFound {
                        item_id: tid.to_string(),
                    })?;
                let staged_rel = create_op.payload_path.as_deref().ok_or_else(|| {
                    DriveError::InvalidConfig(format!(
                        "temp create_file op {} has no staged payload",
                        create_op.id
                    ))
                })?;
                let bytes = self.read_durable_rel_file(staged_rel)?;
                temp_op_to_drop = Some(create_op);
                bytes
            }
        };

        if temp_op_to_drop.is_none() {
            if let Some(tid) = temp_item_id {
                let ops = self.storage.list_pending_changes()?;
                temp_op_to_drop = ops
                    .into_iter()
                    .find(|o| o.item_id.as_deref() == Some(tid) && o.op == OP_CREATE_FILE);
            }
        }

        let edit_record = self.queue_edit_file(target_item_id, &payload_bytes)?;
        if let Some(temp_op) = temp_op_to_drop {
            if let Some(rel) = temp_op.payload_path.as_deref() {
                let _ = self.remove_durable_rel_file(rel);
            }
            let _ = self.storage.delete_pending_change(&temp_op.id)?;
        }
        Ok(edit_record)
    }

    /// Queues an offline rename durably in `durable.sqlite`.
    ///
    /// Automatically detects desktop editor atomic temp-write + rename patterns:
    /// if `item_id` is a queued local `create_file` (`local_...`) being renamed onto an
    /// existing file with `new_name` in the same parent folder, this transparently coalesces
    /// the temp create + rename into an in-place [`OP_EDIT`] on the existing file, preserving
    /// its stable `item_id` and active `Share Link`s!
    pub fn queue_rename(&self, item_id: &str, new_name: &str) -> Result<PendingChangeRecord> {
        self.ensure_writable()?;
        let item_id = item_id.trim();
        let new_name = validate_item_name(new_name)?;
        let all_ops = self.storage.list_pending_changes()?;

        // Detect atomic temp-write + rename onto an existing sibling file.
        if is_local_temp_id(item_id) {
            if let Some(temp_create) = all_ops
                .iter()
                .find(|op| op.item_id.as_deref() == Some(item_id) && op.op == OP_CREATE_FILE)
            {
                let has_later_ops = all_ops
                    .iter()
                    .any(|op| op.item_id.as_deref() == Some(item_id) && op.id != temp_create.id);
                if !has_later_ops {
                    if let Some(existing_target_id) = self.find_existing_file_in_parent(
                        temp_create.parent_id.as_deref(),
                        &new_name,
                        Some(item_id),
                        &all_ops,
                    )? {
                        return self.queue_atomic_save(Some(item_id), &existing_target_id, None);
                    }
                }
            }
        }

        let ItemContext {
            parent_id,
            expected_etag,
            ..
        } = self.resolve_item_context(item_id, &all_ops)?;
        let new_local_path = self.compute_child_path(parent_id.as_deref(), &new_name)?;
        if is_ignored_path(&new_local_path) {
            return Err(DriveError::InvalidConfig(format!(
                "renamed path matches built-in Outpost Drive ignore list: {new_local_path}"
            )));
        }

        let is_folder = self.is_item_folder(item_id, &all_ops)?;
        let op_id = new_op_id();
        let now = self.clock.now_unix_secs();
        let record = PendingChangeRecord {
            id: op_id,
            item_id: Some(item_id.to_string()),
            parent_id,
            op: OP_RENAME.to_string(),
            expected_write_etag: if is_folder { None } else { expected_etag },
            idempotency_key: Some(uuid::Uuid::new_v4().to_string()),
            created_at: now,
            state: STATE_QUEUED.to_string(),
            name: Some(new_name),
            local_path: Some(new_local_path),
            ..Default::default()
        };
        self.storage.upsert_pending_change(&record)?;
        self.storage
            .get_pending_change(&record.id)?
            .ok_or_else(|| DriveError::StorageDb("inserted pending change vanished".to_string()))
    }

    /// Queues an offline move (`POST /api/v1/drive/items/transfer`, `operation: "move"`)
    /// durably in `durable.sqlite`.
    pub fn queue_move(
        &self,
        item_id: &str,
        destination_parent_id: Option<&str>,
    ) -> Result<PendingChangeRecord> {
        self.ensure_writable()?;
        let item_id = item_id.trim();
        let dest_norm = normalize_optional_id(destination_parent_id);
        let all_ops = self.storage.list_pending_changes()?;
        let ItemContext {
            parent_id: old_parent_id,
            name,
            expected_etag,
            ..
        } = self.resolve_item_context(item_id, &all_ops)?;
        let new_local_path = match name.as_deref() {
            Some(n) => Some(self.compute_child_path(dest_norm.as_deref(), n)?),
            None => None,
        };
        if let Some(lp) = new_local_path.as_deref() {
            if is_ignored_path(lp) {
                return Err(DriveError::InvalidConfig(format!(
                    "destination path matches built-in Outpost Drive ignore list: {lp}"
                )));
            }
        }
        let is_folder = self.is_item_folder(item_id, &all_ops)?;
        let op_id = new_op_id();
        let now = self.clock.now_unix_secs();
        let record = PendingChangeRecord {
            id: op_id,
            item_id: Some(item_id.to_string()),
            parent_id: old_parent_id,
            destination_parent_id: dest_norm,
            op: OP_MOVE.to_string(),
            expected_write_etag: if is_folder { None } else { expected_etag },
            idempotency_key: Some(uuid::Uuid::new_v4().to_string()),
            created_at: now,
            state: STATE_QUEUED.to_string(),
            name,
            local_path: new_local_path,
            ..Default::default()
        };
        self.storage.upsert_pending_change(&record)?;
        self.storage
            .get_pending_change(&record.id)?
            .ok_or_else(|| DriveError::StorageDb("inserted pending change vanished".to_string()))
    }

    /// Queues an offline Trash-only delete (`POST /api/v1/drive/trash` — NEVER permanent
    /// Trash purge) durably in `durable.sqlite`.
    ///
    /// If `item_id` was created offline (`local_...`) and has never been uploaded to the
    /// server, cancels its unsent local creation ops cleanly and returns `Ok(None)`.
    pub fn queue_trash(&self, item_id: &str) -> Result<Option<PendingChangeRecord>> {
        self.ensure_writable()?;
        let item_id = item_id.trim();
        let all_ops = self.storage.list_pending_changes()?;

        if is_local_temp_id(item_id) && self.storage.resolve_temp_id(item_id)?.is_none() {
            for op in &all_ops {
                if op.item_id.as_deref() == Some(item_id) {
                    if let Some(rel) = op.payload_path.as_deref() {
                        let _ = self.remove_durable_rel_file(rel);
                    }
                    let _ = self.storage.delete_pending_change(&op.id)?;
                }
            }
            return Ok(None);
        }

        let ItemContext {
            parent_id,
            name,
            local_path,
            expected_etag,
        } = self.resolve_item_context(item_id, &all_ops)?;
        let is_folder = self.is_item_folder(item_id, &all_ops)?;
        let op_id = new_op_id();
        let now = self.clock.now_unix_secs();
        let record = PendingChangeRecord {
            id: op_id,
            item_id: Some(item_id.to_string()),
            parent_id,
            op: OP_TRASH.to_string(),
            expected_write_etag: if is_folder { None } else { expected_etag },
            idempotency_key: Some(uuid::Uuid::new_v4().to_string()),
            created_at: now,
            state: STATE_QUEUED.to_string(),
            name,
            local_path,
            trash_impact_confirmed: false,
            ..Default::default()
        };
        self.storage.upsert_pending_change(&record)?;
        let stored = self
            .storage
            .get_pending_change(&record.id)?
            .ok_or_else(|| DriveError::StorageDb("inserted pending change vanished".to_string()))?;
        Ok(Some(stored))
    }

    /// Returns the next causally runnable `PendingChangeRecord` without blocking
    /// independent subtrees behind a paused conflict, Trash-impact hold, or failed item.
    pub fn next_runnable_op(&self) -> Result<Option<PendingChangeRecord>> {
        let ops = self.storage.list_pending_changes()?;
        let conflicts = self.storage.list_conflicts()?;
        let remote_items = self.storage.list_remote_items()?;
        Ok(select_next_runnable_op(&ops, &conflicts, &remote_items))
    }

    /// Replays the next causally runnable `Pending Change` against Outpost.
    pub async fn replay_next(&self, access_token: &str) -> Result<ReplayStepOutcome> {
        self.ensure_writable()?;
        let Some(op) = self.next_runnable_op()? else {
            return Ok(ReplayStepOutcome::NoRunnableOps);
        };
        self.execute_single_op(access_token, op).await
    }

    /// Drains all currently runnable `Pending Changes` in causal dependency order.
    ///
    /// When an item hits a conflict, Trash-impact hold, or per-item error, only that
    /// item and its causal dependents pause; independent subtrees continue replaying
    /// to completion.
    pub async fn replay_all(&self, access_token: &str) -> Result<ReplayReport> {
        self.ensure_writable()?;
        let mut report = ReplayReport::default();

        loop {
            let Some(op) = self.next_runnable_op()? else {
                break;
            };
            let op_id = op.id.clone();
            match self.execute_single_op(access_token, op).await {
                Ok(step @ ReplayStepOutcome::Completed { .. }) => {
                    report.completed.push(step);
                }
                Ok(step @ ReplayStepOutcome::SelfHealed { .. }) => {
                    report.self_healed.push(step);
                }
                Ok(step @ ReplayStepOutcome::PartialUpload { .. }) => {
                    report.partial_uploads.push(step);
                    break;
                }
                Ok(ReplayStepOutcome::HeldConflict { conflict, .. }) => {
                    report.conflicts_held.push(conflict);
                }
                Ok(ReplayStepOutcome::HeldTrashImpact { conflict, .. }) => {
                    report.trash_impact_held.push(conflict);
                }
                Ok(ReplayStepOutcome::NoRunnableOps) => break,
                Err(err) => {
                    if err.is_protocol_too_old() || matches!(err, DriveError::AccountLocked { .. })
                    {
                        return Err(err);
                    }
                    // Mark this op failed so independent subtrees are not starved in this pass.
                    if let Some(mut failed_op) = self.storage.get_pending_change(&op_id)? {
                        failed_op.state = STATE_FAILED.to_string();
                        failed_op.last_error = Some(err.to_string());
                        let _ = self.storage.upsert_pending_change(&failed_op);
                    }
                    report.failed.push((op_id, err.to_string()));
                }
            }
        }

        Ok(report)
    }

    /// Lists all durable unresolved conflicts (including active Share-Link Trash-impact holds).
    pub fn list_conflicts(&self) -> Result<Vec<ConflictRecord>> {
        self.storage.list_conflicts()
    }

    /// Reads the read-only server version bytes held in `conflicts/` for `conflict_id`.
    pub fn read_conflict_server_bytes(&self, conflict_id: &str) -> Result<Option<Vec<u8>>> {
        let conflict = self.storage.get_conflict(conflict_id)?.ok_or_else(|| {
            DriveError::ConflictNotFound {
                conflict_id: conflict_id.to_string(),
            }
        })?;
        match conflict.server_copy_path.as_deref() {
            Some(rel) => Ok(Some(self.read_durable_rel_file(rel)?)),
            None => Ok(None),
        }
    }

    /// Resolves a Trash operation held by `POST /api/v1/drive/trash/impact` due to active
    /// `Share Link`s: either **Move to Trash & revoke Share Links** or **Keep file**.
    pub async fn resolve_trash_impact(
        &self,
        access_token: &str,
        conflict_id: &str,
        resolution: TrashImpactResolution,
    ) -> Result<ReplayStepOutcome> {
        self.ensure_writable()?;
        let conflict = self.storage.get_conflict(conflict_id)?.ok_or_else(|| {
            DriveError::ConflictNotFound {
                conflict_id: conflict_id.to_string(),
            }
        })?;
        if conflict.reason != CONFLICT_REASON_TRASH_SHARE_LINK_IMPACT {
            return Err(DriveError::InvalidConfig(format!(
                "conflict {conflict_id} is not a Trash Share-Link impact hold (reason={})",
                conflict.reason
            )));
        }

        let op_id = conflict.pending_change_id.clone().ok_or_else(|| {
            DriveError::StorageDb(format!(
                "trash impact conflict {conflict_id} missing pending_change_id"
            ))
        })?;
        let mut op =
            self.storage
                .get_pending_change(&op_id)?
                .ok_or_else(|| DriveError::ItemNotFound {
                    item_id: op_id.clone(),
                })?;

        match resolution {
            TrashImpactResolution::KeepFile => {
                self.storage.delete_conflict(conflict_id)?;
                self.storage.delete_pending_change(&op.id)?;
                Ok(ReplayStepOutcome::SelfHealed {
                    op_id: op.id,
                    item_id: conflict.item_id,
                    reason: "kept_file_with_active_share_links".to_string(),
                })
            }
            TrashImpactResolution::TrashAndRevokeShareLinks => {
                op.trash_impact_confirmed = true;
                op.state = STATE_QUEUED.to_string();
                op.conflict_id = None;
                op.last_error = None;
                self.storage.upsert_pending_change(&op)?;
                self.storage.delete_conflict(conflict_id)?;
                self.execute_single_op(access_token, op).await
            }
        }
    }

    /// Resolves a single version, edit-vs-remote-delete, or name-collision conflict
    /// with **Keep mine**, **Keep the server's**, or **Keep both**.
    pub async fn resolve_conflict(
        &self,
        access_token: &str,
        conflict_id: &str,
        resolution: ConflictResolution,
    ) -> Result<ConflictResolutionOutcome> {
        self.ensure_writable()?;
        let conflict = self.storage.get_conflict(conflict_id)?.ok_or_else(|| {
            DriveError::ConflictNotFound {
                conflict_id: conflict_id.to_string(),
            }
        })?;
        if conflict.reason == CONFLICT_REASON_TRASH_SHARE_LINK_IMPACT {
            return Err(DriveError::InvalidConfig(format!(
                "conflict {conflict_id} is a Trash Share-Link impact hold; use resolve_trash_impact"
            )));
        }

        let op = match conflict.pending_change_id.as_deref() {
            Some(op_id) => self.storage.get_pending_change(op_id)?,
            None => None,
        };

        match resolution {
            ConflictResolution::KeepMine => {
                self.resolve_keep_mine(access_token, &conflict, op).await
            }
            ConflictResolution::KeepServer => {
                self.resolve_keep_server(access_token, &conflict, op).await
            }
            ConflictResolution::KeepBoth => {
                self.resolve_keep_both(access_token, &conflict, op).await
            }
        }
    }

    /// Resolves multiple conflicts in bulk using `resolution` without aborting remaining
    /// conflicts if one individual conflict fails.
    pub async fn resolve_conflicts_bulk(
        &self,
        access_token: &str,
        conflict_ids: &[String],
        resolution: ConflictResolution,
    ) -> Result<BulkConflictResolutionReport> {
        self.ensure_writable()?;
        let mut report = BulkConflictResolutionReport::default();
        for cid in conflict_ids {
            match self.resolve_conflict(access_token, cid, resolution).await {
                Ok(outcome) => report.resolved.push((cid.clone(), outcome)),
                Err(err) => {
                    if err.is_protocol_too_old() || matches!(err, DriveError::AccountLocked { .. })
                    {
                        return Err(err);
                    }
                    report.failed.push((cid.clone(), err.to_string()));
                }
            }
        }
        Ok(report)
    }

    async fn execute_single_op(
        &self,
        access_token: &str,
        mut op: PendingChangeRecord,
    ) -> Result<ReplayStepOutcome> {
        // Resume an already-accepted S3 job if the client restarted mid-wait!
        if let Some(job_id) = op.active_job_id.clone() {
            return self.resume_waiting_s3_job(access_token, op, job_id).await;
        }

        op.state = STATE_IN_PROGRESS.to_string();
        op.last_error = None;
        self.storage.upsert_pending_change(&op)?;

        match op.op.as_str() {
            OP_CREATE_FOLDER => self.replay_create_folder(access_token, op).await,
            OP_CREATE_FILE => self.replay_create_file(access_token, op).await,
            OP_EDIT => self.replay_edit_file(access_token, op).await,
            OP_RENAME => self.replay_rename(access_token, op).await,
            OP_MOVE => self.replay_move(access_token, op).await,
            OP_TRASH => self.replay_trash(access_token, op).await,
            other => Err(DriveError::InvalidConfig(format!(
                "unsupported pending change operation: {other:?}"
            ))),
        }
    }

    async fn replay_create_folder(
        &self,
        access_token: &str,
        op: PendingChangeRecord,
    ) -> Result<ReplayStepOutcome> {
        let name = op.name.as_deref().ok_or_else(|| {
            DriveError::InvalidConfig(format!("create_folder op {} missing name", op.id))
        })?;
        let temp_id = op.item_id.clone();

        match self
            .client
            .create_drive_folder_typed(
                access_token,
                name,
                op.parent_id.as_deref(),
                true,
                op.idempotency_key.as_deref(),
            )
            .await
        {
            Ok(folder) => {
                self.storage.upsert_remote_item(&folder, None)?;
                let temp_pair = temp_id
                    .as_deref()
                    .filter(|id| is_local_temp_id(id))
                    .map(|tid| (tid, folder.id.as_str()));
                self.storage.complete_pending_change_and_chain(
                    &op.id,
                    temp_pair,
                    Some(&folder.id),
                    None,
                    None,
                )?;
                Ok(ReplayStepOutcome::Completed {
                    op_id: op.id,
                    op: op.op,
                    item_id: Some(folder.id),
                    new_write_etag: folder.write_etag,
                    used_tus: false,
                    waited_job_id: None,
                })
            }
            Err(DriveError::NameConflict { message, .. }) => {
                let conflict = self
                    .hold_name_collision_conflict(access_token, op, None, &message)
                    .await?;
                Ok(ReplayStepOutcome::HeldConflict {
                    op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                    conflict,
                })
            }
            Err(err) => Err(err),
        }
    }

    async fn replay_create_file(
        &self,
        access_token: &str,
        op: PendingChangeRecord,
    ) -> Result<ReplayStepOutcome> {
        let name = op.name.clone().ok_or_else(|| {
            DriveError::InvalidConfig(format!("create_file op {} missing name", op.id))
        })?;
        let staged_rel = op.payload_path.clone().ok_or_else(|| {
            DriveError::InvalidConfig(format!("create_file op {} missing payload_path", op.id))
        })?;
        let staged_abs = self
            .storage
            .paths()
            .resolve_durable_relative_path(&staged_rel)?;
        let file_size = fs::metadata(&staged_abs)
            .map_err(|source| DriveError::Io {
                path: staged_abs.clone(),
                source,
            })?
            .len();

        let upload_res = self
            .upload_staged_file(
                access_token,
                &op,
                op.parent_id.as_deref(),
                &name,
                &staged_abs,
                file_size,
                UploadCollisionPolicy::FailIfExists,
                None,
            )
            .await;

        match upload_res {
            Ok(UploadExecution::Partial {
                tus_upload_id,
                offset,
                total_bytes,
            }) => Ok(ReplayStepOutcome::PartialUpload {
                op_id: op.id,
                tus_upload_id,
                offset,
                total_bytes,
            }),
            Ok(UploadExecution::Committed { item, used_tus }) => {
                let new_etag = item.write_etag.clone();
                self.storage.upsert_remote_item(&item, None)?;
                let temp_pair = op
                    .item_id
                    .as_deref()
                    .filter(|id| is_local_temp_id(id))
                    .map(|tid| (tid, item.id.as_str()));
                self.storage.complete_pending_change_and_chain(
                    &op.id,
                    temp_pair,
                    Some(&item.id),
                    None,
                    new_etag.as_deref(),
                )?;
                self.sync_offline_copy_after_upload(&item, &staged_abs)?;
                let _ = self.remove_durable_rel_file(&staged_rel);
                Ok(ReplayStepOutcome::Completed {
                    op_id: op.id,
                    op: op.op,
                    item_id: Some(item.id),
                    new_write_etag: new_etag,
                    used_tus,
                    waited_job_id: None,
                })
            }
            Err(DriveError::NameConflict { message, .. }) => {
                // Reconnect name collision on create_file: check if identical to existing file!
                self.handle_create_name_collision(access_token, op, &staged_abs, &message)
                    .await
            }
            Err(err) => Err(err),
        }
    }

    async fn replay_edit_file(
        &self,
        access_token: &str,
        op: PendingChangeRecord,
    ) -> Result<ReplayStepOutcome> {
        let item_id = op.item_id.clone().ok_or_else(|| {
            DriveError::InvalidConfig(format!("edit op {} missing item_id", op.id))
        })?;
        let staged_rel = op.payload_path.clone().ok_or_else(|| {
            DriveError::InvalidConfig(format!("edit op {} missing payload_path", op.id))
        })?;
        let staged_abs = self
            .storage
            .paths()
            .resolve_durable_relative_path(&staged_rel)?;
        let file_size = fs::metadata(&staged_abs)
            .map_err(|source| DriveError::Io {
                path: staged_abs.clone(),
                source,
            })?
            .len();

        // Resolve current parent_id and name from cache (updated by any prior rename/move step!)
        // falling back to op's stored parent_id/name.
        let cached = self.storage.get_remote_item(&item_id)?;
        let parent_id = cached
            .as_ref()
            .map(|r| normalize_optional_id(Some(r.parent_id.as_str())))
            .unwrap_or_else(|| op.parent_id.clone());
        let name = cached
            .as_ref()
            .map(|r| r.name.clone())
            .or_else(|| op.name.clone())
            .ok_or_else(|| {
                DriveError::InvalidConfig(format!("edit op {} cannot resolve filename", op.id))
            })?;

        let expected_etag = op
            .expected_write_etag
            .clone()
            .or_else(|| cached.as_ref().and_then(|r| r.write_etag.clone()));

        let collision = if expected_etag.is_some() {
            UploadCollisionPolicy::Replace
        } else {
            UploadCollisionPolicy::FailIfExists
        };

        let upload_res = self
            .upload_staged_file(
                access_token,
                &op,
                parent_id.as_deref(),
                &name,
                &staged_abs,
                file_size,
                collision,
                expected_etag.as_deref(),
            )
            .await;

        match upload_res {
            Ok(UploadExecution::Partial {
                tus_upload_id,
                offset,
                total_bytes,
            }) => Ok(ReplayStepOutcome::PartialUpload {
                op_id: op.id,
                tus_upload_id,
                offset,
                total_bytes,
            }),
            Ok(UploadExecution::Committed { item, used_tus }) => {
                let new_etag = item.write_etag.clone();
                self.storage.upsert_remote_item(&item, None)?;
                self.content_store.on_remote_item_updated(&item)?;
                self.storage.complete_pending_change_and_chain(
                    &op.id,
                    None,
                    Some(&item.id),
                    expected_etag.as_deref(),
                    new_etag.as_deref(),
                )?;
                self.sync_offline_copy_after_upload(&item, &staged_abs)?;
                let _ = self.remove_durable_rel_file(&staged_rel);
                Ok(ReplayStepOutcome::Completed {
                    op_id: op.id,
                    op: op.op,
                    item_id: Some(item.id),
                    new_write_etag: new_etag,
                    used_tus,
                    waited_job_id: None,
                })
            }
            Err(DriveError::VersionConflict { message, .. })
            | Err(DriveError::NameConflict { message, .. }) => {
                self.handle_edit_version_conflict(
                    access_token,
                    op,
                    &item_id,
                    expected_etag.as_deref(),
                    &staged_abs,
                    &message,
                )
                .await
            }
            Err(DriveError::ItemNotFound { .. }) => {
                let conflict = self
                    .hold_edit_vs_remote_delete_conflict(op, &item_id, parent_id, Some(name))
                    .await?;
                Ok(ReplayStepOutcome::HeldConflict {
                    op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                    conflict,
                })
            }
            Err(err) => Err(err),
        }
    }

    async fn replay_rename(
        &self,
        access_token: &str,
        mut op: PendingChangeRecord,
    ) -> Result<ReplayStepOutcome> {
        let item_id = op.item_id.clone().ok_or_else(|| {
            DriveError::InvalidConfig(format!("rename op {} missing item_id", op.id))
        })?;
        let new_name = op.name.clone().ok_or_else(|| {
            DriveError::InvalidConfig(format!("rename op {} missing name", op.id))
        })?;

        for _attempt in 0..=self.config.max_storage_busy_retries {
            match self
                .client
                .rename_drive_item(
                    access_token,
                    &item_id,
                    &new_name,
                    op.expected_write_etag.as_deref(),
                    op.idempotency_key.as_deref(),
                )
                .await
            {
                Ok(DriveMutationOutcome::Immediate(item)) => {
                    let new_etag = item.write_etag.clone();
                    self.storage.upsert_remote_item(&item, None)?;
                    self.storage.complete_pending_change_and_chain(
                        &op.id,
                        None,
                        Some(&item.id),
                        op.expected_write_etag.as_deref(),
                        new_etag.as_deref(),
                    )?;
                    return Ok(ReplayStepOutcome::Completed {
                        op_id: op.id,
                        op: op.op,
                        item_id: Some(item.id),
                        new_write_etag: new_etag,
                        used_tus: false,
                        waited_job_id: None,
                    });
                }
                Ok(DriveMutationOutcome::AcceptedJob { job_id }) => {
                    op.active_job_id = Some(job_id.clone());
                    op.state = STATE_WAITING_JOB.to_string();
                    self.storage.upsert_pending_change(&op)?;
                    return self.resume_waiting_s3_job(access_token, op, job_id).await;
                }
                Err(DriveError::StorageBusy { .. }) => {
                    self.wait_for_any_active_drive_job(access_token).await?;
                }
                Err(DriveError::VersionConflict { message, .. }) => {
                    let conflict = self
                        .hold_metadata_version_conflict(access_token, op, &item_id, &message)
                        .await?;
                    return Ok(ReplayStepOutcome::HeldConflict {
                        op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                        conflict,
                    });
                }
                Err(DriveError::NameConflict { message, .. }) => {
                    let conflict = self
                        .hold_name_collision_conflict(access_token, op, Some(&item_id), &message)
                        .await?;
                    return Ok(ReplayStepOutcome::HeldConflict {
                        op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                        conflict,
                    });
                }
                Err(DriveError::ItemNotFound { .. }) => {
                    let conflict = self
                        .hold_edit_vs_remote_delete_conflict(
                            op.clone(),
                            &item_id,
                            op.parent_id.clone(),
                            op.name.clone(),
                        )
                        .await?;
                    return Ok(ReplayStepOutcome::HeldConflict {
                        op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                        conflict,
                    });
                }
                Err(err) => return Err(err),
            }
        }

        Err(DriveError::StorageBusy {
            message: format!(
                "S3 storage remained busy after {} waits while renaming {item_id}",
                self.config.max_storage_busy_retries
            ),
        })
    }

    async fn replay_move(
        &self,
        access_token: &str,
        mut op: PendingChangeRecord,
    ) -> Result<ReplayStepOutcome> {
        let item_id = op.item_id.clone().ok_or_else(|| {
            DriveError::InvalidConfig(format!("move op {} missing item_id", op.id))
        })?;
        let mut expected = BTreeMap::new();
        if let Some(etag) = op.expected_write_etag.as_deref().filter(|s| !s.is_empty()) {
            expected.insert(item_id.clone(), etag.to_string());
        }

        for _attempt in 0..=self.config.max_storage_busy_retries {
            match self
                .client
                .move_drive_items(
                    access_token,
                    op.destination_parent_id.as_deref(),
                    std::slice::from_ref(&item_id),
                    &expected,
                    op.idempotency_key.as_deref(),
                )
                .await
            {
                Ok(DriveMutationOutcome::Immediate(resp)) => {
                    let moved = resp
                        .items
                        .into_iter()
                        .find(|i| i.id == item_id)
                        .or_else(|| self.storage.get_remote_item(&item_id).ok().flatten());
                    let new_etag = moved.as_ref().and_then(|i| i.write_etag.clone());
                    if let Some(item) = &moved {
                        self.storage.upsert_remote_item(item, None)?;
                    }
                    self.storage.complete_pending_change_and_chain(
                        &op.id,
                        None,
                        Some(&item_id),
                        op.expected_write_etag.as_deref(),
                        new_etag.as_deref(),
                    )?;
                    return Ok(ReplayStepOutcome::Completed {
                        op_id: op.id,
                        op: op.op,
                        item_id: Some(item_id),
                        new_write_etag: new_etag,
                        used_tus: false,
                        waited_job_id: None,
                    });
                }
                Ok(DriveMutationOutcome::AcceptedJob { job_id }) => {
                    op.active_job_id = Some(job_id.clone());
                    op.state = STATE_WAITING_JOB.to_string();
                    self.storage.upsert_pending_change(&op)?;
                    return self.resume_waiting_s3_job(access_token, op, job_id).await;
                }
                Err(DriveError::StorageBusy { .. }) => {
                    self.wait_for_any_active_drive_job(access_token).await?;
                }
                Err(DriveError::VersionConflict { message, .. }) => {
                    let conflict = self
                        .hold_metadata_version_conflict(access_token, op, &item_id, &message)
                        .await?;
                    return Ok(ReplayStepOutcome::HeldConflict {
                        op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                        conflict,
                    });
                }
                Err(DriveError::NameConflict { message, .. }) => {
                    let conflict = self
                        .hold_name_collision_conflict(access_token, op, Some(&item_id), &message)
                        .await?;
                    return Ok(ReplayStepOutcome::HeldConflict {
                        op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                        conflict,
                    });
                }
                Err(DriveError::ItemNotFound { .. }) => {
                    let conflict = self
                        .hold_edit_vs_remote_delete_conflict(
                            op.clone(),
                            &item_id,
                            op.parent_id.clone(),
                            op.name.clone(),
                        )
                        .await?;
                    return Ok(ReplayStepOutcome::HeldConflict {
                        op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                        conflict,
                    });
                }
                Err(err) => return Err(err),
            }
        }

        Err(DriveError::StorageBusy {
            message: format!(
                "S3 storage remained busy after {} waits while moving {item_id}",
                self.config.max_storage_busy_retries
            ),
        })
    }

    async fn replay_trash(
        &self,
        access_token: &str,
        mut op: PendingChangeRecord,
    ) -> Result<ReplayStepOutcome> {
        let item_id = op.item_id.clone().ok_or_else(|| {
            DriveError::InvalidConfig(format!("trash op {} missing item_id", op.id))
        })?;

        // Mandatory preflight check: NEVER silently revoke active Share Links on reconnect!
        if !op.trash_impact_confirmed {
            match self
                .client
                .get_trash_impact(access_token, std::slice::from_ref(&item_id))
                .await
            {
                Ok(impact) if impact.active_share_count > 0 => {
                    let now = self.clock.now_unix_secs();
                    let local_path = op
                        .local_path
                        .clone()
                        .or_else(|| {
                            self.storage
                                .get_remote_item(&item_id)
                                .ok()
                                .flatten()
                                .map(|i| i.path)
                        })
                        .unwrap_or_else(|| item_id.clone());
                    let conflict_id = new_conflict_id();
                    let conflict = ConflictRecord {
                        id: conflict_id.clone(),
                        item_id: item_id.clone(),
                        local_path,
                        server_copy_path: None,
                        local_modified_at: Some(op.created_at),
                        server_modified_at: None,
                        server_write_etag: op.expected_write_etag.clone(),
                        server_content_sha256: None,
                        server_device_name: None,
                        server_source: None,
                        reason: CONFLICT_REASON_TRASH_SHARE_LINK_IMPACT.to_string(),
                        created_at: now,
                        pending_change_id: Some(op.id.clone()),
                        local_copy_path: None,
                        local_sha256: None,
                        active_share_count: impact.active_share_count,
                        affected_item_count: impact.affected_item_count,
                        server_name: op.name.clone(),
                        server_parent_id: op.parent_id.clone(),
                    };
                    self.storage.upsert_conflict(&conflict)?;
                    op.state = STATE_TRASH_IMPACT_HOLD.to_string();
                    op.conflict_id = Some(conflict_id);
                    op.last_error = Some(format!(
                        "{} active Share Link(s) across {} item(s) require explicit confirmation before moving to Trash",
                        impact.active_share_count, impact.affected_item_count
                    ));
                    self.storage.upsert_pending_change(&op)?;
                    return Ok(ReplayStepOutcome::HeldTrashImpact {
                        op_id: op.id,
                        conflict,
                    });
                }
                Ok(_) => {}
                Err(DriveError::ItemNotFound { .. }) => {
                    // Already removed/trashed remotely -> self-heal cleanly.
                    self.content_store.on_remote_item_removed(&item_id)?;
                    let _ = self.storage.delete_remote_item(&item_id, None);
                    self.storage
                        .complete_pending_change_and_chain(&op.id, None, None, None, None)?;
                    return Ok(ReplayStepOutcome::SelfHealed {
                        op_id: op.id,
                        item_id,
                        reason: "already_removed_remotely".to_string(),
                    });
                }
                Err(err) => return Err(err),
            }
        }

        let mut expected = BTreeMap::new();
        if let Some(etag) = op.expected_write_etag.as_deref().filter(|s| !s.is_empty()) {
            expected.insert(item_id.clone(), etag.to_string());
        }

        for _attempt in 0..=self.config.max_storage_busy_retries {
            match self
                .client
                .trash_drive_items(
                    access_token,
                    std::slice::from_ref(&item_id),
                    &expected,
                    op.idempotency_key.as_deref(),
                )
                .await
            {
                Ok(DriveMutationOutcome::Immediate(())) => {
                    self.content_store.on_remote_item_removed(&item_id)?;
                    let _ = self.storage.delete_remote_item(&item_id, None);
                    self.storage
                        .complete_pending_change_and_chain(&op.id, None, None, None, None)?;
                    return Ok(ReplayStepOutcome::Completed {
                        op_id: op.id,
                        op: op.op,
                        item_id: Some(item_id),
                        new_write_etag: None,
                        used_tus: false,
                        waited_job_id: None,
                    });
                }
                Ok(DriveMutationOutcome::AcceptedJob { job_id }) => {
                    op.active_job_id = Some(job_id.clone());
                    op.state = STATE_WAITING_JOB.to_string();
                    self.storage.upsert_pending_change(&op)?;
                    return self.resume_waiting_s3_job(access_token, op, job_id).await;
                }
                Err(DriveError::StorageBusy { .. }) => {
                    self.wait_for_any_active_drive_job(access_token).await?;
                }
                Err(DriveError::ItemNotFound { .. }) => {
                    self.content_store.on_remote_item_removed(&item_id)?;
                    let _ = self.storage.delete_remote_item(&item_id, None);
                    self.storage
                        .complete_pending_change_and_chain(&op.id, None, None, None, None)?;
                    return Ok(ReplayStepOutcome::SelfHealed {
                        op_id: op.id,
                        item_id,
                        reason: "already_removed_remotely".to_string(),
                    });
                }
                Err(DriveError::VersionConflict { message, .. }) => {
                    let conflict = self
                        .hold_metadata_version_conflict(access_token, op, &item_id, &message)
                        .await?;
                    return Ok(ReplayStepOutcome::HeldConflict {
                        op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                        conflict,
                    });
                }
                Err(err) => return Err(err),
            }
        }

        Err(DriveError::StorageBusy {
            message: format!(
                "S3 storage remained busy after {} waits while trashing {item_id}",
                self.config.max_storage_busy_retries
            ),
        })
    }

    async fn resume_waiting_s3_job(
        &self,
        access_token: &str,
        mut op: PendingChangeRecord,
        job_id: String,
    ) -> Result<ReplayStepOutcome> {
        let job = self.wait_for_drive_job(access_token, &job_id).await?;
        let item_id = op.item_id.clone().ok_or_else(|| {
            DriveError::InvalidConfig(format!("waiting op {} missing item_id", op.id))
        })?;

        if !job.is_succeeded() {
            op.active_job_id = None;
            let err_text = job.last_error.clone().unwrap_or_default();
            if err_text.to_ascii_lowercase().contains("changed")
                || err_text.to_ascii_lowercase().contains("version")
            {
                let conflict = self
                    .hold_metadata_version_conflict(access_token, op, &item_id, &err_text)
                    .await?;
                return Ok(ReplayStepOutcome::HeldConflict {
                    op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                    conflict,
                });
            }
            op.state = STATE_FAILED.to_string();
            op.last_error = Some(format!("job {} {}: {}", job.id, job.status, err_text));
            self.storage.upsert_pending_change(&op)?;
            return Err(DriveError::DriveJobFailed {
                job_id: job.id,
                status: job.status,
                last_error: job.last_error,
            });
        }

        match op.op.as_str() {
            OP_TRASH => {
                self.content_store.on_remote_item_removed(&item_id)?;
                let _ = self.storage.delete_remote_item(&item_id, None);
                self.storage
                    .complete_pending_change_and_chain(&op.id, None, None, None, None)?;
                Ok(ReplayStepOutcome::Completed {
                    op_id: op.id,
                    op: op.op,
                    item_id: Some(item_id),
                    new_write_etag: None,
                    used_tus: false,
                    waited_job_id: Some(job_id),
                })
            }
            OP_RENAME | OP_MOVE => {
                // Fetch fresh post-job item metadata so we chain the brand-new write_etag
                // (and updated path/parent) into any subsequent queued op on the same item!
                let fresh = self
                    .client
                    .get_drive_item(access_token, &item_id, self.config.show_hidden)
                    .await?;
                let new_etag = fresh.as_ref().and_then(|i| i.write_etag.clone());
                if let Some(item) = &fresh {
                    self.storage.upsert_remote_item(item, None)?;
                }
                self.storage.complete_pending_change_and_chain(
                    &op.id,
                    None,
                    Some(&item_id),
                    op.expected_write_etag.as_deref(),
                    new_etag.as_deref(),
                )?;
                Ok(ReplayStepOutcome::Completed {
                    op_id: op.id,
                    op: op.op,
                    item_id: Some(item_id),
                    new_write_etag: new_etag,
                    used_tus: false,
                    waited_job_id: Some(job_id),
                })
            }
            _ => {
                self.storage
                    .complete_pending_change_and_chain(&op.id, None, None, None, None)?;
                Ok(ReplayStepOutcome::Completed {
                    op_id: op.id,
                    op: op.op,
                    item_id: Some(item_id),
                    new_write_etag: None,
                    used_tus: false,
                    waited_job_id: Some(job_id),
                })
            }
        }
    }

    /// Waits for a Workspace Drive job to reach a terminal status (`succeeded`, `failed`,
    /// or `cancelled`) by subscribing to SSE `event: job.updated` BEFORE checking
    /// `GET /api/v1/jobs/{id}` — zero sleeps or fixed polling intervals.
    pub async fn wait_for_drive_job(
        &self,
        access_token: &str,
        job_id: &str,
    ) -> Result<DriveJobStatus> {
        let sse_attempt = self.client.open_events_stream(access_token, None).await;
        let current = self.client.get_drive_job(access_token, job_id).await?;
        if current.is_terminal() {
            return Ok(current);
        }

        let mut stream = match sse_attempt {
            Ok(s) => s,
            Err(_) => {
                // Lightweight unit-test servers may not expose /api/v1/events; do a direct
                // immediate follow-up check against GET /api/v1/jobs/{id}.
                let next = self.client.get_drive_job(access_token, job_id).await?;
                if next.is_terminal() {
                    return Ok(next);
                }
                return Err(DriveError::DriveJobFailed {
                    job_id: job_id.to_string(),
                    status: next.status,
                    last_error: Some(
                        "SSE stream unavailable while waiting for async Drive job".to_string(),
                    ),
                });
            }
        };

        let deadline = tokio::time::Instant::now() + self.config.job_wait_timeout;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                let latest = self.client.get_drive_job(access_token, job_id).await?;
                if latest.is_terminal() {
                    return Ok(latest);
                }
                return Err(DriveError::DriveJobFailed {
                    job_id: job_id.to_string(),
                    status: latest.status,
                    last_error: Some("timed out waiting for Drive job completion".to_string()),
                });
            }
            match tokio::time::timeout(remaining, stream.next_event()).await {
                Ok(Ok(Some(SseEvent::JobUpdated(ev)))) if ev.job_id == job_id => {
                    if matches!(ev.status.as_str(), "succeeded" | "failed" | "cancelled") {
                        return self.client.get_drive_job(access_token, job_id).await;
                    }
                }
                Ok(Ok(Some(_))) => {}
                Ok(Ok(None)) => {
                    let latest = self.client.get_drive_job(access_token, job_id).await?;
                    if latest.is_terminal() {
                        return Ok(latest);
                    }
                    stream = self.client.open_events_stream(access_token, None).await?;
                }
                Ok(Err(err)) => return Err(err),
                Err(_) => {
                    let latest = self.client.get_drive_job(access_token, job_id).await?;
                    if latest.is_terminal() {
                        return Ok(latest);
                    }
                    return Err(DriveError::DriveJobFailed {
                        job_id: job_id.to_string(),
                        status: latest.status,
                        last_error: Some("timed out waiting for Drive job completion".to_string()),
                    });
                }
            }
        }
    }

    async fn wait_for_any_active_drive_job(&self, access_token: &str) -> Result<()> {
        let jobs = self.client.list_drive_jobs(access_token).await?;
        for j in jobs {
            if j.status == "queued" || j.status == "running" {
                let _ = self.wait_for_drive_job(access_token, &j.id).await?;
                return Ok(());
            }
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn upload_staged_file(
        &self,
        access_token: &str,
        op: &PendingChangeRecord,
        parent_id: Option<&str>,
        name: &str,
        staged_abs: &Path,
        file_size: u64,
        collision: UploadCollisionPolicy,
        if_match: Option<&str>,
    ) -> Result<UploadExecution> {
        let use_tus = file_size > self.config.simple_upload_max_bytes || op.tus_upload_id.is_some();

        if !use_tus {
            let bytes = fs::read(staged_abs).map_err(|source| DriveError::Io {
                path: staged_abs.to_path_buf(),
                source,
            })?;
            let resp = self
                .client
                .upload_drive_file_simple(
                    access_token,
                    parent_id,
                    name,
                    bytes,
                    collision,
                    if_match,
                    op.idempotency_key.as_deref(),
                )
                .await?;
            return Ok(UploadExecution::Committed {
                item: Box::new(resp.item),
                used_tus: false,
            });
        }

        self.upload_via_tus(
            access_token,
            op.clone(),
            parent_id,
            name,
            staged_abs,
            file_size,
            collision,
            if_match,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn upload_via_tus(
        &self,
        access_token: &str,
        mut op: PendingChangeRecord,
        parent_id: Option<&str>,
        name: &str,
        staged_abs: &Path,
        file_size: u64,
        collision: UploadCollisionPolicy,
        if_match: Option<&str>,
    ) -> Result<UploadExecution> {
        // 1. Recover or create the tus v1.0 upload session.
        let (upload_id, mut offset) = if let Some(existing_id) = op.tus_upload_id.clone() {
            match self
                .client
                .tus_head_upload(access_token, &existing_id)
                .await
            {
                Ok(head) => {
                    if let Some(committed_id) = head.committed_item_id {
                        let item = self
                            .fetch_committed_tus_item(
                                access_token,
                                &committed_id,
                                head.committed_etag,
                                parent_id,
                                name,
                                file_size,
                                op.local_sha256.clone(),
                            )
                            .await?;
                        return Ok(UploadExecution::Committed {
                            item: Box::new(item),
                            used_tus: true,
                        });
                    }
                    op.tus_offset = head.offset;
                    self.storage.upsert_pending_change(&op)?;
                    (existing_id, head.offset)
                }
                Err(DriveError::ItemNotFound { .. }) => {
                    // Expired or cleaned-up session: create a fresh session with a fresh key.
                    op.tus_upload_id = None;
                    op.tus_offset = 0;
                    op.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
                    self.storage.upsert_pending_change(&op)?;
                    let created = self
                        .client
                        .tus_create_upload(
                            access_token,
                            parent_id,
                            name,
                            file_size,
                            collision,
                            if_match,
                            op.idempotency_key.as_deref(),
                        )
                        .await?;
                    op.tus_upload_id = Some(created.upload_id.clone());
                    op.tus_offset = created.offset;
                    self.storage.upsert_pending_change(&op)?;
                    (created.upload_id, created.offset)
                }
                Err(err) => return Err(err),
            }
        } else {
            let created = self
                .client
                .tus_create_upload(
                    access_token,
                    parent_id,
                    name,
                    file_size,
                    collision,
                    if_match,
                    op.idempotency_key.as_deref(),
                )
                .await?;
            op.tus_upload_id = Some(created.upload_id.clone());
            op.tus_offset = created.offset;
            self.storage.upsert_pending_change(&op)?;
            (created.upload_id, created.offset)
        };

        // 2. Upload chunks sequentially, persisting durable offset after each chunk and
        //    recovering server offset on 409 upload_offset_mismatch.
        let chunk_size = self.config.tus_chunk_bytes.max(1) as u64;
        let mut chunks_sent_this_step: usize = 0;
        let mut offset_recovery_retries: usize = 0;

        loop {
            let to_read = if file_size == 0 {
                0usize
            } else {
                file_size.saturating_sub(offset).min(chunk_size) as usize
            };
            let chunk = read_file_slice(staged_abs, offset, to_read)?;

            match self
                .client
                .tus_patch_chunk(access_token, &upload_id, offset, chunk)
                .await
            {
                Ok(patch) => {
                    offset = patch.offset;
                    op.tus_offset = offset;
                    self.storage.upsert_pending_change(&op)?;
                    chunks_sent_this_step += 1;

                    if let Some(committed_id) = patch.committed_item_id {
                        let item = self
                            .fetch_committed_tus_item(
                                access_token,
                                &committed_id,
                                patch.committed_etag,
                                parent_id,
                                name,
                                file_size,
                                op.local_sha256.clone(),
                            )
                            .await?;
                        return Ok(UploadExecution::Committed {
                            item: Box::new(item),
                            used_tus: true,
                        });
                    }

                    if offset >= file_size {
                        // Server completed without returning item header (unexpected) — query HEAD.
                        let head = self
                            .client
                            .tus_head_upload(access_token, &upload_id)
                            .await?;
                        if let Some(committed_id) = head.committed_item_id {
                            let item = self
                                .fetch_committed_tus_item(
                                    access_token,
                                    &committed_id,
                                    head.committed_etag,
                                    parent_id,
                                    name,
                                    file_size,
                                    op.local_sha256.clone(),
                                )
                                .await?;
                            return Ok(UploadExecution::Committed {
                                item: Box::new(item),
                                used_tus: true,
                            });
                        }
                        return Err(DriveError::InvalidResponse(format!(
                            "tus upload {upload_id} reached offset {offset}/{file_size} without committing an item"
                        )));
                    }

                    if let Some(max_chunks) = self.config.max_tus_chunks_per_step {
                        if chunks_sent_this_step >= max_chunks {
                            return Ok(UploadExecution::Partial {
                                tus_upload_id: upload_id,
                                offset,
                                total_bytes: file_size,
                            });
                        }
                    }
                }
                Err(DriveError::TusOffsetMismatch { server_offset, .. }) => {
                    offset_recovery_retries += 1;
                    if offset_recovery_retries > MAX_TUS_OFFSET_RECOVERY_RETRIES {
                        return Err(DriveError::TusOffsetMismatch {
                            upload_id,
                            server_offset,
                        });
                    }
                    // Verify via HEAD in case the upload already committed on the server.
                    let head = self
                        .client
                        .tus_head_upload(access_token, &upload_id)
                        .await?;
                    if let Some(committed_id) = head.committed_item_id {
                        let item = self
                            .fetch_committed_tus_item(
                                access_token,
                                &committed_id,
                                head.committed_etag,
                                parent_id,
                                name,
                                file_size,
                                op.local_sha256.clone(),
                            )
                            .await?;
                        return Ok(UploadExecution::Committed {
                            item: Box::new(item),
                            used_tus: true,
                        });
                    }
                    offset = head.offset;
                    op.tus_offset = offset;
                    self.storage.upsert_pending_change(&op)?;
                }
                Err(err) => return Err(err),
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn fetch_committed_tus_item(
        &self,
        access_token: &str,
        committed_id: &str,
        committed_etag: Option<String>,
        parent_id: Option<&str>,
        name: &str,
        file_size: u64,
        local_sha256: Option<String>,
    ) -> Result<RemoteDriveItem> {
        if let Some(mut item) = self
            .client
            .get_drive_item(access_token, committed_id, self.config.show_hidden)
            .await?
        {
            if item.write_etag.is_none() {
                item.write_etag = committed_etag;
            }
            return Ok(item);
        }

        let rel_path = self.compute_child_path(parent_id, name)?;
        Ok(RemoteDriveItem {
            id: committed_id.to_string(),
            parent_id: parent_id.unwrap_or("").to_string(),
            name: name.to_string(),
            kind: "file".to_string(),
            size_bytes: file_size as i64,
            modified_at: None,
            path: rel_path,
            mime_type: None,
            write_etag: committed_etag,
            content_sha256: local_sha256,
            last_modified_device_name: Some(self.client.device().device_name.clone()),
            last_modified_source: Some("drive".to_string()),
            starred: false,
            hidden: name.starts_with('.'),
        })
    }

    async fn handle_edit_version_conflict(
        &self,
        access_token: &str,
        mut op: PendingChangeRecord,
        item_id: &str,
        old_expected_etag: Option<&str>,
        staged_abs: &Path,
        message: &str,
    ) -> Result<ReplayStepOutcome> {
        let server_item = match self
            .client
            .get_drive_item(access_token, item_id, self.config.show_hidden)
            .await?
        {
            Some(item) => item,
            None => {
                let conflict = self
                    .hold_edit_vs_remote_delete_conflict(
                        op.clone(),
                        item_id,
                        op.parent_id.clone(),
                        op.name.clone(),
                    )
                    .await?;
                return Ok(ReplayStepOutcome::HeldConflict {
                    op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                    conflict,
                });
            }
        };

        let local_sha256 = match op.local_sha256.clone() {
            Some(h) => h,
            None => sha256_file_hex(staged_abs)?,
        };

        // Fast-path self-heal via content_sha256!
        if let Some(server_sha) = server_item.content_sha256.as_deref() {
            if server_sha.eq_ignore_ascii_case(&local_sha256) {
                return self.complete_identical_edit_self_heal(
                    &op,
                    &server_item,
                    old_expected_etag,
                    staged_abs,
                    "identical_content_sha256",
                );
            }
        }

        // Download server version to a temp file (computing SHA-256 while streaming).
        // If server lacked content_sha256, this single download serves BOTH byte comparison
        // self-heal AND read-only conflict staging on divergence!
        let conflict_id = new_conflict_id();
        let (server_rel, server_sha_downloaded) = self
            .download_server_conflict_copy_or_check(access_token, &server_item.id, &conflict_id)
            .await?;

        if server_sha_downloaded.eq_ignore_ascii_case(&local_sha256) {
            let _ = self.remove_durable_rel_file(&server_rel);
            return self.complete_identical_edit_self_heal(
                &op,
                &server_item,
                old_expected_etag,
                staged_abs,
                "identical_bytes",
            );
        }

        // Genuine divergence: keep User's local version live (zero sibling clutter),
        // hold server copy read-only (`0444`) with timestamps & device attribution,
        // and pause sync for this item ONLY.
        let now = self.clock.now_unix_secs();
        let conflict = ConflictRecord {
            id: conflict_id.clone(),
            item_id: server_item.id.clone(),
            local_path: op
                .local_path
                .clone()
                .unwrap_or_else(|| server_item.path.clone()),
            server_copy_path: Some(server_rel),
            local_modified_at: Some(op.created_at),
            server_modified_at: server_item
                .modified_at
                .as_deref()
                .and_then(parse_rfc3339_unix_secs),
            server_write_etag: server_item.write_etag.clone(),
            server_content_sha256: server_item
                .content_sha256
                .clone()
                .or(Some(server_sha_downloaded)),
            server_device_name: server_item.last_modified_device_name.clone(),
            server_source: server_item.last_modified_source.clone(),
            reason: CONFLICT_REASON_VERSION.to_string(),
            created_at: now,
            pending_change_id: Some(op.id.clone()),
            local_copy_path: op.payload_path.clone(),
            local_sha256: Some(local_sha256),
            active_share_count: 0,
            affected_item_count: 0,
            server_name: Some(server_item.name.clone()),
            server_parent_id: normalize_optional_id(Some(server_item.parent_id.as_str())),
        };
        self.storage.upsert_conflict(&conflict)?;
        op.state = STATE_CONFLICT.to_string();
        op.conflict_id = Some(conflict_id);
        op.last_error = Some(message.to_string());
        if let Some(old_tus) = op.tus_upload_id.take() {
            let _ = self.client.tus_cancel_upload(access_token, &old_tus).await;
        }
        op.tus_offset = 0;
        self.storage.upsert_pending_change(&op)?;

        Ok(ReplayStepOutcome::HeldConflict {
            op_id: op.id,
            conflict,
        })
    }

    async fn handle_create_name_collision(
        &self,
        access_token: &str,
        mut op: PendingChangeRecord,
        staged_abs: &Path,
        message: &str,
    ) -> Result<ReplayStepOutcome> {
        let target_path = op
            .local_path
            .clone()
            .or_else(|| op.name.clone())
            .unwrap_or_default();
        let existing_server = self
            .find_remote_item_at_path_online(access_token, &target_path)
            .await?;

        let local_sha256 = match op.local_sha256.clone() {
            Some(h) => h,
            None => sha256_file_hex(staged_abs)?,
        };

        let conflict_id = new_conflict_id();
        let mut server_rel: Option<String> = None;
        let mut downloaded_sha: Option<String> = None;

        if let Some(server_item) = &existing_server {
            if server_item.kind == "file" {
                // Fast-path identical-SHA self-heal on reconnect name collision!
                if let Some(server_sha) = server_item.content_sha256.as_deref() {
                    if server_sha.eq_ignore_ascii_case(&local_sha256) {
                        return self.complete_create_collision_self_heal(
                            &op,
                            server_item,
                            staged_abs,
                            "identical_content_sha256",
                        );
                    }
                }
                let (rel, dl_sha) = self
                    .download_server_conflict_copy_or_check(
                        access_token,
                        &server_item.id,
                        &conflict_id,
                    )
                    .await?;
                if dl_sha.eq_ignore_ascii_case(&local_sha256) {
                    let _ = self.remove_durable_rel_file(&rel);
                    return self.complete_create_collision_self_heal(
                        &op,
                        server_item,
                        staged_abs,
                        "identical_bytes",
                    );
                }
                server_rel = Some(rel);
                downloaded_sha = Some(dl_sha);
            }
        }

        let now = self.clock.now_unix_secs();
        let conflict_item_id = existing_server
            .as_ref()
            .map(|i| i.id.clone())
            .or_else(|| op.item_id.clone())
            .unwrap_or_else(|| op.id.clone());

        let conflict = ConflictRecord {
            id: conflict_id.clone(),
            item_id: conflict_item_id,
            local_path: target_path,
            server_copy_path: server_rel,
            local_modified_at: Some(op.created_at),
            server_modified_at: existing_server
                .as_ref()
                .and_then(|i| i.modified_at.as_deref())
                .and_then(parse_rfc3339_unix_secs),
            server_write_etag: existing_server.as_ref().and_then(|i| i.write_etag.clone()),
            server_content_sha256: existing_server
                .as_ref()
                .and_then(|i| i.content_sha256.clone())
                .or(downloaded_sha),
            server_device_name: existing_server
                .as_ref()
                .and_then(|i| i.last_modified_device_name.clone()),
            server_source: existing_server
                .as_ref()
                .and_then(|i| i.last_modified_source.clone()),
            reason: CONFLICT_REASON_NAME_COLLISION.to_string(),
            created_at: now,
            pending_change_id: Some(op.id.clone()),
            local_copy_path: op.payload_path.clone(),
            local_sha256: Some(local_sha256),
            active_share_count: 0,
            affected_item_count: 0,
            server_name: existing_server
                .as_ref()
                .map(|i| i.name.clone())
                .or_else(|| op.name.clone()),
            server_parent_id: existing_server
                .as_ref()
                .map(|i| normalize_optional_id(Some(i.parent_id.as_str())))
                .unwrap_or_else(|| op.parent_id.clone()),
        };
        self.storage.upsert_conflict(&conflict)?;
        op.state = STATE_CONFLICT.to_string();
        op.conflict_id = Some(conflict_id);
        op.last_error = Some(message.to_string());
        if let Some(old_tus) = op.tus_upload_id.take() {
            let _ = self.client.tus_cancel_upload(access_token, &old_tus).await;
        }
        op.tus_offset = 0;
        self.storage.upsert_pending_change(&op)?;

        Ok(ReplayStepOutcome::HeldConflict {
            op_id: op.id,
            conflict,
        })
    }

    async fn hold_metadata_version_conflict(
        &self,
        access_token: &str,
        mut op: PendingChangeRecord,
        item_id: &str,
        message: &str,
    ) -> Result<ConflictRecord> {
        let server_item = self
            .client
            .get_drive_item(access_token, item_id, self.config.show_hidden)
            .await?;
        let conflict_id = new_conflict_id();
        let mut server_rel: Option<String> = None;
        let mut downloaded_sha: Option<String> = None;

        if let Some(item) = &server_item {
            if item.kind == "file" {
                if let Ok((rel, sha)) = self
                    .download_server_conflict_copy_or_check(access_token, &item.id, &conflict_id)
                    .await
                {
                    server_rel = Some(rel);
                    downloaded_sha = Some(sha);
                }
            }
        }

        let now = self.clock.now_unix_secs();
        let conflict = ConflictRecord {
            id: conflict_id.clone(),
            item_id: item_id.to_string(),
            local_path: op
                .local_path
                .clone()
                .or_else(|| server_item.as_ref().map(|i| i.path.clone()))
                .unwrap_or_else(|| item_id.to_string()),
            server_copy_path: server_rel,
            local_modified_at: Some(op.created_at),
            server_modified_at: server_item
                .as_ref()
                .and_then(|i| i.modified_at.as_deref())
                .and_then(parse_rfc3339_unix_secs),
            server_write_etag: server_item.as_ref().and_then(|i| i.write_etag.clone()),
            server_content_sha256: server_item
                .as_ref()
                .and_then(|i| i.content_sha256.clone())
                .or(downloaded_sha),
            server_device_name: server_item
                .as_ref()
                .and_then(|i| i.last_modified_device_name.clone()),
            server_source: server_item
                .as_ref()
                .and_then(|i| i.last_modified_source.clone()),
            reason: CONFLICT_REASON_VERSION.to_string(),
            created_at: now,
            pending_change_id: Some(op.id.clone()),
            local_copy_path: op.payload_path.clone(),
            local_sha256: op.local_sha256.clone(),
            active_share_count: 0,
            affected_item_count: 0,
            server_name: server_item
                .as_ref()
                .map(|i| i.name.clone())
                .or_else(|| op.name.clone()),
            server_parent_id: server_item
                .as_ref()
                .map(|i| normalize_optional_id(Some(i.parent_id.as_str())))
                .unwrap_or_else(|| op.parent_id.clone()),
        };
        self.storage.upsert_conflict(&conflict)?;
        op.state = STATE_CONFLICT.to_string();
        op.conflict_id = Some(conflict_id);
        op.last_error = Some(message.to_string());
        self.storage.upsert_pending_change(&op)?;
        Ok(conflict)
    }

    async fn hold_name_collision_conflict(
        &self,
        access_token: &str,
        mut op: PendingChangeRecord,
        item_id: Option<&str>,
        message: &str,
    ) -> Result<ConflictRecord> {
        let target_path = op
            .local_path
            .clone()
            .or_else(|| op.name.clone())
            .unwrap_or_default();
        let existing_server = self
            .find_remote_item_at_path_online(access_token, &target_path)
            .await
            .ok()
            .flatten();
        let conflict_id = new_conflict_id();
        let mut server_rel: Option<String> = None;
        let mut downloaded_sha: Option<String> = None;
        if let Some(item) = &existing_server {
            if item.kind == "file" {
                if let Ok((rel, sha)) = self
                    .download_server_conflict_copy_or_check(access_token, &item.id, &conflict_id)
                    .await
                {
                    server_rel = Some(rel);
                    downloaded_sha = Some(sha);
                }
            }
        }
        let now = self.clock.now_unix_secs();
        let cid_item = item_id
            .map(str::to_string)
            .or_else(|| existing_server.as_ref().map(|i| i.id.clone()))
            .or_else(|| op.item_id.clone())
            .unwrap_or_else(|| op.id.clone());
        let conflict = ConflictRecord {
            id: conflict_id.clone(),
            item_id: cid_item,
            local_path: target_path,
            server_copy_path: server_rel,
            local_modified_at: Some(op.created_at),
            server_modified_at: existing_server
                .as_ref()
                .and_then(|i| i.modified_at.as_deref())
                .and_then(parse_rfc3339_unix_secs),
            server_write_etag: existing_server.as_ref().and_then(|i| i.write_etag.clone()),
            server_content_sha256: existing_server
                .as_ref()
                .and_then(|i| i.content_sha256.clone())
                .or(downloaded_sha),
            server_device_name: existing_server
                .as_ref()
                .and_then(|i| i.last_modified_device_name.clone()),
            server_source: existing_server
                .as_ref()
                .and_then(|i| i.last_modified_source.clone()),
            reason: CONFLICT_REASON_NAME_COLLISION.to_string(),
            created_at: now,
            pending_change_id: Some(op.id.clone()),
            local_copy_path: op.payload_path.clone(),
            local_sha256: op.local_sha256.clone(),
            active_share_count: 0,
            affected_item_count: 0,
            server_name: existing_server
                .as_ref()
                .map(|i| i.name.clone())
                .or_else(|| op.name.clone()),
            server_parent_id: existing_server
                .as_ref()
                .map(|i| normalize_optional_id(Some(i.parent_id.as_str())))
                .unwrap_or_else(|| op.parent_id.clone()),
        };
        self.storage.upsert_conflict(&conflict)?;
        op.state = STATE_CONFLICT.to_string();
        op.conflict_id = Some(conflict_id);
        op.last_error = Some(message.to_string());
        self.storage.upsert_pending_change(&op)?;
        Ok(conflict)
    }

    async fn hold_edit_vs_remote_delete_conflict(
        &self,
        mut op: PendingChangeRecord,
        item_id: &str,
        parent_id: Option<String>,
        name: Option<String>,
    ) -> Result<ConflictRecord> {
        let now = self.clock.now_unix_secs();
        let conflict_id = new_conflict_id();
        let local_path = op
            .local_path
            .clone()
            .or_else(|| name.clone())
            .unwrap_or_else(|| item_id.to_string());
        let conflict = ConflictRecord {
            id: conflict_id.clone(),
            item_id: item_id.to_string(),
            local_path,
            server_copy_path: None,
            local_modified_at: Some(op.created_at),
            server_modified_at: None,
            server_write_etag: None,
            server_content_sha256: None,
            server_device_name: None,
            server_source: None,
            reason: CONFLICT_REASON_EDIT_VS_REMOTE_DELETE.to_string(),
            created_at: now,
            pending_change_id: Some(op.id.clone()),
            local_copy_path: op.payload_path.clone(),
            local_sha256: op.local_sha256.clone(),
            active_share_count: 0,
            affected_item_count: 0,
            server_name: name,
            server_parent_id: parent_id,
        };
        self.storage.upsert_conflict(&conflict)?;
        op.state = STATE_CONFLICT.to_string();
        op.conflict_id = Some(conflict_id);
        op.last_error = Some("remote item was deleted while edited offline".to_string());
        self.storage.upsert_pending_change(&op)?;
        Ok(conflict)
    }

    fn complete_identical_edit_self_heal(
        &self,
        op: &PendingChangeRecord,
        server_item: &RemoteDriveItem,
        old_expected_etag: Option<&str>,
        staged_abs: &Path,
        reason: &str,
    ) -> Result<ReplayStepOutcome> {
        self.storage.upsert_remote_item(server_item, None)?;
        self.content_store.on_remote_item_updated(server_item)?;
        self.sync_offline_copy_after_upload(server_item, staged_abs)?;
        self.storage.complete_pending_change_and_chain(
            &op.id,
            None,
            Some(&server_item.id),
            old_expected_etag,
            server_item.write_etag.as_deref(),
        )?;
        if let Some(rel) = op.payload_path.as_deref() {
            let _ = self.remove_durable_rel_file(rel);
        }
        Ok(ReplayStepOutcome::SelfHealed {
            op_id: op.id.clone(),
            item_id: server_item.id.clone(),
            reason: reason.to_string(),
        })
    }

    fn complete_create_collision_self_heal(
        &self,
        op: &PendingChangeRecord,
        server_item: &RemoteDriveItem,
        staged_abs: &Path,
        reason: &str,
    ) -> Result<ReplayStepOutcome> {
        self.storage.upsert_remote_item(server_item, None)?;
        let temp_pair = op
            .item_id
            .as_deref()
            .filter(|id| is_local_temp_id(id))
            .map(|tid| (tid, server_item.id.as_str()));
        self.sync_offline_copy_after_upload(server_item, staged_abs)?;
        self.storage.complete_pending_change_and_chain(
            &op.id,
            temp_pair,
            Some(&server_item.id),
            None,
            server_item.write_etag.as_deref(),
        )?;
        if let Some(rel) = op.payload_path.as_deref() {
            let _ = self.remove_durable_rel_file(rel);
        }
        Ok(ReplayStepOutcome::SelfHealed {
            op_id: op.id.clone(),
            item_id: server_item.id.clone(),
            reason: reason.to_string(),
        })
    }

    async fn resolve_keep_mine(
        &self,
        access_token: &str,
        conflict: &ConflictRecord,
        op_opt: Option<PendingChangeRecord>,
    ) -> Result<ConflictResolutionOutcome> {
        let mut op = op_opt.ok_or_else(|| {
            DriveError::InvalidConfig(format!(
                "conflict {} has no associated pending change to replay",
                conflict.id
            ))
        })?;

        // Re-apply using the server's latest write_etag (or create fresh if remote-deleted).
        if conflict.reason == CONFLICT_REASON_EDIT_VS_REMOTE_DELETE
            && (op.op == OP_EDIT || op.op == OP_CREATE_FILE)
        {
            let staged_rel = op
                .payload_path
                .clone()
                .or_else(|| conflict.local_copy_path.clone())
                .ok_or_else(|| {
                    DriveError::InvalidConfig(format!(
                        "conflict {} missing local staged payload for KeepMine",
                        conflict.id
                    ))
                })?;
            let staged_abs = self
                .storage
                .paths()
                .resolve_durable_relative_path(&staged_rel)?;
            let file_size = fs::metadata(&staged_abs)
                .map_err(|source| DriveError::Io {
                    path: staged_abs.clone(),
                    source,
                })?
                .len();
            let name = conflict
                .server_name
                .clone()
                .or_else(|| op.name.clone())
                .or_else(|| {
                    Path::new(&conflict.local_path)
                        .file_name()
                        .map(|s| s.to_string_lossy().into_owned())
                })
                .ok_or_else(|| {
                    DriveError::InvalidConfig("cannot determine filename for KeepMine".to_string())
                })?;
            let parent_id = conflict.server_parent_id.clone().or(op.parent_id.clone());
            op.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
            op.tus_upload_id = None;
            op.tus_offset = 0;

            match self
                .upload_staged_file(
                    access_token,
                    &op,
                    parent_id.as_deref(),
                    &name,
                    &staged_abs,
                    file_size,
                    UploadCollisionPolicy::FailIfExists,
                    None,
                )
                .await?
            {
                UploadExecution::Committed { item, .. } => {
                    let item = *item;
                    let old_id = conflict.item_id.clone();
                    self.storage.upsert_remote_item(&item, None)?;
                    self.sync_offline_copy_after_upload(&item, &staged_abs)?;
                    let remap = if old_id != item.id {
                        Some((old_id.as_str(), item.id.as_str()))
                    } else {
                        None
                    };
                    self.storage.complete_pending_change_and_chain(
                        &op.id,
                        remap,
                        Some(&item.id),
                        None,
                        item.write_etag.as_deref(),
                    )?;
                    self.cleanup_conflict_artifacts(conflict)?;
                    let _ = self.remove_durable_rel_file(&staged_rel);
                    return Ok(ConflictResolutionOutcome::ResolvedKeepMine { item: Some(item) });
                }
                UploadExecution::Partial { .. } => {
                    return Err(DriveError::InvalidConfig(
                        "unexpected partial upload during KeepMine resolution".to_string(),
                    ));
                }
            }
        }

        if op.op == OP_CREATE_FILE && conflict.reason == CONFLICT_REASON_NAME_COLLISION {
            // KeepMine on name collision replaces the existing server file using its latest write_etag.
            let staged_rel = op
                .payload_path
                .clone()
                .or_else(|| conflict.local_copy_path.clone())
                .ok_or_else(|| {
                    DriveError::InvalidConfig(format!(
                        "conflict {} missing staged payload",
                        conflict.id
                    ))
                })?;
            let staged_abs = self
                .storage
                .paths()
                .resolve_durable_relative_path(&staged_rel)?;
            let file_size = fs::metadata(&staged_abs)
                .map_err(|source| DriveError::Io {
                    path: staged_abs.clone(),
                    source,
                })?
                .len();
            let name = conflict
                .server_name
                .clone()
                .or_else(|| op.name.clone())
                .ok_or_else(|| {
                    DriveError::InvalidConfig("missing filename for KeepMine collision".to_string())
                })?;
            let parent_id = conflict.server_parent_id.clone().or(op.parent_id.clone());
            let latest_etag = conflict.server_write_etag.clone();
            op.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
            op.tus_upload_id = None;
            op.tus_offset = 0;

            let policy = if latest_etag.is_some() {
                UploadCollisionPolicy::Replace
            } else {
                UploadCollisionPolicy::FailIfExists
            };
            match self
                .upload_staged_file(
                    access_token,
                    &op,
                    parent_id.as_deref(),
                    &name,
                    &staged_abs,
                    file_size,
                    policy,
                    latest_etag.as_deref(),
                )
                .await
            {
                Ok(UploadExecution::Committed { item, .. }) => {
                    let item = *item;
                    let temp_pair = op
                        .item_id
                        .as_deref()
                        .filter(|id| is_local_temp_id(id))
                        .map(|tid| (tid, item.id.as_str()));
                    self.storage.upsert_remote_item(&item, None)?;
                    self.sync_offline_copy_after_upload(&item, &staged_abs)?;
                    self.storage.complete_pending_change_and_chain(
                        &op.id,
                        temp_pair,
                        Some(&item.id),
                        None,
                        item.write_etag.as_deref(),
                    )?;
                    self.cleanup_conflict_artifacts(conflict)?;
                    let _ = self.remove_durable_rel_file(&staged_rel);
                    return Ok(ConflictResolutionOutcome::ResolvedKeepMine { item: Some(item) });
                }
                Ok(UploadExecution::Partial { .. }) => {
                    return Err(DriveError::InvalidConfig(
                        "unexpected partial upload during KeepMine collision resolution"
                            .to_string(),
                    ));
                }
                Err(DriveError::VersionConflict { message, .. }) => {
                    self.cleanup_conflict_artifacts(conflict)?;
                    match self
                        .handle_create_name_collision(access_token, op, &staged_abs, &message)
                        .await?
                    {
                        ReplayStepOutcome::HeldConflict { conflict: c, .. } => {
                            return Ok(ConflictResolutionOutcome::Reconflicted(c));
                        }
                        _ => return Ok(ConflictResolutionOutcome::ResolvedKeepMine { item: None }),
                    }
                }
                Err(err) => return Err(err),
            }
        }

        // Standard KeepMine for edit / rename / move / trash: update expected_write_etag to
        // server's latest write_etag, remove the conflict hold, and replay the op.
        op.expected_write_etag = conflict.server_write_etag.clone();
        op.state = STATE_QUEUED.to_string();
        op.conflict_id = None;
        op.last_error = None;
        op.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
        op.tus_upload_id = None;
        op.tus_offset = 0;
        self.storage.upsert_pending_change(&op)?;
        self.cleanup_conflict_artifacts(conflict)?;

        match self.execute_single_op(access_token, op).await? {
            ReplayStepOutcome::Completed { item_id, .. } => {
                let item = match item_id {
                    Some(id) => self.storage.get_remote_item(&id)?,
                    None => None,
                };
                Ok(ConflictResolutionOutcome::ResolvedKeepMine { item })
            }
            ReplayStepOutcome::SelfHealed { item_id, .. } => {
                let item = self.storage.get_remote_item(&item_id)?;
                Ok(ConflictResolutionOutcome::ResolvedKeepMine { item })
            }
            ReplayStepOutcome::HeldConflict {
                conflict: new_c, ..
            } => Ok(ConflictResolutionOutcome::Reconflicted(new_c)),
            other => Err(DriveError::InvalidResponse(format!(
                "unexpected replay outcome during KeepMine: {other:?}"
            ))),
        }
    }

    async fn resolve_keep_server(
        &self,
        access_token: &str,
        conflict: &ConflictRecord,
        op_opt: Option<PendingChangeRecord>,
    ) -> Result<ConflictResolutionOutcome> {
        let live_server = if conflict.reason == CONFLICT_REASON_EDIT_VS_REMOTE_DELETE {
            None
        } else {
            self.client
                .get_drive_item(access_token, &conflict.item_id, self.config.show_hidden)
                .await?
        };

        // Restore server state locally (cache + Available Offline copy if marked).
        match &live_server {
            Some(server_item) => {
                self.storage.upsert_remote_item(server_item, None)?;
                self.content_store.on_remote_item_updated(server_item)?;
                self.restore_server_bytes_to_offline_if_marked(access_token, conflict, server_item)
                    .await?;
            }
            None => {
                self.content_store
                    .on_remote_item_removed(&conflict.item_id)?;
                let _ = self.storage.delete_remote_item(&conflict.item_id, None);
            }
        }

        // Discard conflicting pending change (and any dependent ops on a remote-deleted or
        // abandoned local-create item).
        if let Some(op) = op_opt {
            if let Some(rel) = op.payload_path.as_deref() {
                let _ = self.remove_durable_rel_file(rel);
            }
            if live_server.is_none() {
                self.discard_all_ops_for_item(&conflict.item_id)?;
            } else if let Some(server_item) = &live_server {
                let temp_pair = op
                    .item_id
                    .as_deref()
                    .filter(|id| is_local_temp_id(id))
                    .map(|tid| (tid, server_item.id.as_str()));
                self.storage.complete_pending_change_and_chain(
                    &op.id,
                    temp_pair,
                    Some(&server_item.id),
                    op.expected_write_etag.as_deref(),
                    server_item.write_etag.as_deref(),
                )?;
            } else {
                self.storage.delete_pending_change(&op.id)?;
            }
        }

        self.cleanup_conflict_artifacts(conflict)?;
        Ok(ConflictResolutionOutcome::ResolvedKeepServer { item: live_server })
    }

    async fn resolve_keep_both(
        &self,
        access_token: &str,
        conflict: &ConflictRecord,
        op_opt: Option<PendingChangeRecord>,
    ) -> Result<ConflictResolutionOutcome> {
        let local_rel = conflict
            .local_copy_path
            .clone()
            .or_else(|| op_opt.as_ref().and_then(|o| o.payload_path.clone()))
            .ok_or_else(|| {
                DriveError::InvalidConfig(format!(
                    "conflict {} has no staged local bytes for KeepBoth",
                    conflict.id
                ))
            })?;
        let local_abs = self
            .storage
            .paths()
            .resolve_durable_relative_path(&local_rel)?;
        let local_size = fs::metadata(&local_abs)
            .map_err(|source| DriveError::Io {
                path: local_abs.clone(),
                source,
            })?
            .len();

        let live_server = if conflict.reason == CONFLICT_REASON_EDIT_VS_REMOTE_DELETE {
            None
        } else {
            self.client
                .get_drive_item(access_token, &conflict.item_id, self.config.show_hidden)
                .await?
        };

        // 1. Restore the server's version at the original path locally.
        if let Some(server_item) = &live_server {
            self.storage.upsert_remote_item(server_item, None)?;
            self.content_store.on_remote_item_updated(server_item)?;
            self.restore_server_bytes_to_offline_if_marked(access_token, conflict, server_item)
                .await?;
        } else {
            self.content_store
                .on_remote_item_removed(&conflict.item_id)?;
            let _ = self.storage.delete_remote_item(&conflict.item_id, None);
        }

        // 2. Upload the User's local copy alongside it as
        //    `<name> (Conflict from <device> <YYYY-MM-DD>).<ext>`.
        let original_name = live_server
            .as_ref()
            .map(|i| i.name.clone())
            .or_else(|| conflict.server_name.clone())
            .or_else(|| op_opt.as_ref().and_then(|o| o.name.clone()))
            .or_else(|| {
                Path::new(&conflict.local_path)
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
            })
            .ok_or_else(|| {
                DriveError::InvalidConfig("cannot determine filename for KeepBoth".to_string())
            })?;
        let parent_id = live_server
            .as_ref()
            .map(|i| normalize_optional_id(Some(i.parent_id.as_str())))
            .unwrap_or_else(|| {
                conflict
                    .server_parent_id
                    .clone()
                    .or_else(|| op_opt.as_ref().and_then(|o| o.parent_id.clone()))
            });

        let date_str =
            format_unix_date_utc(conflict.local_modified_at.unwrap_or(conflict.created_at));
        let device_label = Some(self.client.device().device_name.as_str());

        let mut uploaded_copy: Option<RemoteDriveItem> = None;
        for attempt in 0..MAX_CONFLICT_COPY_ATTEMPTS {
            let candidate_name =
                format_conflict_copy_name(&original_name, device_label, &date_str, attempt);
            let synthetic_op = PendingChangeRecord {
                id: format!("kb_{}", uuid::Uuid::new_v4()),
                idempotency_key: Some(uuid::Uuid::new_v4().to_string()),
                local_sha256: conflict.local_sha256.clone(),
                ..Default::default()
            };
            match self
                .upload_staged_file(
                    access_token,
                    &synthetic_op,
                    parent_id.as_deref(),
                    &candidate_name,
                    &local_abs,
                    local_size,
                    UploadCollisionPolicy::FailIfExists,
                    None,
                )
                .await
            {
                Ok(UploadExecution::Committed { item, .. }) => {
                    uploaded_copy = Some(*item);
                    break;
                }
                Ok(UploadExecution::Partial { .. }) => {
                    return Err(DriveError::InvalidConfig(
                        "unexpected partial upload during KeepBoth resolution".to_string(),
                    ));
                }
                Err(DriveError::NameConflict { .. }) => continue,
                Err(err) => return Err(err),
            }
        }

        let conflict_copy = uploaded_copy.ok_or_else(|| {
            DriveError::InvalidResponse(
                "exhausted conflict copy filename attempts during KeepBoth".to_string(),
            )
        })?;
        self.storage.upsert_remote_item(&conflict_copy, None)?;

        // 3. Complete the held pending change and clean up staged/conflict artifacts.
        if let Some(op) = op_opt {
            if let Some(server_item) = &live_server {
                let temp_pair = op
                    .item_id
                    .as_deref()
                    .filter(|id| is_local_temp_id(id))
                    .map(|tid| (tid, conflict_copy.id.as_str()));
                self.storage.complete_pending_change_and_chain(
                    &op.id,
                    temp_pair,
                    Some(&server_item.id),
                    op.expected_write_etag.as_deref(),
                    server_item.write_etag.as_deref(),
                )?;
            } else {
                self.storage.complete_pending_change_and_chain(
                    &op.id,
                    Some((conflict.item_id.as_str(), conflict_copy.id.as_str())),
                    Some(&conflict_copy.id),
                    None,
                    conflict_copy.write_etag.as_deref(),
                )?;
            }
        }
        self.cleanup_conflict_artifacts(conflict)?;
        let _ = self.remove_durable_rel_file(&local_rel);

        Ok(ConflictResolutionOutcome::ResolvedKeepBoth {
            server_item: live_server,
            conflict_copy,
        })
    }

    async fn restore_server_bytes_to_offline_if_marked(
        &self,
        access_token: &str,
        conflict: &ConflictRecord,
        server_item: &RemoteDriveItem,
    ) -> Result<()> {
        let marks = self.storage.list_available_offline_marks()?;
        let has_mark = marks.iter().any(|m| m.item_id == server_item.id)
            || self.local_content.has_offline_bytes(&server_item.id)?;
        if !has_mark {
            return Ok(());
        }

        let bytes = if let Some(rel) = conflict.server_copy_path.as_deref() {
            if let Ok(b) = self.read_durable_rel_file(rel) {
                b
            } else {
                self.client
                    .download_item_full(
                        access_token,
                        &server_item.id,
                        None,
                        self.config.show_hidden,
                    )
                    .await?
                    .bytes
            }
        } else {
            self.client
                .download_item_full(access_token, &server_item.id, None, self.config.show_hidden)
                .await?
                .bytes
        };

        let sha = sha256_bytes_hex(&bytes);
        self.local_content
            .write_offline_bytes(&server_item.id, &bytes)?;
        self.storage.upsert_offline_file(&OfflineFileRecord {
            item_id: server_item.id.clone(),
            size_bytes: bytes.len() as u64,
            write_etag: server_item.write_etag.clone(),
            content_sha256: server_item.content_sha256.clone().or(Some(sha.clone())),
            modified_at: server_item.modified_at.clone(),
            synced_at: self.clock.now_unix_secs(),
        })?;
        self.storage.update_available_offline_mark_synced(
            &server_item.id,
            server_item.write_etag.as_deref(),
            server_item.content_sha256.as_deref().or(Some(sha.as_str())),
        )?;
        Ok(())
    }

    fn sync_offline_copy_after_upload(
        &self,
        item: &RemoteDriveItem,
        staged_abs: &Path,
    ) -> Result<()> {
        let marks = self.storage.list_available_offline_marks()?;
        let has_mark = marks.iter().any(|m| m.item_id == item.id)
            || self.local_content.has_offline_bytes(&item.id)?;
        if !has_mark {
            return Ok(());
        }
        let bytes = fs::read(staged_abs).map_err(|source| DriveError::Io {
            path: staged_abs.to_path_buf(),
            source,
        })?;
        let sha = sha256_bytes_hex(&bytes);
        self.local_content.write_offline_bytes(&item.id, &bytes)?;
        self.storage.upsert_offline_file(&OfflineFileRecord {
            item_id: item.id.clone(),
            size_bytes: bytes.len() as u64,
            write_etag: item.write_etag.clone(),
            content_sha256: item.content_sha256.clone().or(Some(sha.clone())),
            modified_at: item.modified_at.clone(),
            synced_at: self.clock.now_unix_secs(),
        })?;
        self.storage.update_available_offline_mark_synced(
            &item.id,
            item.write_etag.as_deref(),
            item.content_sha256.as_deref().or(Some(sha.as_str())),
        )?;
        Ok(())
    }

    async fn download_server_conflict_copy_or_check(
        &self,
        access_token: &str,
        server_item_id: &str,
        conflict_id: &str,
    ) -> Result<(String, String)> {
        ensure_private_dir(&self.storage.paths().conflicts_dir)?;
        let file_name = format!("{conflict_id}.bin");
        let target = self.storage.paths().conflict_file_path(&file_name)?;
        let tmp = self
            .storage
            .paths()
            .conflicts_dir
            .join(format!(".{conflict_id}.{}.tmp", uuid::Uuid::new_v4()));

        let mut opts = OpenOptions::new();
        opts.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp).map_err(|source| DriveError::Io {
            path: tmp.clone(),
            source,
        })?;

        let meta = match self
            .client
            .download_item_to_writer(
                access_token,
                server_item_id,
                None,
                self.config.show_hidden,
                &mut file,
                &tmp,
            )
            .await
        {
            Ok(m) => m,
            Err(err) => {
                drop(file);
                let _ = fs::remove_file(&tmp);
                return Err(err);
            }
        };

        if let Err(source) = file.sync_all() {
            drop(file);
            let _ = fs::remove_file(&tmp);
            return Err(DriveError::Io { path: tmp, source });
        }
        drop(file);

        // Enforce read-only permissions (`0444` on Unix, read-only attribute on all OSes)
        // inside the `0700` conflicts directory before atomic rename!
        set_file_readonly(&tmp)?;
        fs::rename(&tmp, &target).map_err(|source| {
            let _ = make_writable_and_remove(&tmp);
            DriveError::Io {
                path: target.clone(),
                source,
            }
        })?;

        Ok((format!("conflicts/{file_name}"), meta.sha256_hex))
    }

    async fn find_remote_item_at_path_online(
        &self,
        access_token: &str,
        rel_path: &str,
    ) -> Result<Option<RemoteDriveItem>> {
        let normalized = rel_path.trim().trim_matches('/');
        if let Some(cached) = self.storage.get_remote_item_by_path(normalized)? {
            if let Some(live) = self
                .client
                .get_drive_item(access_token, &cached.id, self.config.show_hidden)
                .await?
            {
                self.storage.upsert_remote_item(&live, None)?;
                return Ok(Some(live));
            }
        }

        // Fall back to recursive listing to discover newly created remote items that
        // collided before our delta cursor caught up.
        let mut cursor: Option<String> = None;
        loop {
            let page = self
                .client
                .list_drive_items_recursive(
                    access_token,
                    cursor.as_deref(),
                    Some(500),
                    self.config.show_hidden,
                )
                .await?;
            for item in &page.items {
                if item.path.trim_matches('/').eq_ignore_ascii_case(normalized) {
                    self.storage.upsert_remote_item(item, None)?;
                    return Ok(Some(item.clone()));
                }
            }
            if !page.has_more {
                break;
            }
            cursor = page.next_cursor;
            if cursor.is_none() {
                break;
            }
        }
        Ok(None)
    }

    fn discard_all_ops_for_item(&self, item_id: &str) -> Result<()> {
        let ops = self.storage.list_pending_changes()?;
        for op in ops {
            if op.item_id.as_deref() == Some(item_id) {
                if let Some(rel) = op.payload_path.as_deref() {
                    let _ = self.remove_durable_rel_file(rel);
                }
                let _ = self.storage.delete_pending_change(&op.id)?;
            }
        }
        Ok(())
    }

    fn cleanup_conflict_artifacts(&self, conflict: &ConflictRecord) -> Result<()> {
        if let Some(rel) = conflict.server_copy_path.as_deref() {
            let _ = self.remove_durable_rel_file(rel);
        }
        self.storage.delete_conflict(&conflict.id)?;
        Ok(())
    }

    fn stage_payload_bytes(&self, op_id: &str, bytes: &[u8]) -> Result<(String, String)> {
        ensure_private_dir(&self.storage.paths().staged_dir)?;
        let file_name = format!("{op_id}.bin");
        let target = self.storage.paths().staged_file_path(&file_name)?;
        let tmp = self
            .storage
            .paths()
            .staged_dir
            .join(format!(".{op_id}.{}.tmp", uuid::Uuid::new_v4()));

        let write_res = (|| -> std::io::Result<()> {
            let mut opts = OpenOptions::new();
            opts.create_new(true).write(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut file = opts.open(&tmp)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            Ok(())
        })();
        if let Err(source) = write_res {
            let _ = fs::remove_file(&tmp);
            return Err(DriveError::Io { path: tmp, source });
        }
        fs::rename(&tmp, &target).map_err(|source| {
            let _ = fs::remove_file(&tmp);
            DriveError::Io {
                path: target.clone(),
                source,
            }
        })?;
        Ok((format!("staged/{file_name}"), sha256_bytes_hex(bytes)))
    }

    fn read_durable_rel_file(&self, rel: &str) -> Result<Vec<u8>> {
        let abs = self.storage.paths().resolve_durable_relative_path(rel)?;
        fs::read(&abs).map_err(|source| DriveError::Io { path: abs, source })
    }

    fn remove_durable_rel_file(&self, rel: &str) -> Result<()> {
        let abs = self.storage.paths().resolve_durable_relative_path(rel)?;
        make_writable_and_remove(&abs)
    }

    fn compute_child_path(&self, parent_id: Option<&str>, name: &str) -> Result<String> {
        let Some(pid) = parent_id.filter(|s| !s.is_empty()) else {
            return Ok(name.to_string());
        };
        if let Some(parent) = self.storage.get_remote_item(pid)? {
            let base = parent.path.trim_matches('/');
            return Ok(if base.is_empty() {
                name.to_string()
            } else {
                format!("{base}/{name}")
            });
        }
        let ops = self.storage.list_pending_changes()?;
        if let Some(parent_op) = ops
            .iter()
            .rev()
            .find(|op| op.item_id.as_deref() == Some(pid))
        {
            if let Some(base) = parent_op.local_path.as_deref() {
                let trimmed = base.trim_matches('/');
                return Ok(if trimmed.is_empty() {
                    name.to_string()
                } else {
                    format!("{trimmed}/{name}")
                });
            }
        }
        Ok(name.to_string())
    }

    fn resolve_item_context(
        &self,
        item_id: &str,
        all_ops: &[PendingChangeRecord],
    ) -> Result<ItemContext> {
        let remote = self.storage.get_remote_item(item_id)?;
        let mut parent_id = remote
            .as_ref()
            .and_then(|r| normalize_optional_id(Some(r.parent_id.as_str())));
        let mut name = remote.as_ref().map(|r| r.name.clone());
        let mut local_path = remote.as_ref().map(|r| r.path.clone());
        let mut expected_etag = remote.as_ref().and_then(|r| r.write_etag.clone());

        if expected_etag.is_none() {
            if let Some(off) = self.storage.get_offline_file(item_id)? {
                expected_etag = off.write_etag;
            }
        }

        // Overlay queued offline renames/moves/creates on top of the cached snapshot so
        // subsequent offline ops see the up-to-date local parent/name/path.
        for op in all_ops {
            if op.item_id.as_deref() != Some(item_id) {
                continue;
            }
            match op.op.as_str() {
                OP_CREATE_FILE | OP_CREATE_FOLDER => {
                    parent_id = op.parent_id.clone();
                    name = op.name.clone();
                    local_path = op.local_path.clone();
                    expected_etag = None;
                }
                OP_RENAME => {
                    name = op.name.clone();
                    if op.local_path.is_some() {
                        local_path = op.local_path.clone();
                    }
                }
                OP_MOVE => {
                    parent_id = op.destination_parent_id.clone();
                    if op.local_path.is_some() {
                        local_path = op.local_path.clone();
                    }
                }
                _ => {}
            }
        }

        Ok(ItemContext {
            parent_id,
            name,
            local_path,
            expected_etag,
        })
    }

    fn is_item_folder(&self, item_id: &str, all_ops: &[PendingChangeRecord]) -> Result<bool> {
        if let Some(remote) = self.storage.get_remote_item(item_id)? {
            return Ok(remote.kind == "folder");
        }
        Ok(all_ops
            .iter()
            .any(|op| op.item_id.as_deref() == Some(item_id) && op.op == OP_CREATE_FOLDER))
    }

    fn find_existing_file_in_parent(
        &self,
        parent_id: Option<&str>,
        target_name: &str,
        exclude_item_id: Option<&str>,
        all_ops: &[PendingChangeRecord],
    ) -> Result<Option<String>> {
        let parent_key = parent_id.unwrap_or("");
        for child in self.storage.list_remote_children(parent_key)? {
            if child.kind == "file"
                && Some(child.id.as_str()) != exclude_item_id
                && child.name.eq_ignore_ascii_case(target_name)
            {
                // Make sure this file wasn't already queued for rename/move/trash away.
                let moved_or_trashed = all_ops.iter().any(|op| {
                    op.item_id.as_deref() == Some(child.id.as_str())
                        && matches!(op.op.as_str(), OP_RENAME | OP_MOVE | OP_TRASH)
                });
                if !moved_or_trashed {
                    return Ok(Some(child.id));
                }
            }
        }

        // Also check already-queued local files in the same parent!
        for op in all_ops {
            if op.op == OP_CREATE_FILE
                && op.item_id.as_deref() != exclude_item_id
                && op.parent_id.as_deref().unwrap_or("") == parent_key
                && op
                    .name
                    .as_deref()
                    .is_some_and(|n| n.eq_ignore_ascii_case(target_name))
            {
                return Ok(op.item_id.clone());
            }
        }
        Ok(None)
    }
}

struct ItemContext {
    parent_id: Option<String>,
    name: Option<String>,
    local_path: Option<String>,
    expected_etag: Option<String>,
}

enum UploadExecution {
    Committed {
        item: Box<RemoteDriveItem>,
        used_tus: bool,
    },
    Partial {
        tus_upload_id: String,
        offset: u64,
        total_bytes: u64,
    },
}

/// Pure causal dependency scheduler: selects the earliest runnable `PendingChangeRecord`
/// while guaranteeing that a paused conflict, Trash-impact hold, or failure on one item
/// or subtree NEVER blocks independent subtrees.
pub fn select_next_runnable_op(
    ops: &[PendingChangeRecord],
    conflicts: &[ConflictRecord],
    remote_items: &[RemoteDriveItem],
) -> Option<PendingChangeRecord> {
    let conflicted_items: BTreeSet<&str> = conflicts.iter().map(|c| c.item_id.as_str()).collect();
    let existing_op_ids: BTreeSet<&str> = ops.iter().map(|o| o.id.as_str()).collect();

    // Build parent map combining remote snapshot + queued folder/file creations/moves
    // so ancestor checks work transitively for both existing and locally-created subtrees.
    let mut parent_map: BTreeMap<&str, &str> = BTreeMap::new();
    for item in remote_items {
        if !item.parent_id.is_empty() {
            parent_map.insert(item.id.as_str(), item.parent_id.as_str());
        }
    }
    for op in ops {
        if let Some(id) = op.item_id.as_deref() {
            if let Some(pid) = op.parent_id.as_deref().filter(|s| !s.is_empty()) {
                parent_map.entry(id).or_insert(pid);
            }
        }
    }

    let mut pending_items_before: BTreeSet<&str> = BTreeSet::new();
    let mut pending_paths_before: BTreeSet<String> = BTreeSet::new();
    let mut pending_parents_names_before: BTreeSet<(String, String)> = BTreeSet::new();

    for op in ops {
        let runnable_state = matches!(
            op.state.as_str(),
            STATE_QUEUED | STATE_IN_PROGRESS | STATE_WAITING_JOB
        );
        let mut blocked = !runnable_state;

        if !blocked {
            // 1. Explicit depends_on predecessors still in queue.
            if op
                .depends_on
                .iter()
                .any(|dep| existing_op_ids.contains(dep.as_str()))
            {
                blocked = true;
            }
        }

        if !blocked {
            // 2. Any referenced item or ancestor has an unresolved conflict OR an earlier
            //    pending op in the queue.
            let mut touched_ids: Vec<&str> = Vec::new();
            if let Some(id) = op.item_id.as_deref().filter(|s| !s.is_empty()) {
                touched_ids.push(id);
            }
            if let Some(pid) = op.parent_id.as_deref().filter(|s| !s.is_empty()) {
                touched_ids.push(pid);
            }
            if let Some(dpid) = op
                .destination_parent_id
                .as_deref()
                .filter(|s| !s.is_empty())
            {
                touched_ids.push(dpid);
            }

            'outer: for start_id in touched_ids {
                if is_local_temp_id(start_id) {
                    // Only the op creating this temp_id (create_folder/create_file) may run
                    // while its own item_id is a temp_id; parent/dest/subsequent ops must wait!
                    let is_own_creator = op.item_id.as_deref() == Some(start_id)
                        && matches!(op.op.as_str(), OP_CREATE_FOLDER | OP_CREATE_FILE);
                    if !is_own_creator {
                        blocked = true;
                        break 'outer;
                    }
                }

                let mut cur = Some(start_id);
                let mut seen = BTreeSet::new();
                while let Some(node) = cur {
                    if !seen.insert(node) {
                        break;
                    }
                    if conflicted_items.contains(node) || pending_items_before.contains(node) {
                        blocked = true;
                        break 'outer;
                    }
                    cur = parent_map.get(node).copied();
                }
            }
        }

        if !blocked {
            // 3. Same-path / same-parent-and-name ordering (e.g. rename/trash freeing a name
            //    before a create/rename/move claims it).
            if let Some(lp) = op.local_path.as_deref() {
                if pending_paths_before.contains(&lp.to_ascii_lowercase()) {
                    blocked = true;
                }
            }
            if !blocked {
                if let Some(name) = op.name.as_deref() {
                    let parent_key = op
                        .destination_parent_id
                        .as_deref()
                        .or(op.parent_id.as_deref())
                        .unwrap_or("")
                        .to_string();
                    if pending_parents_names_before
                        .contains(&(parent_key, name.to_ascii_lowercase()))
                    {
                        blocked = true;
                    }
                }
            }
        }

        if !blocked {
            return Some(op.clone());
        }

        // Record this earlier op so later ops depending on its item, path, or name wait.
        if let Some(id) = op.item_id.as_deref().filter(|s| !s.is_empty()) {
            pending_items_before.insert(id);
        }
        if let Some(lp) = op.local_path.as_deref().filter(|s| !s.is_empty()) {
            pending_paths_before.insert(lp.to_ascii_lowercase());
        }
        if let Some(name) = op.name.as_deref().filter(|s| !s.is_empty()) {
            let parent_key = op
                .destination_parent_id
                .as_deref()
                .or(op.parent_id.as_deref())
                .unwrap_or("")
                .to_string();
            pending_parents_names_before.insert((parent_key, name.to_ascii_lowercase()));
        }
    }

    None
}

/// Formats the conflict sibling filename used by **Keep both** (ADR-0039):
/// `<name> (Conflict from <device> <YYYY-MM-DD>).<ext>` (with UTF-8-safe 255-byte
/// bounding and optional collision attempt suffix ` (2)`, ` (3)`, ...).
pub fn format_conflict_copy_name(
    original_name: &str,
    device_name: Option<&str>,
    date_yyyy_mm_dd: &str,
    attempt: usize,
) -> String {
    let device = sanitize_conflict_device_name(device_name);
    let suffix = if attempt == 0 {
        format!(" (Conflict from {device} {date_yyyy_mm_dd})")
    } else {
        format!(
            " (Conflict from {device} {date_yyyy_mm_dd}) ({})",
            attempt + 1
        )
    };

    let (stem, ext) = split_filename_extension(original_name);
    let ext = if ext.len() + suffix.len() >= 255 {
        ""
    } else {
        ext
    };
    let stem = if ext.is_empty() { original_name } else { stem };
    let max_stem = 255usize.saturating_sub(suffix.len() + ext.len());
    let truncated_stem = truncate_utf8_bytes(stem, max_stem);
    format!("{truncated_stem}{suffix}{ext}")
}

fn sanitize_conflict_device_name(raw: Option<&str>) -> String {
    let input = raw.unwrap_or("").trim();
    let mut out = String::new();
    let mut prev_space = false;
    for ch in input.chars() {
        let safe = if ch.is_control()
            || matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
        {
            ' '
        } else {
            ch
        };
        if safe.is_whitespace() {
            if !prev_space && !out.is_empty() {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(safe);
            prev_space = false;
        }
        if out.len() >= 64 {
            break;
        }
    }
    let trimmed = out.trim();
    if trimmed.is_empty() {
        "this device".to_string()
    } else {
        trimmed.to_string()
    }
}

fn split_filename_extension(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        Some(idx) if idx > 0 && idx + 1 < name.len() => (&name[..idx], &name[idx..]),
        _ => (name, ""),
    }
}

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut idx = max_bytes;
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    &s[..idx]
}

/// Converts a Unix timestamp (seconds since 1970-01-01T00:00:00Z) to UTC `YYYY-MM-DD`
/// using Howard Hinnant's exact civil-from-days algorithm.
pub fn format_unix_date_utc(unix_secs: i64) -> String {
    let days = unix_secs.div_euclid(86_400);
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(m <= 2);
    format!("{year:04}-{m:02}-{d:02}")
}

/// Parses an RFC 3339 timestamp (`YYYY-MM-DDTHH:MM:SS(.frac)?(Z|[+-]HH:MM)`) into Unix seconds.
pub fn parse_rfc3339_unix_secs(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.len() < 20 {
        return None;
    }
    let bytes = s.as_bytes();
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || (bytes[10] != b'T' && bytes[10] != b't' && bytes[10] != b' ')
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }
    let year: i64 = s[0..4].parse().ok()?;
    let month: u32 = s[5..7].parse().ok()?;
    let day: u32 = s[8..10].parse().ok()?;
    let hour: i64 = s[11..13].parse().ok()?;
    let minute: i64 = s[14..16].parse().ok()?;
    let second: i64 = s[17..19].parse().ok()?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }

    let mut rest = &s[19..];
    if let Some(after_dot) = rest.strip_prefix('.') {
        let frac_len = after_dot.bytes().take_while(|b| b.is_ascii_digit()).count();
        if frac_len == 0 {
            return None;
        }
        rest = &after_dot[frac_len..];
    }

    let offset_secs: i64 = if rest.eq_ignore_ascii_case("Z") {
        0
    } else if rest.len() == 6 && (rest.starts_with('+') || rest.starts_with('-')) {
        let sign = if rest.starts_with('+') { 1 } else { -1 };
        if rest.as_bytes()[3] != b':' {
            return None;
        }
        let oh: i64 = rest[1..3].parse().ok()?;
        let om: i64 = rest[4..6].parse().ok()?;
        if !(0..=23).contains(&oh) || !(0..=59).contains(&om) {
            return None;
        }
        sign * (oh * 3600 + om * 60)
    } else {
        return None;
    };

    let days = days_from_civil(year, month, day);
    let secs = days * 86_400 + hour * 3600 + minute * 60 + second - offset_secs;
    Some(secs)
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = year - i64::from(month <= 2);
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = u64::from(month);
    let d = u64::from(day);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

fn validate_item_name(name: &str) -> Result<String> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
    {
        return Err(DriveError::InvalidConfig(format!(
            "invalid Drive item name: {name:?}"
        )));
    }
    Ok(trimmed.to_string())
}

fn normalize_optional_id(id: Option<&str>) -> Option<String> {
    id.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn new_op_id() -> String {
    format!("pch_{}", uuid::Uuid::new_v4().simple())
}

fn new_local_temp_id() -> String {
    format!("{LOCAL_TEMP_ID_PREFIX}{}", uuid::Uuid::new_v4().simple())
}

fn new_conflict_id() -> String {
    format!("cnf_{}", uuid::Uuid::new_v4().simple())
}

fn sha256_bytes_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

fn sha256_file_hex(path: &Path) -> Result<String> {
    let mut f = File::open(path).map_err(|source| DriveError::Io {
        path: path.to_path_buf(),
        source,
    })?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf).map_err(|source| DriveError::Io {
            path: path.to_path_buf(),
            source,
        })?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

fn read_file_slice(path: &Path, offset: u64, len: usize) -> Result<Vec<u8>> {
    if len == 0 {
        return Ok(Vec::new());
    }
    let mut f = File::open(path).map_err(|source| DriveError::Io {
        path: path.to_path_buf(),
        source,
    })?;
    f.seek(SeekFrom::Start(offset))
        .map_err(|source| DriveError::Io {
            path: path.to_path_buf(),
            source,
        })?;
    let mut buf = vec![0u8; len];
    f.read_exact(&mut buf).map_err(|source| DriveError::Io {
        path: path.to_path_buf(),
        source,
    })?;
    Ok(buf)
}

fn set_file_readonly(path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o444)).map_err(|source| {
            DriveError::Io {
                path: path.to_path_buf(),
                source,
            }
        })?;
    }
    #[cfg(not(unix))]
    {
        let mut perms = fs::metadata(path)
            .map_err(|source| DriveError::Io {
                path: path.to_path_buf(),
                source,
            })?
            .permissions();
        perms.set_readonly(true);
        fs::set_permissions(path, perms).map_err(|source| DriveError::Io {
            path: path.to_path_buf(),
            source,
        })?;
    }
    Ok(())
}

fn make_writable_and_remove(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if !meta.is_dir() {
                    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
                }
            }
            #[cfg(not(unix))]
            {
                if !meta.is_dir() {
                    let mut perms = meta.permissions();
                    perms.set_readonly(false);
                    let _ = fs::set_permissions(path, perms);
                }
            }
            fs::remove_file(path).map_err(|source| DriveError::Io {
                path: path.to_path_buf(),
                source,
            })
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(source) => Err(DriveError::Io {
            path: path.to_path_buf(),
            source,
        }),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use crate::config::{AccountKey, DeviceMetadata, DriveClientConfig, InstanceUrl};
    use crate::storage::StorageRoots;

    struct FixedClock(i64);
    impl Clock for FixedClock {
        fn now_unix_secs(&self) -> i64 {
            self.0
        }
    }

    fn make_engine(base_url: &str, now_secs: i64) -> (tempfile::TempDir, OfflineWriteEngine) {
        let tmp = tempfile::tempdir().unwrap();
        let url = InstanceUrl::parse(base_url).unwrap();
        let key = AccountKey::new(url.clone(), "usr_1").unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let storage = Arc::new(AccountStorage::open(&roots, &key).unwrap());
        let content_store: Arc<dyn ContentStore> =
            Arc::new(LocalContentStore::new(storage.paths().clone()));
        let client = DriveHttpClient::new(
            DriveClientConfig::new(url)
                .with_device(DeviceMetadata::current("ThinkPad-X1", "0.1.0-test")),
        )
        .unwrap();
        let engine = OfflineWriteEngine::with_clock(
            client,
            storage,
            content_store,
            ReplayConfig::default(),
            Arc::new(FixedClock(now_secs)),
        );
        (tmp, engine)
    }

    #[test]
    fn conflict_copy_name_formats_extensions_dotfiles_devices_and_dates() {
        assert_eq!(
            format_unix_date_utc(1_797_984_000), // 2026-12-23T00:00:00Z
            "2026-12-23"
        );
        assert_eq!(
            parse_rfc3339_unix_secs("2026-12-23T00:00:00Z"),
            Some(1_797_984_000)
        );
        assert_eq!(
            parse_rfc3339_unix_secs("2026-12-23T02:00:00.500+02:00"),
            Some(1_797_984_000)
        );

        assert_eq!(
            format_conflict_copy_name("budget.xlsx", Some("ThinkPad X1"), "2026-12-23", 0),
            "budget (Conflict from ThinkPad X1 2026-12-23).xlsx"
        );
        assert_eq!(
            format_conflict_copy_name("budget.xlsx", Some("ThinkPad/X1:Home"), "2026-12-23", 1),
            "budget (Conflict from ThinkPad X1 Home 2026-12-23) (2).xlsx"
        );
        assert_eq!(
            format_conflict_copy_name("Makefile", Some("Laptop"), "2026-12-23", 0),
            "Makefile (Conflict from Laptop 2026-12-23)"
        );
        assert_eq!(
            format_conflict_copy_name(".env", Some("Laptop"), "2026-12-23", 0),
            ".env (Conflict from Laptop 2026-12-23)"
        );
        assert_eq!(
            format_conflict_copy_name(".eslintrc.json", Some("Laptop"), "2026-12-23", 0),
            ".eslintrc (Conflict from Laptop 2026-12-23).json"
        );
    }

    #[test]
    fn atomic_temp_write_and_rename_coalesces_into_in_place_edit_preserving_item_id() {
        let (_tmp, engine) = make_engine("http://127.0.0.1:9", 1_797_984_000);
        engine
            .storage()
            .replace_remote_tree(
                &[RemoteDriveItem {
                    id: "itm_shared_doc".to_string(),
                    parent_id: String::new(),
                    name: "notes.md".to_string(),
                    kind: "file".to_string(),
                    size_bytes: 5,
                    modified_at: Some("2026-12-22T10:00:00Z".to_string()),
                    path: "notes.md".to_string(),
                    mime_type: Some("text/markdown".to_string()),
                    write_etag: Some("\"etag-orig\"".to_string()),
                    content_sha256: Some(sha256_bytes_hex(b"hello")),
                    last_modified_device_name: None,
                    last_modified_source: None,
                    starred: false,
                    hidden: false,
                }],
                10,
            )
            .unwrap();

        // Editor writes atomic temp file and renames it onto existing `notes.md`.
        let temp_op = engine
            .queue_create_file(None, ".notes.md.tmp.999", b"updated via atomic save")
            .unwrap();
        let temp_id = temp_op.item_id.clone().unwrap();
        let coalesced = engine.queue_rename(&temp_id, "notes.md").unwrap();

        assert_eq!(coalesced.op, OP_EDIT);
        assert_eq!(coalesced.item_id.as_deref(), Some("itm_shared_doc"));
        assert_eq!(
            coalesced.expected_write_etag.as_deref(),
            Some("\"etag-orig\"")
        );
        assert_eq!(
            coalesced.local_sha256.as_deref(),
            Some(sha256_bytes_hex(b"updated via atomic save").as_str())
        );

        // Temp create op and its temp staged file were discarded completely!
        let remaining = engine.storage().list_pending_changes().unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id, coalesced.id);
    }

    #[test]
    fn causal_scheduler_unblocks_independent_subtrees_behind_stuck_conflict() {
        let (_tmp, engine) = make_engine("http://127.0.0.1:9", 1_797_984_000);
        engine
            .storage()
            .replace_remote_tree(
                &[
                    RemoteDriveItem {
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
                    },
                    RemoteDriveItem {
                        id: "itm_a1".to_string(),
                        parent_id: "fld_a".to_string(),
                        name: "a.md".to_string(),
                        kind: "file".to_string(),
                        size_bytes: 4,
                        modified_at: None,
                        path: "FolderA/a.md".to_string(),
                        mime_type: None,
                        write_etag: Some("\"etag-a1\"".to_string()),
                        content_sha256: None,
                        last_modified_device_name: None,
                        last_modified_source: None,
                        starred: false,
                        hidden: false,
                    },
                    RemoteDriveItem {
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
                    },
                ],
                1,
            )
            .unwrap();

        let mut edit_a = engine.queue_edit_file("itm_a1", b"mine-a").unwrap();
        let _rename_a = engine.queue_rename("itm_a1", "a-renamed.md").unwrap();
        let create_b = engine
            .queue_create_file(Some("fld_b"), "b.md", b"independent-b")
            .unwrap();

        // Mark edit_a as paused in conflict -> rename_a MUST stay blocked, create_b MUST run!
        edit_a.state = STATE_CONFLICT.to_string();
        engine.storage().upsert_pending_change(&edit_a).unwrap();
        engine
            .storage()
            .upsert_conflict(&ConflictRecord {
                id: "cnf_a".to_string(),
                item_id: "itm_a1".to_string(),
                local_path: "FolderA/a.md".to_string(),
                reason: CONFLICT_REASON_VERSION.to_string(),
                created_at: 100,
                pending_change_id: Some(edit_a.id.clone()),
                ..Default::default()
            })
            .unwrap();

        let next = engine
            .next_runnable_op()
            .unwrap()
            .expect("independent subtree op must be runnable");
        assert_eq!(next.id, create_b.id);
    }

    #[test]
    fn ignored_paths_are_rejected_from_offline_queue_while_obsidian_is_accepted() {
        let (_tmp, engine) = make_engine("http://127.0.0.1:9", 1_797_984_000);
        assert!(engine.queue_create_file(None, ".DS_Store", b"x").is_err());
        assert!(engine.queue_create_folder(None, ".git").is_err());
        assert!(engine
            .queue_create_file(None, ".~lock.budget.ods#", b"x")
            .is_err());

        let obs = engine.queue_create_folder(None, ".obsidian").unwrap();
        let app_json = engine
            .queue_create_file(obs.item_id.as_deref(), "app.json", b"{}")
            .unwrap();
        assert_eq!(app_json.local_path.as_deref(), Some(".obsidian/app.json"));
    }

    #[tokio::test]
    async fn scripted_tus_offset_mismatch_recovers_via_head_and_commits() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen_requests = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let seen_clone = Arc::clone(&seen_requests);

        struct MockResp {
            status: &'static str,
            headers: Vec<(&'static str, &'static str)>,
            body: String,
        }

        tokio::spawn(async move {
            let responses = vec![
                // 1. POST /api/v1/uploads -> 201 Created
                MockResp {
                    status: "201 Created",
                    headers: vec![
                        ("Location", "/api/v1/uploads/upl_test1"),
                        ("Upload-Offset", "0"),
                        ("Tus-Resumable", "1.0.0"),
                    ],
                    body: String::new(),
                },
                // 2. PATCH chunk 1 (0..4) -> 409 upload_offset_mismatch (server already at offset 4!)
                MockResp {
                    status: "409 Conflict",
                    headers: vec![
                        ("Content-Type", "application/problem+json"),
                        ("Upload-Offset", "4"),
                    ],
                    body: r#"{"code":"upload_offset_mismatch","detail":"stale","upload_offset":4}"#
                        .to_string(),
                },
                // 3. HEAD /api/v1/uploads/upl_test1 -> confirms Upload-Offset: 4
                MockResp {
                    status: "200 OK",
                    headers: vec![
                        ("Upload-Offset", "4"),
                        ("Upload-Length", "8"),
                        ("Tus-Resumable", "1.0.0"),
                    ],
                    body: String::new(),
                },
                // 4. PATCH chunk 2 (4..8) -> 204 No Content with committed item & ETag
                MockResp {
                    status: "204 No Content",
                    headers: vec![
                        ("Upload-Offset", "8"),
                        ("X-Outpost-Item-Id", "itm_tus_1"),
                        ("ETag", "\"etag-tus-1\""),
                        ("Tus-Resumable", "1.0.0"),
                    ],
                    body: String::new(),
                },
                // 5. GET /api/v1/drive/items/itm_tus_1 -> full item metadata
                MockResp {
                    status: "200 OK",
                    headers: vec![("Content-Type", "application/json")],
                    body: r#"{"id":"itm_tus_1","parent_id":"","name":"big.bin","kind":"file","size_bytes":8,"path":"big.bin","write_etag":"\"etag-tus-1\""}"#.to_string(),
                },
            ];

            for r in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                seen_clone
                    .lock()
                    .unwrap()
                    .push(req.lines().next().unwrap_or("").to_string());
                let mut head = format!(
                    "HTTP/1.1 {}\r\nContent-Length: {}\r\nConnection: close\r\n",
                    r.status,
                    r.body.len()
                );
                for (k, v) in r.headers {
                    head.push_str(&format!("{k}: {v}\r\n"));
                }
                head.push_str("\r\n");
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(r.body.as_bytes()).await;
                let _ = stream.shutdown().await;
            }
        });

        let (_tmp, mut engine) = make_engine(&format!("http://{addr}"), 1_797_984_000);
        engine.set_config(ReplayConfig {
            simple_upload_max_bytes: 2,
            tus_chunk_bytes: 4,
            ..ReplayConfig::default()
        });

        let _op = engine
            .queue_create_file(None, "big.bin", b"01234567")
            .unwrap();
        let outcome = engine.replay_next("tok").await.unwrap();
        assert!(matches!(
            outcome,
            ReplayStepOutcome::Completed {
                item_id: Some(ref id),
                used_tus: true,
                ..
            } if id == "itm_tus_1"
        ));
        let recorded = seen_requests.lock().unwrap().clone();
        assert_eq!(recorded.len(), 5);
        assert!(recorded[0].starts_with("POST /api/v1/uploads"));
        assert!(recorded[1].starts_with("PATCH /api/v1/uploads/upl_test1"));
        assert!(recorded[2].starts_with("HEAD /api/v1/uploads/upl_test1"));
        assert!(recorded[3].starts_with("PATCH /api/v1/uploads/upl_test1"));
        assert!(recorded[4].starts_with("GET /api/v1/drive/items/itm_tus_1"));
    }

    #[tokio::test]
    async fn scripted_412_without_content_sha256_self_heals_on_identical_bytes() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        struct MockBinResp {
            status: &'static str,
            headers: Vec<(&'static str, &'static str)>,
            body: Vec<u8>,
        }

        tokio::spawn(async move {
            let responses = vec![
                // 1. Simple upload edit -> 412 version_conflict
                MockBinResp {
                    status: "412 Precondition Failed",
                    headers: vec![("Content-Type", "application/problem+json")],
                    body: br#"{"code":"version_conflict","detail":"stale","etag":"\"etag-v2\""}"#
                        .to_vec(),
                },
                // 2. GET item metadata (WITHOUT content_sha256, simulating legacy S3 object!)
                MockBinResp {
                    status: "200 OK",
                    headers: vec![("Content-Type", "application/json")],
                    body: br#"{"id":"itm_1","parent_id":"","name":"same.md","kind":"file","size_bytes":14,"path":"same.md","write_etag":"\"etag-v2\""}"#.to_vec(),
                },
                // 3. GET download -> identical bytes!
                MockBinResp {
                    status: "200 OK",
                    headers: vec![("Content-Type", "application/octet-stream")],
                    body: b"identical text".to_vec(),
                },
            ];
            for r in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 4096];
                let _ = stream.read(&mut buf).await;
                let mut head = format!(
                    "HTTP/1.1 {}\r\nContent-Length: {}\r\nConnection: close\r\n",
                    r.status,
                    r.body.len()
                );
                for (k, v) in r.headers {
                    head.push_str(&format!("{k}: {v}\r\n"));
                }
                head.push_str("\r\n");
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(&r.body).await;
                let _ = stream.shutdown().await;
            }
        });

        let (_tmp, engine) = make_engine(&format!("http://{addr}"), 1_797_984_000);
        engine
            .storage()
            .replace_remote_tree(
                &[RemoteDriveItem {
                    id: "itm_1".to_string(),
                    parent_id: String::new(),
                    name: "same.md".to_string(),
                    kind: "file".to_string(),
                    size_bytes: 14,
                    modified_at: None,
                    path: "same.md".to_string(),
                    mime_type: None,
                    write_etag: Some("\"etag-v1\"".to_string()),
                    content_sha256: None,
                    last_modified_device_name: None,
                    last_modified_source: None,
                    starred: false,
                    hidden: false,
                }],
                1,
            )
            .unwrap();

        let _edit = engine.queue_edit_file("itm_1", b"identical text").unwrap();
        let _follow_up = engine.queue_rename("itm_1", "same-v2.md").unwrap();

        let outcome = engine.replay_next("tok").await.unwrap();
        assert!(matches!(
            outcome,
            ReplayStepOutcome::SelfHealed {
                ref item_id,
                ref reason,
                ..
            } if item_id == "itm_1" && reason == "identical_bytes"
        ));
        assert!(engine.list_conflicts().unwrap().is_empty());

        // Chained the server's new write_etag ("etag-v2") into the follow-up rename!
        let remaining = engine.storage().list_pending_changes().unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(
            remaining[0].expected_write_etag.as_deref(),
            Some("\"etag-v2\"")
        );
    }
}

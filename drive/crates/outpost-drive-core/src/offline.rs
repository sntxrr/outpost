//! Durable `Pending Changes` queue, atomic temp-write + rename coalescing,
//! causal dependency scheduler, simple + `tus` v1.0 resumable upload replay,
//! `write_etag` chaining, S3 `202 Accepted` job waiting, active Share-Link
//! Trash-impact holds, and first-class conflict resolution (Ticket #1291 / ADR-0039).

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};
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
const MAX_TUS_SESSION_RESTARTS: usize = 1;
const MAX_CONFLICT_COPY_ATTEMPTS: usize = 100;
const JOB_STATUS_TIMED_OUT: &str = "timed_out";

/// Returns `true` when `item_id` is a locally allocated temporary ID awaiting server creation.
pub fn is_local_temp_id(item_id: &str) -> bool {
    item_id.starts_with(LOCAL_TEMP_ID_PREFIX)
}

/// Returns `true` when `err` is a transient network, auth, rate-limit, 5xx, busy, or
/// job-wait timeout error that should leave the `Pending Change` queued/waiting for the
/// next reconnect pass instead of marking the item permanently `failed`.
pub fn is_transient_replay_error(err: &DriveError) -> bool {
    match err {
        DriveError::HttpTransport(_) | DriveError::StorageBusy { .. } | DriveError::Sse(_) => true,
        DriveError::ApiError { status, .. } => {
            matches!(*status, 401 | 408 | 429 | 500..=599)
        }
        DriveError::DriveJobFailed { status, .. } => status == JOB_STATUS_TIMED_OUT,
        _ => false,
    }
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
    /// Resolving a Trash or colliding-item replacement encountered active `Share Link`s
    /// requiring explicit confirmation via [`OfflineWriteEngine::resolve_trash_impact`].
    HeldTrashImpact(ConflictRecord),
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
    /// Permanent per-item errors that marked only the affected op `failed` while allowing
    /// independent subtrees to continue.
    pub failed: Vec<(String, String)>,
    /// Populated when the pass stopped early due to a transient error (network drop, 401,
    /// 429, 5xx, busy timeout, or job-wait timeout) while leaving the op `queued`/`waiting_job`.
    pub stopped_transient_error: Option<String>,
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
    queue_lock: Mutex<()>,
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
        let engine = Self {
            client,
            storage,
            content_store,
            local_content,
            config,
            clock,
            queue_lock: Mutex::new(()),
        };
        let _ = engine.clean_orphaned_temp_files();
        engine
    }

    /// Returns the underlying two-tier storage.
    pub fn storage(&self) -> &Arc<AccountStorage> {
        &self.storage
    }

    /// Returns the active [`ReplayConfig`].
    pub fn config(&self) -> ReplayConfig {
        self.config
    }

    /// Replaces the engine's [`ReplayConfig`].
    pub fn set_config(&mut self, config: ReplayConfig) {
        self.config = config;
    }

    /// Removes orphaned `.tmp` staging files in `staged/` and `conflicts/` left behind
    /// by an interrupted write.
    pub fn clean_orphaned_temp_files(&self) -> Result<()> {
        for dir in [
            &self.storage.paths().staged_dir,
            &self.storage.paths().conflicts_dir,
        ] {
            let entries = match fs::read_dir(dir) {
                Ok(rd) => rd,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(source) => {
                    return Err(DriveError::Io {
                        path: dir.clone(),
                        source,
                    });
                }
            };
            for entry in entries.flatten() {
                let name = entry.file_name();
                let s = name.to_string_lossy();
                if s.starts_with('.') && s.ends_with(".tmp") {
                    let _ = make_writable_and_remove(&entry.path());
                }
            }
        }
        Ok(())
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

    fn lock_queue(&self) -> Result<std::sync::MutexGuard<'_, ()>> {
        self.queue_lock
            .lock()
            .map_err(|_| DriveError::StorageDb("offline queue mutex poisoned".to_string()))
    }

    /// Resolves any previously mapped `local_...` temporary ID to its assigned server ID
    /// (following transitive mappings safely).
    fn resolve_mapped_id(&self, id: &str) -> Result<String> {
        let mut current = id.trim().to_string();
        let mut seen = BTreeSet::new();
        while is_local_temp_id(&current) && seen.insert(current.clone()) {
            match self.storage.resolve_temp_id(&current)? {
                Some(mapped) => current = mapped,
                None => break,
            }
        }
        Ok(current)
    }

    fn resolve_optional_mapped_id(&self, id: Option<&str>) -> Result<Option<String>> {
        match normalize_optional_id(id) {
            Some(raw) => Ok(Some(self.resolve_mapped_id(&raw)?)),
            None => Ok(None),
        }
    }

    /// Re-queues a previously `failed` `Pending Change` with a fresh `Idempotency-Key`
    /// so the user or daemon can retry it without replaying a stale 24-hour idempotency response.
    pub fn retry_failed_op(&self, op_id: &str) -> Result<PendingChangeRecord> {
        self.ensure_writable()?;
        let _guard = self.lock_queue()?;
        let mut op =
            self.storage
                .get_pending_change(op_id)?
                .ok_or_else(|| DriveError::ItemNotFound {
                    item_id: op_id.to_string(),
                })?;
        if op.state != STATE_FAILED {
            return Ok(op);
        }
        op.state = STATE_QUEUED.to_string();
        op.last_error = None;
        op.active_job_id = None;
        op.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
        self.storage.upsert_pending_change(&op)?;
        self.storage
            .get_pending_change(&op.id)?
            .ok_or_else(|| DriveError::StorageDb("retried pending change vanished".to_string()))
    }

    /// Re-queues all `failed` `Pending Changes` with fresh `Idempotency-Key`s.
    pub fn retry_all_failed(&self) -> Result<usize> {
        self.ensure_writable()?;
        let _guard = self.lock_queue()?;
        let mut count = 0usize;
        for mut op in self.storage.list_pending_changes()? {
            if op.state == STATE_FAILED {
                op.state = STATE_QUEUED.to_string();
                op.last_error = None;
                op.active_job_id = None;
                op.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
                self.storage.upsert_pending_change(&op)?;
                count += 1;
            }
        }
        Ok(count)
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
        let _guard = self.lock_queue()?;
        let name = validate_item_name(name)?;
        let parent_id_norm = self.resolve_optional_mapped_id(parent_id)?;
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
        let _guard = self.lock_queue()?;
        let name = validate_item_name(name)?;
        let parent_id_norm = self.resolve_optional_mapped_id(parent_id)?;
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
    /// Coalesces consecutive back-to-back **queued** (not yet uploading) edits using a
    /// unique staged payload filename + compare-and-set on `state = 'queued'`, so an edit
    /// saved concurrently while an earlier upload is `in_progress` is NEVER lost.
    pub fn queue_edit_file(&self, item_id: &str, bytes: &[u8]) -> Result<PendingChangeRecord> {
        self.ensure_writable()?;
        let _guard = self.lock_queue()?;
        self.queue_edit_file_locked(item_id, bytes, None)
    }

    fn queue_edit_file_locked(
        &self,
        raw_item_id: &str,
        bytes: &[u8],
        drop_queued_temp_op_id: Option<&str>,
    ) -> Result<PendingChangeRecord> {
        let item_id = self.resolve_mapped_id(raw_item_id)?;
        if item_id.is_empty() {
            return Err(DriveError::InvalidConfig(
                "item_id must not be empty for edit".to_string(),
            ));
        }

        let all_ops = self.storage.list_pending_changes()?;
        let latest_for_item = all_ops
            .iter()
            .rev()
            .find(|op| op.item_id.as_deref() == Some(item_id.as_str()));

        // Coalesce when the latest op for this item is `queued` or `failed`
        // (never touching an `in_progress` upload) and is a `create_file` or `edit`.
        // Requeueing a `failed` op with updated bytes and a fresh `Idempotency-Key`
        // ensures subsequent saves are never deadlocked behind an earlier failed op.
        if let Some(prev) = latest_for_item {
            if matches!(prev.state.as_str(), STATE_QUEUED | STATE_FAILED)
                && (prev.op == OP_CREATE_FILE || prev.op == OP_EDIT)
            {
                let (rel_staged, sha256_hex) = self.stage_payload_bytes(&prev.id, bytes)?;
                let old_payload = prev.payload_path.clone();
                let mut updated = prev.clone();
                updated.state = STATE_QUEUED.to_string();
                updated.payload_path = Some(rel_staged);
                updated.local_sha256 = Some(sha256_hex);
                updated.local_size_bytes = Some(bytes.len() as u64);
                updated.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
                updated.tus_upload_id = None;
                updated.tus_offset = 0;
                updated.active_job_id = None;
                updated.last_error = None;
                let (stored, _dropped) = self.storage.atomic_commit_edit_and_drop_queued_temp(
                    &updated,
                    true,
                    drop_queued_temp_op_id,
                )?;
                // Remove superseded staged file ONLY if we actually coalesced into `prev.id`.
                if stored.id == prev.id {
                    if let Some(old_rel) = old_payload.as_deref() {
                        let _ = self.remove_durable_rel_file(old_rel);
                    }
                }
                // Requeue any earlier failed ops for this same item so this coalesced op
                // is never blocked behind an earlier failed create/rename/move.
                self.requeue_failed_ops_for_item_locked(&item_id, Some(&stored.id))?;
                return Ok(stored);
            }
        }

        // Requeue any earlier failed ops for this item before appending a new edit so
        // the new edit cannot deadlock behind a failed preceding op.
        self.requeue_failed_ops_for_item_locked(&item_id, None)?;

        let ItemContext {
            parent_id,
            name,
            local_path,
            expected_etag,
        } = self.resolve_item_context(&item_id, &all_ops)?;
        let op_id = new_op_id();
        let (rel_staged, sha256_hex) = self.stage_payload_bytes(&op_id, bytes)?;
        let now = self.clock.now_unix_secs();
        let record = PendingChangeRecord {
            id: op_id,
            item_id: Some(item_id),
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
        let (stored, _dropped) = self.storage.atomic_commit_edit_and_drop_queued_temp(
            &record,
            false,
            drop_queued_temp_op_id,
        )?;
        Ok(stored)
    }

    fn requeue_failed_ops_for_item_locked(
        &self,
        item_id: &str,
        skip_op_id: Option<&str>,
    ) -> Result<()> {
        for mut op in self.storage.list_pending_changes()? {
            if op.state == STATE_FAILED
                && op.item_id.as_deref() == Some(item_id)
                && skip_op_id != Some(op.id.as_str())
            {
                op.state = STATE_QUEUED.to_string();
                op.last_error = None;
                op.active_job_id = None;
                op.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
                self.storage.upsert_pending_change(&op)?;
            }
        }
        Ok(())
    }

    /// Coalesces an atomic editor save (`write temp file -> rename temp onto existing target`)
    /// into an in-place [`OP_EDIT`] on `target_item_id`, preserving `target_item_id`'s stable
    /// server ID, `Share Link`s, and `expected_write_etag`.
    ///
    /// Atomically drops the temp `create_file` when it is still `queued`, or queues a
    /// cleanup `OP_TRASH` if the temp file had already started uploading or committed to
    /// the server, so zero temp-file clutter is left behind.
    pub fn queue_atomic_save(
        &self,
        temp_item_id: Option<&str>,
        target_item_id: &str,
        override_bytes: Option<&[u8]>,
    ) -> Result<PendingChangeRecord> {
        self.ensure_writable()?;
        let _guard = self.lock_queue()?;
        self.queue_atomic_save_locked(temp_item_id, target_item_id, override_bytes)
    }

    fn queue_atomic_save_locked(
        &self,
        temp_item_id: Option<&str>,
        target_item_id: &str,
        override_bytes: Option<&[u8]>,
    ) -> Result<PendingChangeRecord> {
        let resolved_temp_id = match temp_item_id {
            Some(tid) => Some(self.resolve_mapped_id(tid)?),
            None => None,
        };
        let ops = self.storage.list_pending_changes()?;
        let temp_op = resolved_temp_id.as_deref().and_then(|tid| {
            ops.iter()
                .find(|o| o.item_id.as_deref() == Some(tid) && o.op == OP_CREATE_FILE)
                .cloned()
        });

        let payload_bytes = match override_bytes {
            Some(b) => b.to_vec(),
            None => {
                let create_op = temp_op.as_ref().ok_or_else(|| DriveError::ItemNotFound {
                    item_id: resolved_temp_id
                        .clone()
                        .unwrap_or_else(|| "<missing-temp>".to_string()),
                })?;
                let staged_rel = create_op.payload_path.as_deref().ok_or_else(|| {
                    DriveError::InvalidConfig(format!(
                        "temp create_file op {} has no staged payload",
                        create_op.id
                    ))
                })?;
                self.read_durable_rel_file(staged_rel)?
            }
        };

        let temp_is_queued = temp_op.as_ref().is_some_and(|op| op.state == STATE_QUEUED);
        let drop_id = temp_is_queued
            .then(|| temp_op.as_ref().map(|o| o.id.as_str()))
            .flatten();

        let edit_record = self.queue_edit_file_locked(target_item_id, &payload_bytes, drop_id)?;

        if temp_is_queued {
            if let Some(rel) = temp_op.as_ref().and_then(|o| o.payload_path.as_deref()) {
                let _ = self.remove_durable_rel_file(rel);
            }
        } else if let Some(tid) = resolved_temp_id.as_deref() {
            // Temp file was already in_progress or already uploaded to the server ->
            // queue a Trash cleanup for the temp file so it never lingers on the server.
            let _ = self.queue_trash_locked(tid)?;
        }

        Ok(edit_record)
    }

    /// Queues an offline rename durably in `durable.sqlite`.
    ///
    /// Automatically detects desktop editor atomic temp-write + rename patterns:
    /// if `item_id` is a queued local `create_file` (`local_...`) being renamed onto an
    /// existing file with `new_name` in the same parent folder, this transparently coalesces
    /// the temp create + rename into an in-place [`OP_EDIT`] on the existing file, preserving
    /// its stable `item_id` and active `Share Link`s.
    pub fn queue_rename(&self, item_id: &str, new_name: &str) -> Result<PendingChangeRecord> {
        self.ensure_writable()?;
        let _guard = self.lock_queue()?;
        let item_id = self.resolve_mapped_id(item_id)?;
        let new_name = validate_item_name(new_name)?;
        let all_ops = self.storage.list_pending_changes()?;

        // Detect atomic temp-write + rename onto an existing sibling file.
        if is_local_temp_id(&item_id) {
            if let Some(temp_create) = all_ops.iter().find(|op| {
                op.item_id.as_deref() == Some(item_id.as_str()) && op.op == OP_CREATE_FILE
            }) {
                let has_later_ops = all_ops.iter().any(|op| {
                    op.item_id.as_deref() == Some(item_id.as_str()) && op.id != temp_create.id
                });
                if !has_later_ops {
                    if let Some(existing_target_id) = self.find_existing_file_in_parent(
                        temp_create.parent_id.as_deref(),
                        &new_name,
                        Some(item_id.as_str()),
                        &all_ops,
                    )? {
                        return self.queue_atomic_save_locked(
                            Some(item_id.as_str()),
                            &existing_target_id,
                            None,
                        );
                    }
                }
            }
        }

        let ItemContext {
            parent_id,
            expected_etag,
            ..
        } = self.resolve_item_context(&item_id, &all_ops)?;
        let new_local_path = self.compute_child_path(parent_id.as_deref(), &new_name)?;
        if is_ignored_path(&new_local_path) {
            return Err(DriveError::InvalidConfig(format!(
                "renamed path matches built-in Outpost Drive ignore list: {new_local_path}"
            )));
        }

        let is_folder = self.is_item_folder(&item_id, &all_ops)?;
        let op_id = new_op_id();
        let now = self.clock.now_unix_secs();
        let record = PendingChangeRecord {
            id: op_id,
            item_id: Some(item_id),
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
        let _guard = self.lock_queue()?;
        let item_id = self.resolve_mapped_id(item_id)?;
        let dest_norm = self.resolve_optional_mapped_id(destination_parent_id)?;
        let all_ops = self.storage.list_pending_changes()?;
        let ItemContext {
            parent_id: old_parent_id,
            name,
            expected_etag,
            ..
        } = self.resolve_item_context(&item_id, &all_ops)?;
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
        let is_folder = self.is_item_folder(&item_id, &all_ops)?;
        let op_id = new_op_id();
        let now = self.clock.now_unix_secs();
        let record = PendingChangeRecord {
            id: op_id,
            item_id: Some(item_id),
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
    /// If `item_id` was created offline (`local_...`) and has not started uploading to the
    /// server, cancels the entire unsent local subtree (including descendants and conflicts)
    /// cleanly and returns `Ok(None)`. If the local create is already `in_progress`, queues
    /// a real `OP_TRASH` depending on it so the server copy is trashed once the upload lands.
    pub fn queue_trash(&self, item_id: &str) -> Result<Option<PendingChangeRecord>> {
        self.ensure_writable()?;
        let _guard = self.lock_queue()?;
        self.queue_trash_locked(item_id)
    }

    fn queue_trash_locked(&self, raw_item_id: &str) -> Result<Option<PendingChangeRecord>> {
        let item_id = self.resolve_mapped_id(raw_item_id)?;
        let all_ops = self.storage.list_pending_changes()?;

        if is_local_temp_id(&item_id) {
            let root_in_flight = all_ops.iter().any(|op| {
                op.item_id.as_deref() == Some(item_id.as_str())
                    && matches!(op.state.as_str(), STATE_IN_PROGRESS | STATE_WAITING_JOB)
            });

            if !root_in_flight {
                // Collect entire transitive local subtree under item_id so deleting an
                // unsent folder never orphans queued children or dangling conflicts!
                let subtree = collect_pending_subtree_ids(&item_id, &all_ops);
                for op in &all_ops {
                    let in_subtree = op.item_id.as_deref().is_some_and(|id| subtree.contains(id))
                        || op
                            .parent_id
                            .as_deref()
                            .is_some_and(|pid| subtree.contains(pid));
                    if in_subtree
                        && !matches!(op.state.as_str(), STATE_IN_PROGRESS | STATE_WAITING_JOB)
                    {
                        if let Some(rel) = op.payload_path.as_deref() {
                            let _ = self.remove_durable_rel_file(rel);
                        }
                        if let Some(cid) = op.conflict_id.as_deref() {
                            if let Some(c) = self.storage.get_conflict(cid)? {
                                let _ = self.cleanup_conflict_artifacts(&c);
                            }
                        }
                        let _ = self.storage.delete_pending_change(&op.id)?;
                    }
                }
                for sub_id in &subtree {
                    for c in self.storage.list_conflicts_by_item_id(sub_id)? {
                        if c.item_id == *sub_id {
                            let _ = self.cleanup_conflict_artifacts(&c);
                        }
                    }
                }
                return Ok(None);
            }
            // Root local create is already in-flight -> fall through and queue an OP_TRASH
            // that will wait for the create to commit + substitute server_id, then trash it!
        }

        let ItemContext {
            parent_id,
            name,
            local_path,
            expected_etag,
        } = self.resolve_item_context(&item_id, &all_ops)?;
        let is_folder = self.is_item_folder(&item_id, &all_ops)?;
        let op_id = new_op_id();
        let now = self.clock.now_unix_secs();
        let record = PendingChangeRecord {
            id: op_id,
            item_id: Some(item_id),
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
    /// - Transient errors (network drop, 401, 429, 5xx, busy timeout, job-wait timeout)
    ///   leave the op `queued` (or `waiting_job` if an S3 job is active) and stop the pass
    ///   cleanly so reconnecting resumes without losing any work.
    /// - Permanent per-item errors mark only that op `failed` (with a fresh `Idempotency-Key`
    ///   when retried) while independent subtrees continue syncing.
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
                        self.revert_op_after_transient_error(&op_id, &err);
                        return Err(err);
                    }
                    if is_transient_replay_error(&err) {
                        self.revert_op_after_transient_error(&op_id, &err);
                        report.stopped_transient_error = Some(err.to_string());
                        break;
                    }
                    // Permanent per-item failure: mark ONLY this op failed so independent
                    // subtrees continue syncing.
                    if let Ok(Some(mut failed_op)) = self.storage.get_pending_change(&op_id) {
                        failed_op.state = STATE_FAILED.to_string();
                        failed_op.active_job_id = None;
                        failed_op.last_error = Some(err.to_string());
                        let _ = self.storage.upsert_pending_change(&failed_op);
                    }
                    report.failed.push((op_id, err.to_string()));
                }
            }
        }

        Ok(report)
    }

    fn revert_op_after_transient_error(&self, op_id: &str, err: &DriveError) {
        if let Ok(_guard) = self.lock_queue() {
            if let Ok(Some(mut cur)) = self.storage.get_pending_change(op_id) {
                cur.state = if cur.active_job_id.is_some() {
                    STATE_WAITING_JOB.to_string()
                } else {
                    STATE_QUEUED.to_string()
                };
                cur.last_error = Some(err.to_string());
                let _ = self.storage.upsert_pending_change(&cur);
            }
        }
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

        // Atomically claim the op under queue_lock so concurrent queue_edit_file calls
        // cannot coalesce into an in-flight upload.
        {
            let _guard = self.lock_queue()?;
            let Some(latest) = self.storage.get_pending_change(&op.id)? else {
                return Ok(ReplayStepOutcome::NoRunnableOps);
            };
            op = latest;
            if op.state == STATE_QUEUED {
                let mut claimed = op.clone();
                claimed.state = STATE_IN_PROGRESS.to_string();
                claimed.last_error = None;
                let ok = self
                    .storage
                    .update_pending_change_if_state(&claimed, STATE_QUEUED)?;
                if !ok {
                    return Ok(ReplayStepOutcome::NoRunnableOps);
                }
                op = claimed;
            } else if op.state != STATE_IN_PROGRESS {
                return Ok(ReplayStepOutcome::NoRunnableOps);
            }
        }

        let res = match op.op.as_str() {
            OP_CREATE_FOLDER => self.replay_create_folder(access_token, op.clone()).await,
            OP_CREATE_FILE => self.replay_create_file(access_token, op.clone()).await,
            OP_EDIT => self.replay_edit_file(access_token, op.clone(), false).await,
            OP_RENAME => self.replay_rename(access_token, op.clone(), false).await,
            OP_MOVE => self.replay_move(access_token, op.clone(), false).await,
            OP_TRASH => self.replay_trash(access_token, op.clone()).await,
            other => Err(DriveError::InvalidConfig(format!(
                "unsupported pending change operation: {other:?}"
            ))),
        };

        if let Err(ref err) = res {
            if is_transient_replay_error(err)
                || err.is_protocol_too_old()
                || matches!(err, DriveError::AccountLocked { .. })
            {
                self.revert_op_after_transient_error(&op.id, err);
            }
        }
        res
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

        for _attempt in 0..=self.config.max_storage_busy_retries {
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
                    return Ok(ReplayStepOutcome::Completed {
                        op_id: op.id,
                        op: op.op,
                        item_id: Some(folder.id),
                        new_write_etag: folder.write_etag,
                        used_tus: false,
                        waited_job_id: None,
                    });
                }
                Err(DriveError::StorageBusy { .. }) => {
                    self.wait_for_any_active_drive_job(access_token).await?;
                }
                Err(DriveError::NameConflict { message, .. }) => {
                    let conflict = self
                        .hold_name_collision_conflict(
                            access_token,
                            op,
                            temp_id.as_deref(),
                            &message,
                        )
                        .await?;
                    return Ok(ReplayStepOutcome::HeldConflict {
                        op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                        conflict,
                    });
                }
                Err(DriveError::ItemNotFound { .. }) => {
                    let item_key = temp_id.clone().unwrap_or_else(|| op.id.clone());
                    let conflict = self
                        .hold_edit_vs_remote_delete_conflict(
                            op.clone(),
                            &item_key,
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
                "S3 storage remained busy after {} waits while creating folder {name}",
                self.config.max_storage_busy_retries
            ),
        })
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
                true,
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
            Ok(UploadExecution::Committed {
                item,
                committed_etag,
                used_tus,
            }) => {
                // Prefer committed_etag returned atomically by upload/tus so a later concurrent
                // remote edit cannot leak into write_etag chaining!
                let chain_etag = committed_etag.or_else(|| item.write_etag.clone());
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
                    chain_etag.as_deref(),
                )?;
                let _ = self.sync_offline_copy_after_upload(&item, &staged_abs);
                let _ = self.remove_durable_rel_file(&staged_rel);
                Ok(ReplayStepOutcome::Completed {
                    op_id: op.id,
                    op: op.op,
                    item_id: Some(item.id),
                    new_write_etag: chain_etag,
                    used_tus,
                    waited_job_id: None,
                })
            }
            Err(DriveError::NameConflict { message, .. }) => {
                self.handle_create_name_collision(access_token, op, &staged_abs, &message)
                    .await
            }
            Err(DriveError::ItemNotFound { .. }) => {
                // Parent folder was deleted remotely before this file could upload!
                let item_key = op.item_id.clone().unwrap_or_else(|| op.id.clone());
                let conflict = self
                    .hold_edit_vs_remote_delete_conflict(
                        op.clone(),
                        &item_key,
                        op.parent_id.clone(),
                        op.name.clone(),
                    )
                    .await?;
                Ok(ReplayStepOutcome::HeldConflict {
                    op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                    conflict,
                })
            }
            Err(err) => Err(err),
        }
    }

    async fn replay_edit_file(
        &self,
        access_token: &str,
        op: PendingChangeRecord,
        rebase_all_for_item: bool,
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

        // NEVER borrow a potentially-updated cached write_etag when an edit has no recorded
        // baseline: route through conflict detection (which self-heals on identical SHA/bytes
        // or holds a genuine conflict rather than silently clobbering another device's edit).
        let Some(expected_etag) = op.expected_write_etag.clone().filter(|s| !s.is_empty()) else {
            return self
                .handle_edit_version_conflict(
                    access_token,
                    op,
                    &item_id,
                    None,
                    &staged_abs,
                    "missing baseline write_etag for offline edit",
                )
                .await;
        };

        let upload_res = self
            .upload_staged_file(
                access_token,
                &op,
                parent_id.as_deref(),
                &name,
                &staged_abs,
                file_size,
                UploadCollisionPolicy::Replace,
                Some(expected_etag.as_str()),
                true,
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
            Ok(UploadExecution::Committed {
                item,
                committed_etag,
                used_tus,
            }) => {
                let chain_etag = committed_etag.or_else(|| item.write_etag.clone());
                self.storage.upsert_remote_item(&item, None)?;
                self.content_store.on_remote_item_updated(&item)?;
                self.storage.complete_pending_change_and_chain_with_rebase(
                    &op.id,
                    None,
                    Some(&item.id),
                    Some(expected_etag.as_str()),
                    chain_etag.as_deref(),
                    rebase_all_for_item,
                )?;
                let _ = self.sync_offline_copy_after_upload(&item, &staged_abs);
                let _ = self.remove_durable_rel_file(&staged_rel);
                Ok(ReplayStepOutcome::Completed {
                    op_id: op.id,
                    op: op.op,
                    item_id: Some(item.id),
                    new_write_etag: chain_etag,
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
                    Some(expected_etag.as_str()),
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
        rebase_all_for_item: bool,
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
                    self.storage.complete_pending_change_and_chain_with_rebase(
                        &op.id,
                        None,
                        Some(&item.id),
                        op.expected_write_etag.as_deref(),
                        new_etag.as_deref(),
                        rebase_all_for_item,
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
        rebase_all_for_item: bool,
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
                    self.storage.complete_pending_change_and_chain_with_rebase(
                        &op.id,
                        None,
                        Some(&item_id),
                        op.expected_write_etag.as_deref(),
                        new_etag.as_deref(),
                        rebase_all_for_item,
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
                        server_item_id: Some(item_id),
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
        let baseline = op
            .item_id
            .as_deref()
            .and_then(|id| self.storage.get_remote_item(id).ok().flatten());
        let job = self.wait_for_drive_job(access_token, &job_id).await?;
        let item_id = op.item_id.clone().ok_or_else(|| {
            DriveError::InvalidConfig(format!("waiting op {} missing item_id", op.id))
        })?;

        if !job.is_succeeded() {
            // Rotate Idempotency-Key whenever an S3 job fails so a retry submits a fresh
            // request instead of replaying the cached 202 response for the failed job!
            op.active_job_id = None;
            op.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
            let err_text = job.last_error.clone().unwrap_or_default();

            // Classify failure against live server state rather than substring matching alone.
            let live_item = self
                .client
                .get_drive_item(access_token, &item_id, self.config.show_hidden)
                .await?;
            match live_item {
                None => {
                    if op.op == OP_TRASH {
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
                Some(live) => {
                    if let Some(exp) = op.expected_write_etag.as_deref().filter(|s| !s.is_empty()) {
                        if live.write_etag.as_deref() != Some(exp) {
                            let conflict = self
                                .hold_metadata_version_conflict(
                                    access_token,
                                    op,
                                    &item_id,
                                    &err_text,
                                )
                                .await?;
                            return Ok(ReplayStepOutcome::HeldConflict {
                                op_id: conflict.pending_change_id.clone().unwrap_or_default(),
                                conflict,
                            });
                        }
                    }
                    if matches!(op.op.as_str(), OP_RENAME | OP_MOVE) {
                        if let Some(target_path) = op.local_path.as_deref() {
                            if let Ok(Some(colliding)) = self
                                .find_remote_item_at_path_online(access_token, target_path)
                                .await
                            {
                                if colliding.id != item_id {
                                    let conflict = self
                                        .hold_name_collision_conflict(
                                            access_token,
                                            op,
                                            Some(&item_id),
                                            &err_text,
                                        )
                                        .await?;
                                    return Ok(ReplayStepOutcome::HeldConflict {
                                        op_id: conflict
                                            .pending_change_id
                                            .clone()
                                            .unwrap_or_default(),
                                        conflict,
                                    });
                                }
                            }
                        }
                    }
                }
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
                let fresh = self
                    .client
                    .get_drive_item(access_token, &item_id, self.config.show_hidden)
                    .await?;
                if let Some(item) = &fresh {
                    self.storage.upsert_remote_item(item, None)?;
                }

                // Only chain the post-job write_etag into subsequent ops if the item's
                // content did NOT change concurrently from another device!
                let safe_to_chain = match (&baseline, &fresh) {
                    (Some(b), Some(f)) if f.kind == "file" => {
                        match (b.content_sha256.as_deref(), f.content_sha256.as_deref()) {
                            (Some(bs), Some(fs)) => bs.eq_ignore_ascii_case(fs),
                            _ => b.size_bytes == f.size_bytes,
                        }
                    }
                    _ => true,
                };
                let chained_etag = if safe_to_chain {
                    fresh.as_ref().and_then(|i| i.write_etag.clone())
                } else {
                    None
                };

                self.storage.complete_pending_change_and_chain(
                    &op.id,
                    None,
                    Some(&item_id),
                    op.expected_write_etag.as_deref(),
                    chained_etag.as_deref(),
                )?;
                Ok(ReplayStepOutcome::Completed {
                    op_id: op.id,
                    op: op.op,
                    item_id: Some(item_id),
                    new_write_etag: chained_etag,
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
                let next = self.client.get_drive_job(access_token, job_id).await?;
                if next.is_terminal() {
                    return Ok(next);
                }
                return Err(DriveError::DriveJobFailed {
                    job_id: job_id.to_string(),
                    status: JOB_STATUS_TIMED_OUT.to_string(),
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
                    status: JOB_STATUS_TIMED_OUT.to_string(),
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
                    // Reopen SSE BEFORE checking job status so no transition is missed
                    // across the reconnect window!
                    stream = self.client.open_events_stream(access_token, None).await?;
                    let latest = self.client.get_drive_job(access_token, job_id).await?;
                    if latest.is_terminal() {
                        return Ok(latest);
                    }
                }
                Ok(Err(err)) => return Err(err),
                Err(_) => {
                    let latest = self.client.get_drive_job(access_token, job_id).await?;
                    if latest.is_terminal() {
                        return Ok(latest);
                    }
                    return Err(DriveError::DriveJobFailed {
                        job_id: job_id.to_string(),
                        status: JOB_STATUS_TIMED_OUT.to_string(),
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
        persist_tus_progress: bool,
    ) -> Result<UploadExecution> {
        let use_tus = file_size > self.config.simple_upload_max_bytes || op.tus_upload_id.is_some();

        if !use_tus {
            let bytes = fs::read(staged_abs).map_err(|source| DriveError::Io {
                path: staged_abs.to_path_buf(),
                source,
            })?;
            for _attempt in 0..=self.config.max_storage_busy_retries {
                match self
                    .client
                    .upload_drive_file_simple(
                        access_token,
                        parent_id,
                        name,
                        bytes.clone(),
                        collision,
                        if_match,
                        op.idempotency_key.as_deref(),
                    )
                    .await
                {
                    Ok(resp) => {
                        let committed_etag = resp.etag.or_else(|| resp.item.write_etag.clone());
                        return Ok(UploadExecution::Committed {
                            item: Box::new(resp.item),
                            committed_etag,
                            used_tus: false,
                        });
                    }
                    Err(DriveError::StorageBusy { .. }) => {
                        self.wait_for_any_active_drive_job(access_token).await?;
                    }
                    Err(err) => return Err(err),
                }
            }
            return Err(DriveError::StorageBusy {
                message: format!(
                    "S3 storage remained busy after {} waits while uploading {name}",
                    self.config.max_storage_busy_retries
                ),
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
            persist_tus_progress,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn tus_create_with_busy_retry(
        &self,
        access_token: &str,
        parent_id: Option<&str>,
        name: &str,
        total_bytes: u64,
        collision: UploadCollisionPolicy,
        if_match: Option<&str>,
        idempotency_key: Option<&str>,
    ) -> Result<crate::http::TusCreateResponse> {
        for _attempt in 0..=self.config.max_storage_busy_retries {
            match self
                .client
                .tus_create_upload(
                    access_token,
                    parent_id,
                    name,
                    total_bytes,
                    collision,
                    if_match,
                    idempotency_key,
                )
                .await
            {
                Ok(created) => return Ok(created),
                Err(DriveError::StorageBusy { .. }) => {
                    self.wait_for_any_active_drive_job(access_token).await?;
                }
                Err(err) => return Err(err),
            }
        }
        Err(DriveError::StorageBusy {
            message: format!(
                "S3 storage remained busy after {} waits while creating tus upload for {name}",
                self.config.max_storage_busy_retries
            ),
        })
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
        persist_tus_progress: bool,
    ) -> Result<UploadExecution> {
        let mut session_restarts = 0usize;

        'session: loop {
            // 1. Recover or create the tus v1.0 upload session.
            let (upload_id, mut offset) = if let Some(existing_id) = op.tus_upload_id.clone() {
                match self
                    .client
                    .tus_head_upload(access_token, &existing_id)
                    .await
                {
                    Ok(head) => {
                        if let Some(committed_id) = head.committed_item_id {
                            let committed_etag = head.committed_etag.clone();
                            let item = self
                                .fetch_committed_tus_item(
                                    access_token,
                                    &committed_id,
                                    committed_etag.clone(),
                                    parent_id,
                                    name,
                                    file_size,
                                    op.local_sha256.clone(),
                                )
                                .await?;
                            return Ok(UploadExecution::Committed {
                                item: Box::new(item),
                                committed_etag,
                                used_tus: true,
                            });
                        }
                        op.tus_offset = head.offset;
                        if persist_tus_progress {
                            self.storage.upsert_pending_change(&op)?;
                        }
                        (existing_id, head.offset)
                    }
                    Err(DriveError::ItemNotFound { .. }) => {
                        // Expired or cleaned-up session: start a fresh session with a fresh key.
                        op.tus_upload_id = None;
                        op.tus_offset = 0;
                        op.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
                        if persist_tus_progress {
                            self.storage.upsert_pending_change(&op)?;
                        }
                        let created = self
                            .tus_create_with_busy_retry(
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
                        if persist_tus_progress {
                            self.storage.upsert_pending_change(&op)?;
                        }
                        (created.upload_id, created.offset)
                    }
                    Err(err) => return Err(err),
                }
            } else {
                let created = self
                    .tus_create_with_busy_retry(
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
                if persist_tus_progress {
                    self.storage.upsert_pending_change(&op)?;
                }
                (created.upload_id, created.offset)
            };

            // 2. Upload chunks sequentially, persisting durable offset after each chunk,
            //    waiting on S3 StorageBusy, restarting once if the tus session expired
            //    mid-upload (PATCH 404), and recovering offset on 409 upload_offset_mismatch.
            let chunk_size = self.config.tus_chunk_bytes.max(1) as u64;
            let mut chunks_sent_this_step: usize = 0;
            let mut offset_recovery_retries: usize = 0;
            let mut busy_retries: usize = 0;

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
                        busy_retries = 0;
                        offset = patch.offset;
                        op.tus_offset = offset;
                        if persist_tus_progress {
                            self.storage.upsert_pending_change(&op)?;
                        }
                        chunks_sent_this_step += 1;

                        if let Some(committed_id) = patch.committed_item_id {
                            let committed_etag = patch.committed_etag.clone();
                            let item = self
                                .fetch_committed_tus_item(
                                    access_token,
                                    &committed_id,
                                    committed_etag.clone(),
                                    parent_id,
                                    name,
                                    file_size,
                                    op.local_sha256.clone(),
                                )
                                .await?;
                            return Ok(UploadExecution::Committed {
                                item: Box::new(item),
                                committed_etag,
                                used_tus: true,
                            });
                        }

                        if offset >= file_size {
                            let head = self
                                .client
                                .tus_head_upload(access_token, &upload_id)
                                .await?;
                            if let Some(committed_id) = head.committed_item_id {
                                let committed_etag = head.committed_etag.clone();
                                let item = self
                                    .fetch_committed_tus_item(
                                        access_token,
                                        &committed_id,
                                        committed_etag.clone(),
                                        parent_id,
                                        name,
                                        file_size,
                                        op.local_sha256.clone(),
                                    )
                                    .await?;
                                return Ok(UploadExecution::Committed {
                                    item: Box::new(item),
                                    committed_etag,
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
                    Err(DriveError::StorageBusy { message }) => {
                        busy_retries += 1;
                        if busy_retries > self.config.max_storage_busy_retries {
                            return Err(DriveError::StorageBusy { message });
                        }
                        self.wait_for_any_active_drive_job(access_token).await?;
                    }
                    Err(DriveError::ItemNotFound { .. }) => {
                        // A PATCH 404 may mean the tus session expired (24h TTL) mid-upload;
                        // restart the session cleanly once before letting 404 surface as a
                        // missing destination/remote-deleted parent!
                        if session_restarts < MAX_TUS_SESSION_RESTARTS {
                            session_restarts += 1;
                            op.tus_upload_id = None;
                            op.tus_offset = 0;
                            op.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
                            if persist_tus_progress {
                                self.storage.upsert_pending_change(&op)?;
                            }
                            continue 'session;
                        }
                        return Err(DriveError::ItemNotFound { item_id: upload_id });
                    }
                    Err(DriveError::TusOffsetMismatch { server_offset, .. }) => {
                        offset_recovery_retries += 1;
                        if offset_recovery_retries > MAX_TUS_OFFSET_RECOVERY_RETRIES {
                            return Err(DriveError::TusOffsetMismatch {
                                upload_id,
                                server_offset,
                            });
                        }
                        let head = self
                            .client
                            .tus_head_upload(access_token, &upload_id)
                            .await?;
                        if let Some(committed_id) = head.committed_item_id {
                            let committed_etag = head.committed_etag.clone();
                            let item = self
                                .fetch_committed_tus_item(
                                    access_token,
                                    &committed_id,
                                    committed_etag.clone(),
                                    parent_id,
                                    name,
                                    file_size,
                                    op.local_sha256.clone(),
                                )
                                .await?;
                            return Ok(UploadExecution::Committed {
                                item: Box::new(item),
                                committed_etag,
                                used_tus: true,
                            });
                        }
                        offset = head.offset;
                        op.tus_offset = offset;
                        if persist_tus_progress {
                            self.storage.upsert_pending_change(&op)?;
                        }
                    }
                    Err(err) => return Err(err),
                }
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

        // Single download serves BOTH byte-comparison self-heal (when content_sha256 is absent)
        // AND read-only `0444` conflict staging on divergence!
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
            server_item_id: Some(server_item.id.clone()),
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
        let local_item_id = op.item_id.clone().unwrap_or_else(|| op.id.clone());
        let server_item_id = existing_server.as_ref().map(|i| i.id.clone());

        let conflict = ConflictRecord {
            id: conflict_id.clone(),
            item_id: local_item_id,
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
            server_item_id,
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
            server_item_id: server_item.as_ref().map(|i| i.id.clone()),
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
        local_item_id: Option<&str>,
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
        let cid_item = local_item_id
            .map(str::to_string)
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
                .unwrap_or_else(|| op.destination_parent_id.clone().or(op.parent_id.clone())),
            server_item_id: existing_server.as_ref().map(|i| i.id.clone()),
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
            server_item_id: None,
        };
        self.storage.upsert_conflict(&conflict)?;
        op.state = STATE_CONFLICT.to_string();
        op.conflict_id = Some(conflict_id);
        op.last_error = Some("remote item or parent was deleted while offline".to_string());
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
        let _ = self.sync_offline_copy_after_upload(server_item, staged_abs);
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
        let _ = self.sync_offline_copy_after_upload(server_item, staged_abs);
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

    /// Walks up the cached parent chain to locate the nearest still-existing parent folder
    /// on the server (falling back to Workspace root `None` if all ancestors were deleted).
    async fn resolve_surviving_parent_online(
        &self,
        access_token: &str,
        preferred_parent_id: Option<&str>,
    ) -> Result<Option<String>> {
        let mut cur = normalize_optional_id(preferred_parent_id);
        let mut seen = BTreeSet::new();
        while let Some(pid) = cur {
            if !seen.insert(pid.clone()) {
                break;
            }
            if !is_local_temp_id(&pid) {
                if let Some(live) = self
                    .client
                    .get_drive_item(access_token, &pid, self.config.show_hidden)
                    .await?
                {
                    if live.kind == "folder" {
                        return Ok(Some(live.id));
                    }
                }
            }
            cur = self
                .storage
                .get_remote_item(&pid)?
                .and_then(|r| normalize_optional_id(Some(r.parent_id.as_str())));
        }
        Ok(None)
    }

    /// Checks Share-Link Trash impact on a colliding server item before trashing it during
    /// `KeepMine` on a name collision. Returns `Ok(Some(hold_conflict))` if active Share Links
    /// require explicit confirmation.
    async fn trash_colliding_server_item_for_keep_mine(
        &self,
        access_token: &str,
        colliding_id: &str,
        parent_op: &PendingChangeRecord,
    ) -> Result<Option<ConflictRecord>> {
        let impact = match self
            .client
            .get_trash_impact(access_token, &[colliding_id.to_string()])
            .await
        {
            Ok(i) => i,
            Err(DriveError::ItemNotFound { .. }) => return Ok(None),
            Err(err) => return Err(err),
        };
        if impact.active_share_count > 0 {
            let now = self.clock.now_unix_secs();
            let trash_op_id = new_op_id();
            let trash_op = PendingChangeRecord {
                id: trash_op_id.clone(),
                item_id: Some(colliding_id.to_string()),
                parent_id: parent_op.parent_id.clone(),
                op: OP_TRASH.to_string(),
                idempotency_key: Some(uuid::Uuid::new_v4().to_string()),
                created_at: now,
                state: STATE_TRASH_IMPACT_HOLD.to_string(),
                local_path: parent_op.local_path.clone(),
                trash_impact_confirmed: false,
                ..Default::default()
            };
            let conflict_id = new_conflict_id();
            let hold = ConflictRecord {
                id: conflict_id.clone(),
                item_id: colliding_id.to_string(),
                local_path: parent_op
                    .local_path
                    .clone()
                    .unwrap_or_else(|| colliding_id.to_string()),
                reason: CONFLICT_REASON_TRASH_SHARE_LINK_IMPACT.to_string(),
                created_at: now,
                pending_change_id: Some(trash_op_id),
                active_share_count: impact.active_share_count,
                affected_item_count: impact.affected_item_count,
                server_item_id: Some(colliding_id.to_string()),
                ..Default::default()
            };
            let mut held_trash_op = trash_op;
            held_trash_op.conflict_id = Some(conflict_id);
            self.storage.upsert_pending_change(&held_trash_op)?;
            self.storage.upsert_conflict(&hold)?;
            return Ok(Some(hold));
        }

        let idem = uuid::Uuid::new_v4().to_string();
        for _attempt in 0..=self.config.max_storage_busy_retries {
            match self
                .client
                .trash_drive_items(
                    access_token,
                    &[colliding_id.to_string()],
                    &BTreeMap::new(),
                    Some(&idem),
                )
                .await
            {
                Ok(DriveMutationOutcome::Immediate(())) => {
                    self.content_store.on_remote_item_removed(colliding_id)?;
                    let _ = self.storage.delete_remote_item(colliding_id, None);
                    return Ok(None);
                }
                Ok(DriveMutationOutcome::AcceptedJob { job_id }) => {
                    let job = self.wait_for_drive_job(access_token, &job_id).await?;
                    if !job.is_succeeded() {
                        return Err(DriveError::DriveJobFailed {
                            job_id: job.id,
                            status: job.status,
                            last_error: job.last_error,
                        });
                    }
                    self.content_store.on_remote_item_removed(colliding_id)?;
                    let _ = self.storage.delete_remote_item(colliding_id, None);
                    return Ok(None);
                }
                Err(DriveError::StorageBusy { .. }) => {
                    self.wait_for_any_active_drive_job(access_token).await?;
                }
                Err(DriveError::ItemNotFound { .. }) => return Ok(None),
                Err(err) => return Err(err),
            }
        }
        Err(DriveError::StorageBusy {
            message: format!(
                "S3 storage remained busy while trashing colliding item {colliding_id}"
            ),
        })
    }

    /// Collects any later queued `OP_EDIT` operations on `item_id` occurring directly after
    /// `held_op` (before any rename/move/trash) so `KeepMine` / `KeepBoth` include the
    /// User's newest post-conflict save instead of losing it or hitting a self-412.
    fn collect_following_queued_edits(
        &self,
        item_id: &str,
        after_seq: i64,
    ) -> Result<Vec<PendingChangeRecord>> {
        let mut edits = Vec::new();
        for op in self.storage.list_pending_changes()? {
            if op.seq <= after_seq || op.item_id.as_deref() != Some(item_id) {
                continue;
            }
            if op.op == OP_EDIT && op.state == STATE_QUEUED {
                edits.push(op);
            } else {
                break;
            }
        }
        Ok(edits)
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

        // Fold any later queued content edits on this item into the held edit before replaying
        // so the User's newest post-conflict edit is uploaded and never self-conflicts!
        let mut superseded_edits: Vec<PendingChangeRecord> = Vec::new();
        if op.op == OP_EDIT || op.op == OP_CREATE_FILE {
            if let Some(iid) = op.item_id.as_deref() {
                let later = self.collect_following_queued_edits(iid, op.seq)?;
                if let Some(newest) = later.last() {
                    if let Some(new_payload) = newest.payload_path.clone() {
                        if let Some(old_rel) = op.payload_path.as_deref() {
                            if old_rel != new_payload {
                                let _ = self.remove_durable_rel_file(old_rel);
                            }
                        }
                        op.payload_path = Some(new_payload);
                        op.local_sha256 = newest.local_sha256.clone();
                        op.local_size_bytes = newest.local_size_bytes;
                        superseded_edits = later;
                    }
                }
            }
        }

        // Case A: Folder create hit a name collision (e.g. a server file occupies that name).
        if op.op == OP_CREATE_FOLDER && conflict.reason == CONFLICT_REASON_NAME_COLLISION {
            if let Some(colliding_id) = conflict.server_item_id.as_deref() {
                if let Some(hold) = self
                    .trash_colliding_server_item_for_keep_mine(access_token, colliding_id, &op)
                    .await?
                {
                    return Ok(ConflictResolutionOutcome::HeldTrashImpact(hold));
                }
            }
            op.state = STATE_QUEUED.to_string();
            op.conflict_id = None;
            op.last_error = None;
            op.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
            self.storage.upsert_pending_change(&op)?;
            self.cleanup_conflict_artifacts(conflict)?;
            return match self.replay_create_folder(access_token, op).await? {
                ReplayStepOutcome::Completed { item_id, .. } => {
                    let item = match item_id {
                        Some(id) => self.storage.get_remote_item(&id)?,
                        None => None,
                    };
                    Ok(ConflictResolutionOutcome::ResolvedKeepMine { item })
                }
                ReplayStepOutcome::HeldConflict { conflict: c, .. } => {
                    Ok(ConflictResolutionOutcome::Reconflicted(c))
                }
                other => Err(DriveError::InvalidResponse(format!(
                    "unexpected replay outcome during folder KeepMine: {other:?}"
                ))),
            };
        }

        // Case B: Rename or Move hit a name collision -> trash colliding server item (if any),
        // then replay using the LOCAL item's OWN live write_etag (never the colliding item's etag!).
        if matches!(op.op.as_str(), OP_RENAME | OP_MOVE)
            && conflict.reason == CONFLICT_REASON_NAME_COLLISION
        {
            if let Some(colliding_id) = conflict.server_item_id.as_deref() {
                if Some(colliding_id) != op.item_id.as_deref() {
                    if let Some(hold) = self
                        .trash_colliding_server_item_for_keep_mine(access_token, colliding_id, &op)
                        .await?
                    {
                        return Ok(ConflictResolutionOutcome::HeldTrashImpact(hold));
                    }
                }
            }
            let own_live_etag = match op.item_id.as_deref() {
                Some(id) => self
                    .client
                    .get_drive_item(access_token, id, self.config.show_hidden)
                    .await?
                    .and_then(|i| i.write_etag),
                None => None,
            };
            op.expected_write_etag = own_live_etag;
            op.state = STATE_QUEUED.to_string();
            op.conflict_id = None;
            op.last_error = None;
            op.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
            self.storage.upsert_pending_change(&op)?;
            self.cleanup_conflict_artifacts(conflict)?;

            let step = if op.op == OP_RENAME {
                self.replay_rename(access_token, op, true).await?
            } else {
                self.replay_move(access_token, op, true).await?
            };
            return match step {
                ReplayStepOutcome::Completed { item_id, .. } => {
                    let item = match item_id {
                        Some(id) => self.storage.get_remote_item(&id)?,
                        None => None,
                    };
                    Ok(ConflictResolutionOutcome::ResolvedKeepMine { item })
                }
                ReplayStepOutcome::HeldConflict { conflict: c, .. } => {
                    Ok(ConflictResolutionOutcome::Reconflicted(c))
                }
                other => Err(DriveError::InvalidResponse(format!(
                    "unexpected replay outcome during rename/move KeepMine: {other:?}"
                ))),
            };
        }

        // Case C: Edit/create vs remote-deleted file or remote-deleted parent folder.
        if conflict.reason == CONFLICT_REASON_EDIT_VS_REMOTE_DELETE
            && (op.op == OP_EDIT || op.op == OP_CREATE_FILE || op.op == OP_CREATE_FOLDER)
        {
            let preferred_parent = conflict.server_parent_id.clone().or(op.parent_id.clone());
            let surviving_parent = self
                .resolve_surviving_parent_online(access_token, preferred_parent.as_deref())
                .await?;
            op.parent_id = surviving_parent.clone();
            op.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
            op.tus_upload_id = None;
            op.tus_offset = 0;
            // Persist fresh idempotency_key BEFORE network call for crash safety!
            self.storage.upsert_pending_change(&op)?;

            if op.op == OP_CREATE_FOLDER {
                op.state = STATE_QUEUED.to_string();
                op.conflict_id = None;
                self.storage.upsert_pending_change(&op)?;
                self.cleanup_conflict_artifacts(conflict)?;
                return match self.replay_create_folder(access_token, op).await? {
                    ReplayStepOutcome::Completed { item_id, .. } => {
                        let item = match item_id {
                            Some(id) => self.storage.get_remote_item(&id)?,
                            None => None,
                        };
                        Ok(ConflictResolutionOutcome::ResolvedKeepMine { item })
                    }
                    ReplayStepOutcome::HeldConflict { conflict: c, .. } => {
                        Ok(ConflictResolutionOutcome::Reconflicted(c))
                    }
                    other => Err(DriveError::InvalidResponse(format!(
                        "unexpected replay outcome during folder remote-delete KeepMine: {other:?}"
                    ))),
                };
            }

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

            match self
                .upload_staged_file(
                    access_token,
                    &op,
                    surviving_parent.as_deref(),
                    &name,
                    &staged_abs,
                    file_size,
                    UploadCollisionPolicy::FailIfExists,
                    None,
                    true,
                )
                .await?
            {
                UploadExecution::Committed {
                    item,
                    committed_etag,
                    ..
                } => {
                    let item = *item;
                    let chain_etag = committed_etag.or_else(|| item.write_etag.clone());
                    let old_id = conflict.item_id.clone();
                    self.storage.upsert_remote_item(&item, None)?;
                    let _ = self.sync_offline_copy_after_upload(&item, &staged_abs);
                    self.drop_superseded_edits(&superseded_edits, Some(&staged_rel))?;
                    let remap = if old_id != item.id {
                        Some((old_id.as_str(), item.id.as_str()))
                    } else {
                        None
                    };
                    self.storage.complete_pending_change_and_chain_with_rebase(
                        &op.id,
                        remap,
                        Some(&item.id),
                        None,
                        chain_etag.as_deref(),
                        true,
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

        // Case D: create_file name collision -> replace existing server file using its latest write_etag.
        if op.op == OP_CREATE_FILE && conflict.reason == CONFLICT_REASON_NAME_COLLISION {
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
            // Persist fresh idempotency_key BEFORE network call!
            self.storage.upsert_pending_change(&op)?;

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
                    true,
                )
                .await
            {
                Ok(UploadExecution::Committed {
                    item,
                    committed_etag,
                    ..
                }) => {
                    let item = *item;
                    let chain_etag = committed_etag.or_else(|| item.write_etag.clone());
                    let temp_pair = op
                        .item_id
                        .as_deref()
                        .filter(|id| is_local_temp_id(id))
                        .map(|tid| (tid, item.id.as_str()));
                    self.storage.upsert_remote_item(&item, None)?;
                    let _ = self.sync_offline_copy_after_upload(&item, &staged_abs);
                    self.drop_superseded_edits(&superseded_edits, Some(&staged_rel))?;
                    self.storage.complete_pending_change_and_chain_with_rebase(
                        &op.id,
                        temp_pair,
                        Some(&item.id),
                        None,
                        chain_etag.as_deref(),
                        true,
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

        // Case E: Standard KeepMine for version_conflict on edit / rename / move / trash.
        op.expected_write_etag = conflict.server_write_etag.clone();
        op.state = STATE_QUEUED.to_string();
        op.conflict_id = None;
        op.last_error = None;
        op.idempotency_key = Some(uuid::Uuid::new_v4().to_string());
        op.tus_upload_id = None;
        op.tus_offset = 0;
        self.storage.upsert_pending_change(&op)?;
        self.drop_superseded_edits(&superseded_edits, op.payload_path.as_deref())?;
        self.cleanup_conflict_artifacts(conflict)?;

        let step = match op.op.as_str() {
            OP_EDIT => self.replay_edit_file(access_token, op, true).await?,
            OP_RENAME => self.replay_rename(access_token, op, true).await?,
            OP_MOVE => self.replay_move(access_token, op, true).await?,
            OP_TRASH => self.replay_trash(access_token, op).await?,
            _ => self.execute_single_op(access_token, op).await?,
        };
        match step {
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
            ReplayStepOutcome::HeldTrashImpact { conflict: hold, .. } => {
                Ok(ConflictResolutionOutcome::HeldTrashImpact(hold))
            }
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
        // Case A: Folder-create name collision -> discard local folder create + all unsent
        // local-only children inside it (NEVER mapping a folder temp ID to a server file ID!).
        if let Some(op) = op_opt.as_ref() {
            if op.op == OP_CREATE_FOLDER && conflict.reason == CONFLICT_REASON_NAME_COLLISION {
                let all_ops = self.storage.list_pending_changes()?;
                let subtree = collect_pending_subtree_ids(&conflict.item_id, &all_ops);
                for sub_op in &all_ops {
                    if sub_op.id == op.id
                        || sub_op
                            .item_id
                            .as_deref()
                            .is_some_and(|id| subtree.contains(id))
                        || sub_op
                            .parent_id
                            .as_deref()
                            .is_some_and(|pid| subtree.contains(pid))
                    {
                        if let Some(rel) = sub_op.payload_path.as_deref() {
                            let _ = self.remove_durable_rel_file(rel);
                        }
                        let _ = self.storage.delete_pending_change(&sub_op.id)?;
                    }
                }
                let server_item = match conflict.server_item_id.as_deref() {
                    Some(sid) => {
                        self.client
                            .get_drive_item(access_token, sid, self.config.show_hidden)
                            .await?
                    }
                    None => None,
                };
                self.cleanup_conflict_artifacts(conflict)?;
                return Ok(ConflictResolutionOutcome::ResolvedKeepServer { item: server_item });
            }

            // Case B: Rename or Move name collision -> cancel the local rename/move, leaving
            // both the local item at its current path and the colliding server item untouched!
            if matches!(op.op.as_str(), OP_RENAME | OP_MOVE)
                && conflict.reason == CONFLICT_REASON_NAME_COLLISION
            {
                let live_local = self
                    .client
                    .get_drive_item(access_token, &conflict.item_id, self.config.show_hidden)
                    .await?;
                if let Some(item) = &live_local {
                    self.storage.upsert_remote_item(item, None)?;
                }
                self.storage.delete_pending_change(&op.id)?;
                self.cleanup_conflict_artifacts(conflict)?;
                return Ok(ConflictResolutionOutcome::ResolvedKeepServer { item: live_local });
            }
        }

        let target_server_id = conflict
            .server_item_id
            .as_deref()
            .unwrap_or(conflict.item_id.as_str());
        let live_server = if conflict.reason == CONFLICT_REASON_EDIT_VS_REMOTE_DELETE
            || is_local_temp_id(target_server_id)
        {
            None
        } else {
            self.client
                .get_drive_item(access_token, target_server_id, self.config.show_hidden)
                .await?
        };

        match &live_server {
            Some(server_item) => {
                self.storage.upsert_remote_item(server_item, None)?;
                self.content_store.on_remote_item_updated(server_item)?;
                self.restore_server_bytes_to_offline_if_marked(access_token, conflict, server_item)
                    .await?;
            }
            None => {
                if !is_local_temp_id(&conflict.item_id) {
                    self.content_store
                        .on_remote_item_removed(&conflict.item_id)?;
                    let _ = self.storage.delete_remote_item(&conflict.item_id, None);
                }
            }
        }

        if let Some(op) = op_opt {
            // Discard ALL later queued content edits (`OP_EDIT`) on this item so a post-conflict
            // save cannot immediately overwrite the server version the User chose to keep!
            if let Some(iid) = op.item_id.as_deref() {
                let later_edits = self.collect_following_queued_edits(iid, op.seq)?;
                self.drop_superseded_edits(&later_edits, None)?;
            }
            if let Some(rel) = op.payload_path.as_deref() {
                let _ = self.remove_durable_rel_file(rel);
            }
            if live_server.is_none() {
                // Always delete the held op by its own ID as well as any remaining ops on item_id.
                let _ = self.storage.delete_pending_change(&op.id)?;
                self.discard_all_ops_for_item(&conflict.item_id)?;
                if let Some(iid) = op.item_id.as_deref() {
                    if iid != conflict.item_id {
                        self.discard_all_ops_for_item(iid)?;
                    }
                }
            } else if let Some(server_item) = &live_server {
                let temp_pair = op
                    .item_id
                    .as_deref()
                    .filter(|id| is_local_temp_id(id))
                    .map(|tid| (tid, server_item.id.as_str()));
                self.storage.complete_pending_change_and_chain_with_rebase(
                    &op.id,
                    temp_pair,
                    Some(&server_item.id),
                    op.expected_write_etag.as_deref(),
                    server_item.write_etag.as_deref(),
                    true,
                )?;
            } else {
                let _ = self.storage.delete_pending_change(&op.id)?;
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
        let date_str =
            format_unix_date_utc(conflict.local_modified_at.unwrap_or(conflict.created_at));
        let device_label = Some(self.client.device().device_name.as_str());

        // Case A: Folder-create collision -> create folder under conflict name and remap
        // its local temp ID so all queued children inside it sync cleanly!
        if let Some(op) = op_opt.as_ref() {
            if op.op == OP_CREATE_FOLDER {
                let original_name = op
                    .name
                    .clone()
                    .or_else(|| conflict.server_name.clone())
                    .unwrap_or_else(|| "Folder".to_string());
                let preferred_parent = op
                    .parent_id
                    .clone()
                    .or_else(|| conflict.server_parent_id.clone());
                let parent_id = self
                    .resolve_surviving_parent_online(access_token, preferred_parent.as_deref())
                    .await?;

                let mut created_folder: Option<RemoteDriveItem> = None;
                for attempt in 0..MAX_CONFLICT_COPY_ATTEMPTS {
                    let candidate =
                        format_conflict_copy_name(&original_name, device_label, &date_str, attempt);
                    let idem = uuid::Uuid::new_v4().to_string();
                    match self
                        .client
                        .create_drive_folder_typed(
                            access_token,
                            &candidate,
                            parent_id.as_deref(),
                            false,
                            Some(&idem),
                        )
                        .await
                    {
                        Ok(folder) => {
                            created_folder = Some(folder);
                            break;
                        }
                        Err(DriveError::NameConflict { .. }) => continue,
                        Err(DriveError::StorageBusy { .. }) => {
                            self.wait_for_any_active_drive_job(access_token).await?;
                        }
                        Err(err) => return Err(err),
                    }
                }
                let folder = created_folder.ok_or_else(|| {
                    DriveError::InvalidResponse(
                        "exhausted folder conflict names during KeepBoth".to_string(),
                    )
                })?;
                self.storage.upsert_remote_item(&folder, None)?;
                let temp_pair = op
                    .item_id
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
                let server_item = match conflict.server_item_id.as_deref() {
                    Some(sid) => {
                        self.client
                            .get_drive_item(access_token, sid, self.config.show_hidden)
                            .await?
                    }
                    None => None,
                };
                self.cleanup_conflict_artifacts(conflict)?;
                return Ok(ConflictResolutionOutcome::ResolvedKeepBoth {
                    server_item,
                    conflict_copy: folder,
                });
            }

            // Case B: Rename or Move name collision -> rename (and move if OP_MOVE) the
            // local item to `<name> (Conflict from <device> <YYYY-MM-DD>).<ext>`!
            if matches!(op.op.as_str(), OP_RENAME | OP_MOVE)
                && conflict.reason == CONFLICT_REASON_NAME_COLLISION
            {
                let local_id = op.item_id.as_deref().ok_or_else(|| {
                    DriveError::InvalidConfig("rename/move op missing item_id".to_string())
                })?;
                let original_name = op
                    .name
                    .clone()
                    .or_else(|| conflict.server_name.clone())
                    .or_else(|| {
                        Path::new(&conflict.local_path)
                            .file_name()
                            .map(|n| n.to_string_lossy().into_owned())
                    })
                    .ok_or_else(|| {
                        DriveError::InvalidConfig(
                            "cannot determine filename for rename/move KeepBoth".to_string(),
                        )
                    })?;

                let mut current_item = self
                    .client
                    .get_drive_item(access_token, local_id, self.config.show_hidden)
                    .await?
                    .ok_or_else(|| DriveError::ItemNotFound {
                        item_id: local_id.to_string(),
                    })?;

                let mut renamed: Option<RemoteDriveItem> = None;
                for attempt in 0..MAX_CONFLICT_COPY_ATTEMPTS {
                    let candidate =
                        format_conflict_copy_name(&original_name, device_label, &date_str, attempt);
                    let idem = uuid::Uuid::new_v4().to_string();
                    match self
                        .client
                        .rename_drive_item(
                            access_token,
                            local_id,
                            &candidate,
                            current_item.write_etag.as_deref(),
                            Some(&idem),
                        )
                        .await
                    {
                        Ok(DriveMutationOutcome::Immediate(item)) => {
                            renamed = Some(item);
                            break;
                        }
                        Ok(DriveMutationOutcome::AcceptedJob { job_id }) => {
                            let job = self.wait_for_drive_job(access_token, &job_id).await?;
                            if !job.is_succeeded() {
                                return Err(DriveError::DriveJobFailed {
                                    job_id: job.id,
                                    status: job.status,
                                    last_error: job.last_error,
                                });
                            }
                            if let Some(fresh) = self
                                .client
                                .get_drive_item(access_token, local_id, self.config.show_hidden)
                                .await?
                            {
                                renamed = Some(fresh);
                                break;
                            }
                        }
                        Err(DriveError::NameConflict { .. }) => continue,
                        Err(DriveError::StorageBusy { .. }) => {
                            self.wait_for_any_active_drive_job(access_token).await?;
                        }
                        Err(err) => return Err(err),
                    }
                }
                let mut final_item = renamed.ok_or_else(|| {
                    DriveError::InvalidResponse(
                        "exhausted conflict names during rename/move KeepBoth".to_string(),
                    )
                })?;

                if op.op == OP_MOVE {
                    let mut expected = BTreeMap::new();
                    if let Some(etag) = final_item.write_etag.as_deref() {
                        expected.insert(local_id.to_string(), etag.to_string());
                    }
                    let idem = uuid::Uuid::new_v4().to_string();
                    for _ in 0..=self.config.max_storage_busy_retries {
                        match self
                            .client
                            .move_drive_items(
                                access_token,
                                op.destination_parent_id.as_deref(),
                                &[local_id.to_string()],
                                &expected,
                                Some(&idem),
                            )
                            .await
                        {
                            Ok(DriveMutationOutcome::Immediate(resp)) => {
                                if let Some(moved) =
                                    resp.items.into_iter().find(|i| i.id == local_id)
                                {
                                    final_item = moved;
                                }
                                break;
                            }
                            Ok(DriveMutationOutcome::AcceptedJob { job_id }) => {
                                let job = self.wait_for_drive_job(access_token, &job_id).await?;
                                if !job.is_succeeded() {
                                    return Err(DriveError::DriveJobFailed {
                                        job_id: job.id,
                                        status: job.status,
                                        last_error: job.last_error,
                                    });
                                }
                                if let Some(fresh) = self
                                    .client
                                    .get_drive_item(access_token, local_id, self.config.show_hidden)
                                    .await?
                                {
                                    final_item = fresh;
                                }
                                break;
                            }
                            Err(DriveError::StorageBusy { .. }) => {
                                self.wait_for_any_active_drive_job(access_token).await?;
                            }
                            Err(err) => return Err(err),
                        }
                    }
                }

                current_item = final_item;
                self.storage.upsert_remote_item(&current_item, None)?;
                self.storage.complete_pending_change_and_chain_with_rebase(
                    &op.id,
                    None,
                    Some(&current_item.id),
                    op.expected_write_etag.as_deref(),
                    current_item.write_etag.as_deref(),
                    true,
                )?;
                let server_item = match conflict.server_item_id.as_deref() {
                    Some(sid) => {
                        self.client
                            .get_drive_item(access_token, sid, self.config.show_hidden)
                            .await?
                    }
                    None => None,
                };
                self.cleanup_conflict_artifacts(conflict)?;
                return Ok(ConflictResolutionOutcome::ResolvedKeepBoth {
                    server_item,
                    conflict_copy: current_item,
                });
            }
        }

        // Case C: File content conflict (edit / create_file / edit-vs-remote-delete).
        // Fold any later queued content edits on this item so the newest local edit goes into
        // the conflict copy instead of later overwriting the restored server file!
        let mut superseded_edits: Vec<PendingChangeRecord> = Vec::new();
        let mut chosen_local_rel = conflict
            .local_copy_path
            .clone()
            .or_else(|| op_opt.as_ref().and_then(|o| o.payload_path.clone()));
        let mut chosen_local_sha = conflict.local_sha256.clone();

        if let Some(op) = op_opt.as_ref() {
            if let Some(iid) = op.item_id.as_deref() {
                let later = self.collect_following_queued_edits(iid, op.seq)?;
                if let Some(newest) = later.last() {
                    if let Some(new_rel) = newest.payload_path.clone() {
                        chosen_local_rel = Some(new_rel);
                        chosen_local_sha = newest.local_sha256.clone();
                        superseded_edits = later;
                    }
                }
            }
        }

        let local_rel = chosen_local_rel.ok_or_else(|| {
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

        let target_server_id = conflict
            .server_item_id
            .as_deref()
            .unwrap_or(conflict.item_id.as_str());
        let live_server = if conflict.reason == CONFLICT_REASON_EDIT_VS_REMOTE_DELETE
            || is_local_temp_id(target_server_id)
        {
            None
        } else {
            self.client
                .get_drive_item(access_token, target_server_id, self.config.show_hidden)
                .await?
        };

        // 1. Restore the server's version at the original path locally.
        if let Some(server_item) = &live_server {
            self.storage.upsert_remote_item(server_item, None)?;
            self.content_store.on_remote_item_updated(server_item)?;
            self.restore_server_bytes_to_offline_if_marked(access_token, conflict, server_item)
                .await?;
        } else if !is_local_temp_id(&conflict.item_id) {
            self.content_store
                .on_remote_item_removed(&conflict.item_id)?;
            let _ = self.storage.delete_remote_item(&conflict.item_id, None);
        }

        // 2. Upload the User's local copy alongside it as
        //    `<name> (Conflict from <device> <YYYY-MM-DD>).<ext>`, falling back to the
        //    nearest surviving parent folder if the original parent was deleted remotely!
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
        let preferred_parent = live_server
            .as_ref()
            .map(|i| normalize_optional_id(Some(i.parent_id.as_str())))
            .unwrap_or_else(|| {
                conflict
                    .server_parent_id
                    .clone()
                    .or_else(|| op_opt.as_ref().and_then(|o| o.parent_id.clone()))
            });
        let parent_id = self
            .resolve_surviving_parent_online(access_token, preferred_parent.as_deref())
            .await?;

        let mut uploaded_copy: Option<RemoteDriveItem> = None;
        for attempt in 0..MAX_CONFLICT_COPY_ATTEMPTS {
            let candidate_name =
                format_conflict_copy_name(&original_name, device_label, &date_str, attempt);
            let synthetic_op = PendingChangeRecord {
                id: format!("kb_{}", uuid::Uuid::new_v4()),
                idempotency_key: Some(uuid::Uuid::new_v4().to_string()),
                local_sha256: chosen_local_sha.clone(),
                ..Default::default()
            };
            // persist_tus_progress = false so large KeepBoth uploads NEVER write phantom
            // `kb_...` rows into pending_changes!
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
                    false,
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

        // 3. Complete held op + clean up any superseded post-conflict edits and artifacts.
        let orig_op_payload = op_opt.as_ref().and_then(|o| o.payload_path.clone());
        self.drop_superseded_edits(&superseded_edits, None)?;
        if let Some(op) = op_opt {
            if let Some(server_item) = &live_server {
                let temp_pair = op
                    .item_id
                    .as_deref()
                    .filter(|id| is_local_temp_id(id))
                    .map(|tid| (tid, conflict_copy.id.as_str()));
                self.storage.complete_pending_change_and_chain_with_rebase(
                    &op.id,
                    temp_pair,
                    Some(&server_item.id),
                    op.expected_write_etag.as_deref(),
                    server_item.write_etag.as_deref(),
                    true,
                )?;
            } else {
                self.storage.complete_pending_change_and_chain_with_rebase(
                    &op.id,
                    Some((conflict.item_id.as_str(), conflict_copy.id.as_str())),
                    Some(&conflict_copy.id),
                    None,
                    conflict_copy.write_etag.as_deref(),
                    true,
                )?;
            }
        }
        self.cleanup_conflict_artifacts(conflict)?;
        let _ = self.remove_durable_rel_file(&local_rel);
        if let Some(orig_rel) = orig_op_payload.as_deref() {
            if orig_rel != local_rel {
                let _ = self.remove_durable_rel_file(orig_rel);
            }
        }

        Ok(ConflictResolutionOutcome::ResolvedKeepBoth {
            server_item: live_server,
            conflict_copy,
        })
    }

    fn drop_superseded_edits(
        &self,
        edits: &[PendingChangeRecord],
        keep_payload_rel: Option<&str>,
    ) -> Result<()> {
        for ed in edits {
            if let Some(rel) = ed.payload_path.as_deref() {
                if Some(rel) != keep_payload_rel {
                    let _ = self.remove_durable_rel_file(rel);
                }
            }
            let _ = self.storage.delete_pending_change(&ed.id)?;
        }
        Ok(())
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

        // Reuse the staged conflict copy ONLY when its item ID, write_etag, and content_sha256
        // still match the live server item; otherwise stream fresh live bytes from the server!
        let held_matches_live = conflict
            .server_item_id
            .as_deref()
            .unwrap_or(&conflict.item_id)
            == server_item.id
            && conflict.server_write_etag.is_some()
            && conflict.server_write_etag == server_item.write_etag
            && match (
                server_item.content_sha256.as_deref(),
                conflict.server_content_sha256.as_deref(),
            ) {
                (Some(live_sha), Some(held_sha)) => live_sha.eq_ignore_ascii_case(held_sha),
                (None, _) => true,
                (Some(_), None) => false,
            };

        if held_matches_live {
            if let Some(rel) = conflict.server_copy_path.as_deref() {
                if let Ok(abs) = self.storage.paths().resolve_durable_relative_path(rel) {
                    if abs.is_file() {
                        return self.sync_offline_copy_after_upload(server_item, &abs);
                    }
                }
            }
        }

        let (tmp_path, tmp_file) = self
            .local_content
            .create_offline_temp_file(&server_item.id)?;
        let mut writer = BufWriter::new(tmp_file);
        let dl_meta = match self
            .client
            .download_item_to_writer(
                access_token,
                &server_item.id,
                None,
                self.config.show_hidden,
                &mut writer,
                &tmp_path,
            )
            .await
        {
            Ok(m) => m,
            Err(err) => {
                drop(writer);
                let _ = fs::remove_file(&tmp_path);
                return Err(err);
            }
        };
        let file = writer.into_inner().map_err(|e| DriveError::Io {
            path: tmp_path.clone(),
            source: e.into_error(),
        })?;
        file.sync_all().map_err(|source| DriveError::Io {
            path: tmp_path.clone(),
            source,
        })?;
        drop(file);
        self.local_content
            .commit_offline_temp_file(&server_item.id, &tmp_path)?;

        let sha = server_item
            .content_sha256
            .clone()
            .unwrap_or(dl_meta.sha256_hex);
        self.storage.upsert_offline_file(&OfflineFileRecord {
            item_id: server_item.id.clone(),
            size_bytes: dl_meta.bytes_written,
            write_etag: server_item.write_etag.clone(),
            content_sha256: Some(sha.clone()),
            modified_at: server_item.modified_at.clone(),
            synced_at: self.clock.now_unix_secs(),
        })?;
        self.storage.update_available_offline_mark_synced(
            &server_item.id,
            server_item.write_etag.as_deref(),
            Some(sha.as_str()),
        )?;
        Ok(())
    }

    /// Streams `src_abs` directly into durable `offline/<item_id>` with O(1) memory,
    /// computing SHA-256 incrementally.
    fn sync_offline_copy_after_upload(&self, item: &RemoteDriveItem, src_abs: &Path) -> Result<()> {
        let marks = self.storage.list_available_offline_marks()?;
        let has_mark = marks.iter().any(|m| m.item_id == item.id)
            || self.local_content.has_offline_bytes(&item.id)?;
        if !has_mark {
            return Ok(());
        }

        let (tmp_path, tmp_file) = self.local_content.create_offline_temp_file(&item.id)?;
        let copy_res = (|| -> Result<(u64, String)> {
            let src = File::open(src_abs).map_err(|source| DriveError::Io {
                path: src_abs.to_path_buf(),
                source,
            })?;
            let mut reader = BufReader::new(src);
            let mut writer = BufWriter::new(tmp_file);
            let mut hasher = Sha256::new();
            let mut buf = [0u8; 64 * 1024];
            let mut total = 0u64;
            loop {
                let n = reader.read(&mut buf).map_err(|source| DriveError::Io {
                    path: src_abs.to_path_buf(),
                    source,
                })?;
                if n == 0 {
                    break;
                }
                writer
                    .write_all(&buf[..n])
                    .map_err(|source| DriveError::Io {
                        path: tmp_path.clone(),
                        source,
                    })?;
                hasher.update(&buf[..n]);
                total = total.saturating_add(n as u64);
            }
            let file = writer.into_inner().map_err(|e| DriveError::Io {
                path: tmp_path.clone(),
                source: e.into_error(),
            })?;
            file.sync_all().map_err(|source| DriveError::Io {
                path: tmp_path.clone(),
                source,
            })?;
            let digest = hasher.finalize();
            let mut hex = String::with_capacity(64);
            for b in digest {
                use std::fmt::Write as _;
                let _ = write!(&mut hex, "{b:02x}");
            }
            Ok((total, hex))
        })();

        let (bytes_written, sha) = match copy_res {
            Ok(v) => v,
            Err(err) => {
                let _ = fs::remove_file(&tmp_path);
                return Err(err);
            }
        };

        self.local_content
            .commit_offline_temp_file(&item.id, &tmp_path)?;
        let final_sha = item.content_sha256.clone().unwrap_or(sha);
        self.storage.upsert_offline_file(&OfflineFileRecord {
            item_id: item.id.clone(),
            size_bytes: bytes_written,
            write_etag: item.write_etag.clone(),
            content_sha256: Some(final_sha.clone()),
            modified_at: item.modified_at.clone(),
            synced_at: self.clock.now_unix_secs(),
        })?;
        self.storage.update_available_offline_mark_synced(
            &item.id,
            item.write_etag.as_deref(),
            Some(final_sha.as_str()),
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

        set_file_readonly(&tmp)?;
        fs::rename(&tmp, &target).map_err(|source| {
            let _ = make_writable_and_remove(&tmp);
            DriveError::Io {
                path: target.clone(),
                source,
            }
        })?;
        sync_dir(&self.storage.paths().conflicts_dir)?;

        Ok((format!("conflicts/{file_name}"), meta.sha256_hex))
    }

    async fn find_remote_item_at_path_online(
        &self,
        access_token: &str,
        rel_path: &str,
    ) -> Result<Option<RemoteDriveItem>> {
        let normalized = rel_path.trim().trim_matches('/');
        let normalized_lower = normalized.to_lowercase();
        if let Some(cached) = self.storage.get_remote_item_by_path(normalized)? {
            if let Some(live) = self
                .client
                .get_drive_item(access_token, &cached.id, self.config.show_hidden)
                .await?
            {
                self.storage.upsert_remote_item(&live, None)?;
                // Verify the live item is STILL at the colliding path (not renamed/moved away)!
                if live.path.trim_matches('/').to_lowercase() == normalized_lower {
                    return Ok(Some(live));
                }
            }
        }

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
                if item.path.trim_matches('/').to_lowercase() == normalized_lower {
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

    /// Writes staged bytes to a brand-new unique file inside `staged/` (`0600`, fsynced,
    /// directory-fsynced) so concurrent uploads or mid-coalesce crashes can never overwrite
    /// an active payload or leave new bytes paired with an old SHA-256.
    fn stage_payload_bytes(&self, op_id: &str, bytes: &[u8]) -> Result<(String, String)> {
        ensure_private_dir(&self.storage.paths().staged_dir)?;
        let nonce = uuid::Uuid::new_v4().simple();
        let file_name = format!("{op_id}.{nonce}.bin");
        let target = self.storage.paths().staged_file_path(&file_name)?;
        let tmp = self
            .storage
            .paths()
            .staged_dir
            .join(format!(".{op_id}.{nonce}.tmp"));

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
        sync_dir(&self.storage.paths().staged_dir)?;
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
        let target_lower = target_name.to_lowercase();
        for child in self.storage.list_remote_children(parent_key)? {
            if child.kind == "file"
                && Some(child.id.as_str()) != exclude_item_id
                && child.name.to_lowercase() == target_lower
            {
                let moved_or_trashed = all_ops.iter().any(|op| {
                    op.item_id.as_deref() == Some(child.id.as_str())
                        && matches!(op.op.as_str(), OP_RENAME | OP_MOVE | OP_TRASH)
                });
                if !moved_or_trashed {
                    return Ok(Some(child.id));
                }
            }
        }

        for op in all_ops {
            if op.op == OP_CREATE_FILE
                && op.item_id.as_deref() != exclude_item_id
                && op.parent_id.as_deref().unwrap_or("") == parent_key
                && op
                    .name
                    .as_deref()
                    .is_some_and(|n| n.to_lowercase() == target_lower)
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
        committed_etag: Option<String>,
        used_tus: bool,
    },
    Partial {
        tus_upload_id: String,
        offset: u64,
        total_bytes: u64,
    },
}

fn collect_pending_subtree_ids(root_id: &str, ops: &[PendingChangeRecord]) -> BTreeSet<String> {
    let mut subtree = BTreeSet::new();
    subtree.insert(root_id.to_string());
    loop {
        let mut added = false;
        for op in ops {
            let under_parent = op
                .parent_id
                .as_deref()
                .is_some_and(|pid| subtree.contains(pid))
                || op
                    .destination_parent_id
                    .as_deref()
                    .is_some_and(|dpid| subtree.contains(dpid));
            if under_parent {
                if let Some(id) = op.item_id.as_deref() {
                    if subtree.insert(id.to_string()) {
                        added = true;
                    }
                }
            }
        }
        if !added {
            break;
        }
    }
    subtree
}

fn has_ancestor(node: &str, candidate_ancestor: &str, parent_map: &BTreeMap<&str, &str>) -> bool {
    let mut cur = parent_map.get(node).copied();
    let mut seen = BTreeSet::new();
    while let Some(p) = cur {
        if p == candidate_ancestor {
            return true;
        }
        if !seen.insert(p) {
            break;
        }
        cur = parent_map.get(p).copied();
    }
    false
}

/// Pure causal dependency scheduler: selects the earliest runnable `PendingChangeRecord`
/// while guaranteeing that:
/// - a paused conflict, Trash-impact hold, or failure on one item or subtree NEVER blocks
///   independent subtrees;
/// - folder `OP_TRASH` waits for every earlier pending op or conflict inside that folder
///   (including items being moved out of the folder!);
/// - blocked renames/moves reserve BOTH their old path/name and their target path/name so
///   later creates at the old name cannot jump ahead and hit false collisions.
pub fn select_next_runnable_op(
    ops: &[PendingChangeRecord],
    conflicts: &[ConflictRecord],
    remote_items: &[RemoteDriveItem],
) -> Option<PendingChangeRecord> {
    let mut conflicted_items: BTreeSet<&str> = BTreeSet::new();
    for c in conflicts {
        conflicted_items.insert(c.item_id.as_str());
        if let Some(sid) = c.server_item_id.as_deref().filter(|s| !s.is_empty()) {
            conflicted_items.insert(sid);
        }
    }
    let existing_op_ids: BTreeSet<&str> = ops.iter().map(|o| o.id.as_str()).collect();

    let remote_by_id: BTreeMap<&str, &RemoteDriveItem> =
        remote_items.iter().map(|i| (i.id.as_str(), i)).collect();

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
    let mut earlier_ops: Vec<&PendingChangeRecord> = Vec::new();
    let mut pending_paths_before: BTreeSet<String> = BTreeSet::new();
    let mut pending_parents_names_before: BTreeSet<(String, String)> = BTreeSet::new();

    for op in ops {
        let runnable_state = matches!(
            op.state.as_str(),
            STATE_QUEUED | STATE_IN_PROGRESS | STATE_WAITING_JOB
        );
        let mut blocked = !runnable_state;

        if !blocked
            && op
                .depends_on
                .iter()
                .any(|dep| existing_op_ids.contains(dep.as_str()))
        {
            blocked = true;
        }

        if !blocked {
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

        // Folder trash MUST wait for every earlier op or unresolved conflict touching ANY
        // descendant currently or formerly inside that folder (e.g. a blocked move out of F)!
        if !blocked && op.op == OP_TRASH {
            if let Some(trash_id) = op.item_id.as_deref().filter(|s| !s.is_empty()) {
                let trash_prefix = op
                    .local_path
                    .as_deref()
                    .or_else(|| remote_by_id.get(trash_id).map(|r| r.path.as_str()))
                    .map(|p| format!("{}/", p.trim_matches('/').to_lowercase()));

                for prev in &earlier_ops {
                    let prev_touches_descendant = prev
                        .item_id
                        .as_deref()
                        .is_some_and(|id| has_ancestor(id, trash_id, &parent_map))
                        || prev.parent_id.as_deref() == Some(trash_id)
                        || prev
                            .parent_id
                            .as_deref()
                            .is_some_and(|pid| has_ancestor(pid, trash_id, &parent_map))
                        || prev.destination_parent_id.as_deref() == Some(trash_id)
                        || prev
                            .destination_parent_id
                            .as_deref()
                            .is_some_and(|dpid| has_ancestor(dpid, trash_id, &parent_map))
                        || trash_prefix.as_deref().is_some_and(|pfx| {
                            prev.local_path.as_deref().is_some_and(|lp| {
                                lp.trim_matches('/').to_lowercase().starts_with(pfx)
                            })
                        });
                    if prev_touches_descendant {
                        blocked = true;
                        break;
                    }
                }
                if !blocked {
                    for c in conflicts {
                        let conflict_under_folder = has_ancestor(&c.item_id, trash_id, &parent_map)
                            || c.server_parent_id.as_deref() == Some(trash_id)
                            || trash_prefix.as_deref().is_some_and(|pfx| {
                                c.local_path
                                    .trim_matches('/')
                                    .to_lowercase()
                                    .starts_with(pfx)
                            });
                        if conflict_under_folder {
                            blocked = true;
                            break;
                        }
                    }
                }
            }
        }

        if !blocked {
            if let Some(lp) = op.local_path.as_deref() {
                if pending_paths_before.contains(&lp.to_lowercase()) {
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
                    if pending_parents_names_before.contains(&(parent_key, name.to_lowercase())) {
                        blocked = true;
                    }
                }
            }
        }

        if !blocked {
            return Some(op.clone());
        }

        // Record this earlier op so later ops depending on its item, target path/name,
        // OR old path/name (for blocked renames/moves/trashes!) wait cleanly.
        earlier_ops.push(op);
        if let Some(id) = op.item_id.as_deref().filter(|s| !s.is_empty()) {
            pending_items_before.insert(id);
            if matches!(op.op.as_str(), OP_RENAME | OP_MOVE | OP_TRASH) {
                if let Some(remote) = remote_by_id.get(id) {
                    if !remote.path.is_empty() {
                        pending_paths_before.insert(remote.path.to_lowercase());
                    }
                    pending_parents_names_before
                        .insert((remote.parent_id.clone(), remote.name.to_lowercase()));
                }
            }
        }
        if let Some(lp) = op.local_path.as_deref().filter(|s| !s.is_empty()) {
            pending_paths_before.insert(lp.to_lowercase());
        }
        if let Some(name) = op.name.as_deref().filter(|s| !s.is_empty()) {
            let parent_key = op
                .destination_parent_id
                .as_deref()
                .or(op.parent_id.as_deref())
                .unwrap_or("")
                .to_string();
            pending_parents_names_before.insert((parent_key, name.to_lowercase()));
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
/// Never panics on malformed or non-ASCII inputs.
pub fn parse_rfc3339_unix_secs(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if !s.is_ascii() || s.len() < 20 {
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
    let year: i64 = s.get(0..4)?.parse().ok()?;
    let month: u32 = s.get(5..7)?.parse().ok()?;
    let day: u32 = s.get(8..10)?.parse().ok()?;
    let hour: i64 = s.get(11..13)?.parse().ok()?;
    let minute: i64 = s.get(14..16)?.parse().ok()?;
    let second: i64 = s.get(17..19)?.parse().ok()?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }

    let mut rest = s.get(19..)?;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let frac_len = after_dot.bytes().take_while(|b| b.is_ascii_digit()).count();
        if frac_len == 0 {
            return None;
        }
        rest = after_dot.get(frac_len..)?;
    }

    let offset_secs: i64 = if rest.eq_ignore_ascii_case("Z") {
        0
    } else if rest.len() == 6 && (rest.starts_with('+') || rest.starts_with('-')) {
        let sign = if rest.starts_with('+') { 1 } else { -1 };
        if rest.as_bytes().get(3) != Some(&b':') {
            return None;
        }
        let oh: i64 = rest.get(1..3)?.parse().ok()?;
        let om: i64 = rest.get(4..6)?.parse().ok()?;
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

fn sync_dir(dir: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        let f = fs::File::open(dir).map_err(|source| DriveError::Io {
            path: dir.to_path_buf(),
            source,
        })?;
        f.sync_all().map_err(|source| DriveError::Io {
            path: dir.to_path_buf(),
            source,
        })?;
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
    }
    Ok(())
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

    fn sample_file(
        id: &str,
        parent_id: &str,
        name: &str,
        path: &str,
        etag: &str,
    ) -> RemoteDriveItem {
        RemoteDriveItem {
            id: id.to_string(),
            parent_id: parent_id.to_string(),
            name: name.to_string(),
            kind: "file".to_string(),
            size_bytes: 5,
            modified_at: Some("2026-12-22T10:00:00Z".to_string()),
            path: path.to_string(),
            mime_type: Some("text/plain".to_string()),
            write_etag: Some(etag.to_string()),
            content_sha256: Some(sha256_bytes_hex(b"hello")),
            last_modified_device_name: None,
            last_modified_source: None,
            starred: false,
            hidden: false,
        }
    }

    fn sample_folder(id: &str, parent_id: &str, name: &str, path: &str) -> RemoteDriveItem {
        RemoteDriveItem {
            id: id.to_string(),
            parent_id: parent_id.to_string(),
            name: name.to_string(),
            kind: "folder".to_string(),
            size_bytes: 0,
            modified_at: None,
            path: path.to_string(),
            mime_type: None,
            write_etag: None,
            content_sha256: None,
            last_modified_device_name: None,
            last_modified_source: None,
            starred: false,
            hidden: false,
        }
    }

    #[test]
    fn conflict_copy_name_formats_extensions_dotfiles_devices_dates_and_non_ascii_timestamps() {
        assert_eq!(format_unix_date_utc(1_797_984_000), "2026-12-23");
        assert_eq!(
            parse_rfc3339_unix_secs("2026-12-23T00:00:00Z"),
            Some(1_797_984_000)
        );
        assert_eq!(
            parse_rfc3339_unix_secs("2026-12-23T02:00:00.500+02:00"),
            Some(1_797_984_000)
        );
        // Non-ASCII malformed timestamp must return None, never panic!
        assert_eq!(parse_rfc3339_unix_secs("🔥🔥🔥-12-23T00:00:00Z"), None);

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
                &[sample_file(
                    "itm_shared_doc",
                    "",
                    "notes.md",
                    "notes.md",
                    "\"etag-orig\"",
                )],
                10,
            )
            .unwrap();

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

        let remaining = engine.storage().list_pending_changes().unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id, coalesced.id);
    }

    #[test]
    fn edit_saved_during_in_progress_upload_appends_new_op_with_unique_staged_file() {
        let (_tmp, engine) = make_engine("http://127.0.0.1:9", 1_797_984_000);
        engine
            .storage()
            .replace_remote_tree(
                &[sample_file("itm_1", "", "doc.md", "doc.md", "\"etag-1\"")],
                1,
            )
            .unwrap();

        let mut op1 = engine.queue_edit_file("itm_1", b"v2-uploading").unwrap();
        // Simulate replay marking op1 in_progress.
        op1.state = STATE_IN_PROGRESS.to_string();
        engine.storage().upsert_pending_change(&op1).unwrap();

        // User saves again while op1 is uploading -> MUST create a distinct op2 + unique file!
        let op2 = engine
            .queue_edit_file("itm_1", b"v3-saved-mid-upload")
            .unwrap();
        assert_ne!(op1.id, op2.id);
        assert_ne!(op1.payload_path, op2.payload_path);
        assert_eq!(op2.state, STATE_QUEUED);

        let all = engine.storage().list_pending_changes().unwrap();
        assert_eq!(all.len(), 2);
        // Completing op1 chains new etag into op2 and preserves op2's staged file!
        engine
            .storage()
            .complete_pending_change_and_chain(
                &op1.id,
                None,
                Some("itm_1"),
                Some("\"etag-1\""),
                Some("\"etag-2\""),
            )
            .unwrap();
        let op2_after = engine
            .storage()
            .get_pending_change(&op2.id)
            .unwrap()
            .unwrap();
        assert_eq!(op2_after.expected_write_etag.as_deref(), Some("\"etag-2\""));
        let p2 = engine
            .storage()
            .paths()
            .resolve_durable_relative_path(op2_after.payload_path.as_deref().unwrap())
            .unwrap();
        assert_eq!(fs::read(p2).unwrap(), b"v3-saved-mid-upload");
    }

    #[test]
    fn causal_scheduler_blocks_folder_trash_on_descendant_work_and_reserves_old_rename_path() {
        let (_tmp, engine) = make_engine("http://127.0.0.1:9", 1_797_984_000);
        engine
            .storage()
            .replace_remote_tree(
                &[
                    sample_folder("fld_f", "", "F", "F"),
                    sample_folder("fld_g", "", "G", "G"),
                    sample_file("itm_a", "fld_f", "a.md", "F/a.md", "\"etag-a\""),
                ],
                1,
            )
            .unwrap();

        // Conflict on F/a.md, then User moves F/a.md -> G, then trashes F, plus creates G/ok.md.
        let mut edit_a = engine.queue_edit_file("itm_a", b"edit").unwrap();
        edit_a.state = STATE_CONFLICT.to_string();
        engine.storage().upsert_pending_change(&edit_a).unwrap();
        engine
            .storage()
            .upsert_conflict(&ConflictRecord {
                id: "cnf_a".to_string(),
                item_id: "itm_a".to_string(),
                local_path: "F/a.md".to_string(),
                reason: CONFLICT_REASON_VERSION.to_string(),
                created_at: 10,
                pending_change_id: Some(edit_a.id.clone()),
                ..Default::default()
            })
            .unwrap();

        let _move_a = engine.queue_move("itm_a", Some("fld_g")).unwrap();
        let _trash_f = engine.queue_trash("fld_f").unwrap().unwrap();
        let indep_g = engine
            .queue_create_file(Some("fld_g"), "ok.md", b"independent")
            .unwrap();

        // trash F MUST stay blocked behind F/a.md's conflict & move, while G/ok.md runs!
        let next = engine.next_runnable_op().unwrap().unwrap();
        assert_eq!(next.id, indep_g.id);

        // Also test old-path reservation on blocked rename:
        // Rename itm_r (foo.txt -> bar.txt) is paused; creating a new foo.txt must wait!
        let (_tmp2, engine2) = make_engine("http://127.0.0.1:9", 1_797_984_000);
        engine2
            .storage()
            .replace_remote_tree(
                &[sample_file("itm_r", "", "foo.txt", "foo.txt", "\"etag-r\"")],
                1,
            )
            .unwrap();
        let mut ren = engine2.queue_rename("itm_r", "bar.txt").unwrap();
        ren.state = STATE_CONFLICT.to_string();
        engine2.storage().upsert_pending_change(&ren).unwrap();
        let _create_foo = engine2
            .queue_create_file(None, "foo.txt", b"new foo")
            .unwrap();
        assert!(
            engine2.next_runnable_op().unwrap().is_none(),
            "create at old name of blocked rename MUST wait"
        );
    }

    #[test]
    fn queueing_with_stale_temp_id_resolves_to_mapped_server_id_and_unsent_folder_trash_cancels_subtree(
    ) {
        let (_tmp, engine) = make_engine("http://127.0.0.1:9", 1_797_984_000);
        let fld = engine.queue_create_folder(None, "LocalDir").unwrap();
        let temp_fld = fld.item_id.clone().unwrap();
        let child = engine
            .queue_create_file(Some(&temp_fld), "c.txt", b"child")
            .unwrap();
        assert_eq!(engine.storage().list_pending_changes().unwrap().len(), 2);

        // Deleting unsent local folder cancels both the folder AND its child cleanly!
        assert!(engine.queue_trash(&temp_fld).unwrap().is_none());
        assert!(engine.storage().list_pending_changes().unwrap().is_empty());
        assert!(!engine
            .storage()
            .paths()
            .resolve_durable_relative_path(child.payload_path.as_deref().unwrap())
            .unwrap()
            .exists());

        // Stale temp_id mapping resolution on subsequent queue_* calls:
        let fld2 = engine.queue_create_folder(None, "SyncedDir").unwrap();
        let temp_fld2 = fld2.item_id.clone().unwrap();
        engine
            .storage()
            .complete_pending_change_and_chain(
                &fld2.id,
                Some((&temp_fld2, "itm_real_dir")),
                Some("itm_real_dir"),
                None,
                None,
            )
            .unwrap();
        let child2 = engine
            .queue_create_file(Some(&temp_fld2), "late.txt", b"ok")
            .unwrap();
        assert_eq!(child2.parent_id.as_deref(), Some("itm_real_dir"));
        assert!(engine.next_runnable_op().unwrap().is_some());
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
    async fn transient_503_or_network_drop_keeps_queue_queued_instead_of_permanently_failing() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        tokio::spawn(async move {
            // Request 1 returns 503 Service Unavailable (transient outage).
            let (mut s1, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let _ = s1.read(&mut buf).await;
            let body = r#"{"code":"service_unavailable","detail":"try again"}"#;
            let resp = format!(
                "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/problem+json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = s1.write_all(resp.as_bytes()).await;
            let _ = s1.shutdown().await;

            // After reconnect, requests 2 & 3 succeed!
            for (id, name) in [("itm_1", "a.txt"), ("itm_2", "b.txt")] {
                let (mut s, _) = listener.accept().await.unwrap();
                let mut b = vec![0u8; 4096];
                let _ = s.read(&mut b).await;
                let ok_body = format!(
                    r#"{{"id":"{id}","parent_id":"","name":"{name}","kind":"file","size_bytes":1,"path":"{name}","write_etag":"\"e1\"","etag":"\"e1\""}}"#
                );
                let ok_resp = format!(
                    "HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nETag: \"e1\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{ok_body}",
                    ok_body.len()
                );
                let _ = s.write_all(ok_resp.as_bytes()).await;
                let _ = s.shutdown().await;
            }
        });

        let (_tmp, engine) = make_engine(&format!("http://{addr}"), 1_797_984_000);
        let op1 = engine.queue_create_file(None, "a.txt", b"a").unwrap();
        let op2 = engine.queue_create_file(None, "b.txt", b"b").unwrap();

        let rep1 = engine.replay_all("tok").await.unwrap();
        assert!(rep1.stopped_transient_error.is_some());
        assert!(rep1.failed.is_empty());
        // BOTH ops stay strictly `queued` — neither was permanently failed!
        assert_eq!(
            engine
                .storage()
                .get_pending_change(&op1.id)
                .unwrap()
                .unwrap()
                .state,
            STATE_QUEUED
        );
        assert_eq!(
            engine
                .storage()
                .get_pending_change(&op2.id)
                .unwrap()
                .unwrap()
                .state,
            STATE_QUEUED
        );

        // Reconnect pass completes BOTH ops cleanly!
        let rep2 = engine.replay_all("tok").await.unwrap();
        assert!(rep2.stopped_transient_error.is_none());
        assert!(rep2.failed.is_empty());
        assert_eq!(rep2.completed.len(), 2);
        assert!(engine.storage().list_pending_changes().unwrap().is_empty());
    }

    #[tokio::test]
    async fn scripted_tus_offset_mismatch_recovers_via_head_and_chains_committed_etag() {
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
                MockResp {
                    status: "201 Created",
                    headers: vec![
                        ("Location", "/api/v1/uploads/upl_test1"),
                        ("Upload-Offset", "0"),
                        ("Tus-Resumable", "1.0.0"),
                    ],
                    body: String::new(),
                },
                MockResp {
                    status: "409 Conflict",
                    headers: vec![
                        ("Content-Type", "application/problem+json"),
                        ("Upload-Offset", "4"),
                    ],
                    body: r#"{"code":"upload_offset_mismatch","detail":"stale","upload_offset":4}"#
                        .to_string(),
                },
                MockResp {
                    status: "200 OK",
                    headers: vec![
                        ("Upload-Offset", "4"),
                        ("Upload-Length", "8"),
                        ("Tus-Resumable", "1.0.0"),
                    ],
                    body: String::new(),
                },
                // Final PATCH returns committed ETag "etag-tus-1".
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
                // Simulate ANOTHER device editing the item right before our follow-up GET!
                // GET returns "etag-other-device" — we MUST still chain "etag-tus-1" so our
                // next queued op detects the conflict instead of overwriting the other device!
                MockResp {
                    status: "200 OK",
                    headers: vec![("Content-Type", "application/json")],
                    body: r#"{"id":"itm_tus_1","parent_id":"","name":"big.bin","kind":"file","size_bytes":8,"path":"big.bin","write_etag":"\"etag-other-device\""}"#.to_string(),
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

        let create_op = engine
            .queue_create_file(None, "big.bin", b"01234567")
            .unwrap();
        let rename_op = engine
            .queue_rename(create_op.item_id.as_deref().unwrap(), "big-renamed.bin")
            .unwrap();
        let outcome = engine.replay_next("tok").await.unwrap();
        assert!(matches!(
            outcome,
            ReplayStepOutcome::Completed {
                item_id: Some(ref id),
                new_write_etag: Some(ref etag),
                used_tus: true,
                ..
            } if id == "itm_tus_1" && etag == "\"etag-tus-1\""
        ));
        let chained_rename = engine
            .storage()
            .get_pending_change(&rename_op.id)
            .unwrap()
            .unwrap();
        assert_eq!(
            chained_rename.expected_write_etag.as_deref(),
            Some("\"etag-tus-1\""),
            "tus MUST chain its own committed_etag, never a later remote device's ETag from GET"
        );
        assert_eq!(seen_requests.lock().unwrap().len(), 5);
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
                MockBinResp {
                    status: "412 Precondition Failed",
                    headers: vec![("Content-Type", "application/problem+json")],
                    body: br#"{"code":"version_conflict","detail":"stale","etag":"\"etag-v2\""}"#
                        .to_vec(),
                },
                MockBinResp {
                    status: "200 OK",
                    headers: vec![("Content-Type", "application/json")],
                    body: br#"{"id":"itm_1","parent_id":"","name":"same.md","kind":"file","size_bytes":14,"path":"same.md","write_etag":"\"etag-v2\""}"#.to_vec(),
                },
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

        let remaining = engine.storage().list_pending_changes().unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(
            remaining[0].expected_write_etag.as_deref(),
            Some("\"etag-v2\"")
        );
    }

    #[test]
    fn queue_edit_file_coalesces_and_requeues_failed_pending_change() {
        let (_tmp, engine) = make_engine("http://127.0.0.1:9", 1_797_984_000);
        engine
            .storage()
            .replace_remote_tree(
                &[RemoteDriveItem {
                    id: "itm_fail".to_string(),
                    parent_id: String::new(),
                    name: "draft.md".to_string(),
                    kind: "file".to_string(),
                    size_bytes: 5,
                    modified_at: None,
                    path: "draft.md".to_string(),
                    mime_type: None,
                    write_etag: Some("\"etag-1\"".to_string()),
                    content_sha256: None,
                    last_modified_device_name: None,
                    last_modified_source: None,
                    starred: false,
                    hidden: false,
                }],
                1,
            )
            .unwrap();

        let mut failed_edit = engine.queue_edit_file("itm_fail", b"bad payload").unwrap();
        let old_key = failed_edit.idempotency_key.clone();
        failed_edit.state = STATE_FAILED.to_string();
        failed_edit.last_error = Some("413 payload_too_large".to_string());
        engine
            .storage()
            .upsert_pending_change(&failed_edit)
            .unwrap();

        // Next runnable op is None while failed.
        assert!(engine.next_runnable_op().unwrap().is_none());

        // A subsequent local save coalesces into the failed op and transitions it back to queued
        // with a fresh Idempotency-Key and updated payload bytes.
        let requeued = engine.queue_edit_file("itm_fail", b"fixed bytes").unwrap();
        assert_eq!(requeued.id, failed_edit.id);
        assert_eq!(requeued.state, STATE_QUEUED);
        assert_eq!(requeued.last_error, None);
        assert_ne!(requeued.idempotency_key, old_key);
        assert_eq!(requeued.local_size_bytes, Some(11));

        let ops = engine.storage().list_pending_changes().unwrap();
        assert_eq!(ops.len(), 1);
        assert_eq!(ops[0].state, STATE_QUEUED);

        let runnable = engine
            .next_runnable_op()
            .unwrap()
            .expect("requeued edit must now be runnable");
        assert_eq!(runnable.id, failed_edit.id);
    }

    #[test]
    fn queue_edit_file_requeues_earlier_failed_op_before_appending_edit() {
        let (_tmp, engine) = make_engine("http://127.0.0.1:9", 1_797_984_000);
        let mut created = engine
            .queue_create_file(None, "new-doc.md", b"initial")
            .unwrap();
        let temp_id = created.item_id.clone().unwrap();
        created.state = STATE_FAILED.to_string();
        created.last_error = Some("422 invalid".to_string());
        engine.storage().upsert_pending_change(&created).unwrap();

        let _rename = engine.queue_rename(&temp_id, "renamed-doc.md").unwrap();
        assert!(engine.next_runnable_op().unwrap().is_none());

        let new_edit = engine.queue_edit_file(&temp_id, b"updated").unwrap();
        assert_eq!(new_edit.state, STATE_QUEUED);

        let first = engine
            .next_runnable_op()
            .unwrap()
            .expect("earlier failed create must be requeued so subsequent edit is not deadlocked");
        assert_eq!(first.id, created.id);
        assert_eq!(first.state, STATE_QUEUED);
    }
}

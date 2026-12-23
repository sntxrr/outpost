//! Outpost Drive Sync & Policy Core: initial recursive tree snapshot, page-1
//! `X-Outpost-Latest-Seq` delta catch-up, `410 sync_cursor_expired` recovery, and
//! live SSE reconciliation (ADR-0039).

use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::sync::Arc;

use crate::adapter::{ContentStore, OsSyncAdapter, TreeChangeBatch};
use crate::error::{DriveError, Result};
use crate::http::{DriveHttpClient, RecursiveListingPage};
use crate::sse::{SseEvent, SseStream};
use crate::storage::{AccountStorage, RemoteDriveItem};

const PILLAR_DRIVE: &str = "drive";
const RESOURCE_TYPE_ITEM: &str = "item";

/// Tunable parameters for [`SyncEngine`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SyncConfig {
    /// Page size for `GET /api/v1/drive/items?recursive=true` (server default 500, max 1000).
    pub recursive_page_limit: u32,
    /// Page size for `GET /api/v1/sync/changes` (server max 200).
    pub delta_page_limit: u32,
    /// Whether to include hidden dotfiles/folders (`show_hidden=true` by default so
    /// directories such as `Notes/.obsidian/` sync across devices).
    pub show_hidden: bool,
}

impl Default for SyncConfig {
    fn default() -> Self {
        Self {
            recursive_page_limit: 500,
            delta_page_limit: 200,
            show_hidden: true,
        }
    }
}

/// Outcome of a single delta-sync or recovery step.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SyncStepResult {
    /// Initial mount performed a full recursive snapshot followed by delta catch-up.
    InitialSnapshot(TreeChangeBatch),
    /// Incremental delta catch-up succeeded without needing a full resync.
    Delta(TreeChangeBatch),
    /// Server returned `410 sync_cursor_expired`; rebuilt ONLY the disposable cache
    /// tier via full recursive snapshot + delta catch-up without touching durable state.
    RecoveredFromCursorExpired {
        pruned_before_seq: i64,
        batch: TreeChangeBatch,
    },
}

/// Outcome of processing one SSE event from `GET /api/v1/events?pillars=drive`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SseEventOutcome {
    /// Applied live Drive item changes via sequential delta catch-up from the saved cursor.
    Applied(TreeChangeBatch),
    /// Skipped an already-applied `item.changed` sequence number (idempotent replay).
    IgnoredDuplicate { seq: i64 },
    /// Rebuilt ONLY the disposable cache tier in response to `event: resync.required`
    /// or `410 sync_cursor_expired` during SSE catch-up.
    Resynced {
        reason: String,
        batch: TreeChangeBatch,
    },
    /// Server closed the stream with `event: auth.revoked` (real `OAuthTeardownReason`).
    /// `OsSyncAdapter::on_revocation_started` has already been invoked best-effort; callers
    /// MUST now confirm `wipe` vs. `lock` via [`crate::revocation::RevocationCoordinator`].
    AuthRevoked { reason: String },
    /// Server closed the stream with `event: auth.expired`; caller should refresh tokens.
    AuthExpired { reason: String },
    /// Non-tree operational SSE event (`job.updated`, `preview.ready`, `sync.status`, etc.).
    Operational(SseEvent),
}

/// Decoupled Sync & Policy Core orchestrating two-tier storage, `ContentStore`,
/// and `OsSyncAdapter` against an Outpost Instance.
pub struct SyncEngine {
    client: DriveHttpClient,
    storage: Arc<AccountStorage>,
    content_store: Arc<dyn ContentStore>,
    os_adapter: Arc<dyn OsSyncAdapter>,
    config: SyncConfig,
}

impl SyncEngine {
    /// Creates a new `SyncEngine` with default [`SyncConfig`].
    pub fn new(
        client: DriveHttpClient,
        storage: Arc<AccountStorage>,
        content_store: Arc<dyn ContentStore>,
        os_adapter: Arc<dyn OsSyncAdapter>,
    ) -> Self {
        Self::with_config(
            client,
            storage,
            content_store,
            os_adapter,
            SyncConfig::default(),
        )
    }

    /// Creates a new `SyncEngine` with explicit [`SyncConfig`].
    pub fn with_config(
        client: DriveHttpClient,
        storage: Arc<AccountStorage>,
        content_store: Arc<dyn ContentStore>,
        os_adapter: Arc<dyn OsSyncAdapter>,
        config: SyncConfig,
    ) -> Self {
        Self {
            client,
            storage,
            content_store,
            os_adapter,
            config,
        }
    }

    /// Returns a reference to the underlying two-tier storage.
    pub fn storage(&self) -> &Arc<AccountStorage> {
        &self.storage
    }

    fn ensure_not_locked(&self) -> Result<()> {
        let status = self.storage.lock_status()?;
        if status.locked {
            return Err(DriveError::AccountLocked {
                reason: status.reason,
            });
        }
        Ok(())
    }

    fn notify_if_protocol_too_old(&self, err: &DriveError) {
        if let DriveError::ProtocolTooOld { min_revision, .. } = err {
            let _ = self.os_adapter.on_protocol_too_old(*min_revision);
        }
    }

    /// Performs a full recursive snapshot (`GET /api/v1/drive/items?recursive=true&show_hidden=...`),
    /// captures **page 1's `X-Outpost-Latest-Seq`**, clears disposable auto-cache blocks
    /// before atomically replacing the remote tree snapshot (never touching durable state),
    /// and replays `GET /api/v1/sync/changes?since=<page1_seq>&pillars=drive`.
    pub async fn initial_sync(&self, access_token: &str) -> Result<TreeChangeBatch> {
        self.initial_sync_with_page_hook(access_token, |_page_num, _page| async { Ok(()) })
            .await
    }

    /// Same as [`Self::initial_sync`], invoking `on_after_page(page_number, &page)`
    /// after each recursive listing page returns (1-indexed). Used by integration tests
    /// to trigger deterministic mid-listing renames, moves, uploads, and deletes with
    /// zero sleeps.
    pub async fn initial_sync_with_page_hook<F, Fut>(
        &self,
        access_token: &str,
        mut on_after_page: F,
    ) -> Result<TreeChangeBatch>
    where
        F: FnMut(usize, &RecursiveListingPage) -> Fut,
        Fut: Future<Output = Result<()>>,
    {
        self.ensure_not_locked()?;
        self.full_snapshot_and_catchup_inner(access_token, &mut on_after_page, true)
            .await
    }

    async fn full_snapshot_and_catchup_inner<F, Fut>(
        &self,
        access_token: &str,
        on_after_page: &mut F,
        allow_retry_on_410: bool,
    ) -> Result<TreeChangeBatch>
    where
        F: FnMut(usize, &RecursiveListingPage) -> Fut,
        Fut: Future<Output = Result<()>>,
    {
        let mut cursor: Option<String> = None;
        let mut page1_seq: Option<i64> = None;
        let mut items_by_id: BTreeMap<String, RemoteDriveItem> = BTreeMap::new();
        let mut page_num: usize = 0;

        loop {
            page_num += 1;
            let page = self
                .client
                .list_drive_items_recursive(
                    access_token,
                    cursor.as_deref(),
                    Some(self.config.recursive_page_limit),
                    self.config.show_hidden,
                )
                .await
                .inspect_err(|err| self.notify_if_protocol_too_old(err))?;

            if page_num == 1 {
                page1_seq = Some(page.latest_seq);
            }
            for item in &page.items {
                items_by_id.insert(item.id.clone(), item.clone());
            }

            on_after_page(page_num, &page).await?;

            if !page.has_more {
                break;
            }
            let next = page.next_cursor.filter(|c| !c.is_empty()).ok_or_else(|| {
                DriveError::InvalidResponse(
                    "recursive Drive listing reported has_more=true without next_cursor"
                        .to_string(),
                )
            })?;
            cursor = Some(next);
        }

        let baseline_seq = page1_seq.unwrap_or(0);
        let snapshot_items: Vec<RemoteDriveItem> = items_by_id.into_values().collect();

        // Clear disposable auto-cache blocks BEFORE advancing cursor_seq/tree so a crash
        // can never leave stale cached blocks under a newer cursor. Durable offline/,
        // Pending Changes, and conflicts stay completely untouched.
        self.content_store.on_cache_reset()?;
        self.storage
            .replace_remote_tree(&snapshot_items, baseline_seq)?;

        // Announce the full snapshot immediately so even if post-snapshot delta fails
        // mid-way, the OS adapter has already refreshed the full tree.
        let snapshot_batch = TreeChangeBatch {
            full_snapshot: true,
            upserted: snapshot_items,
            removed: Vec::new(),
            cursor_seq: baseline_seq,
        };
        self.os_adapter.on_tree_reconciled(&snapshot_batch)?;

        // Immediately replay delta changes from page 1's X-Outpost-Latest-Seq.
        let delta_batch = match self
            .catch_up_delta_internal(access_token, baseline_seq)
            .await
        {
            Ok(batch) => batch,
            Err(DriveError::SyncCursorExpired { .. }) if allow_retry_on_410 => {
                return Box::pin(self.full_snapshot_and_catchup_inner(
                    access_token,
                    on_after_page,
                    false,
                ))
                .await;
            }
            Err(err) => {
                self.notify_if_protocol_too_old(&err);
                return Err(err);
            }
        };

        let reconciled_items = self.storage.list_remote_items()?;
        let final_cursor = self.storage.sync_state()?.cursor_seq;
        Ok(TreeChangeBatch {
            full_snapshot: true,
            upserted: reconciled_items,
            removed: delta_batch.removed,
            cursor_seq: final_cursor,
        })
    }

    /// Runs incremental delta catch-up from the persisted sync cursor, automatically
    /// performing initial mount if no snapshot exists yet or full `410 sync_cursor_expired`
    /// recovery without touching durable state.
    pub async fn sync_delta_or_recover(&self, access_token: &str) -> Result<SyncStepResult> {
        self.ensure_not_locked()?;
        let state = self.storage.sync_state()?;
        if !state.snapshot_complete {
            let batch = self.initial_sync(access_token).await?;
            return Ok(SyncStepResult::InitialSnapshot(batch));
        }

        match self
            .catch_up_delta_internal(access_token, state.cursor_seq)
            .await
        {
            Ok(batch) => Ok(SyncStepResult::Delta(batch)),
            Err(DriveError::SyncCursorExpired {
                pruned_before_seq, ..
            }) => {
                let batch = self.initial_sync(access_token).await?;
                Ok(SyncStepResult::RecoveredFromCursorExpired {
                    pruned_before_seq,
                    batch,
                })
            }
            Err(err) => {
                self.notify_if_protocol_too_old(&err);
                Err(err)
            }
        }
    }

    /// Ensures initial snapshot / delta catch-up is up to date (including `410` recovery)
    /// BEFORE opening `GET /api/v1/events?pillars=drive` with `Last-Event-ID`.
    pub async fn sync_and_open_sse(
        &self,
        access_token: &str,
    ) -> Result<(SyncStepResult, SseStream)> {
        self.ensure_not_locked()?;
        let step = self.sync_delta_or_recover(access_token).await?;
        let cursor_seq = self.storage.sync_state()?.cursor_seq;
        let stream = self
            .client
            .open_events_stream(access_token, Some(cursor_seq))
            .await
            .inspect_err(|err| self.notify_if_protocol_too_old(err))?;
        Ok((step, stream))
    }

    /// Processes one event read from `GET /api/v1/events?pillars=drive`.
    ///
    /// Treats `event: item.changed` as a wake-up signal and runs sequential delta catch-up
    /// from the persisted cursor (`GET /api/v1/sync/changes?since=<cursor>&pillars=drive`)
    /// so out-of-order SSE deliveries or transient item-fetch errors can NEVER advance the
    /// cursor past an unapplied change.
    pub async fn apply_sse_event(
        &self,
        access_token: &str,
        event: SseEvent,
    ) -> Result<SseEventOutcome> {
        match event {
            SseEvent::ItemChanged(ev) => {
                let current_cursor = self.storage.sync_state()?.cursor_seq;
                if ev.seq <= current_cursor {
                    return Ok(SseEventOutcome::IgnoredDuplicate { seq: ev.seq });
                }

                match self.sync_delta_or_recover(access_token).await? {
                    SyncStepResult::Delta(batch) => Ok(SseEventOutcome::Applied(batch)),
                    SyncStepResult::InitialSnapshot(batch) => Ok(SseEventOutcome::Resynced {
                        reason: "initial_snapshot".to_string(),
                        batch,
                    }),
                    SyncStepResult::RecoveredFromCursorExpired { batch, .. } => {
                        Ok(SseEventOutcome::Resynced {
                            reason: "cursor_expired".to_string(),
                            batch,
                        })
                    }
                }
            }
            SseEvent::ResyncRequired(ev) => {
                let batch = self.initial_sync(access_token).await?;
                Ok(SseEventOutcome::Resynced {
                    reason: ev.reason,
                    batch,
                })
            }
            SseEvent::AuthRevoked(ev) => {
                let trimmed = ev.reason.trim();
                let reason_opt = (!trimmed.is_empty()).then_some(trimmed);
                // Best-effort unmount signal; never block callers from confirming wipe vs. lock.
                let _ = self.os_adapter.on_revocation_started(reason_opt);
                Ok(SseEventOutcome::AuthRevoked { reason: ev.reason })
            }
            SseEvent::AuthExpired(ev) => Ok(SseEventOutcome::AuthExpired { reason: ev.reason }),
            other => Ok(SseEventOutcome::Operational(other)),
        }
    }

    async fn catch_up_delta_internal(
        &self,
        access_token: &str,
        start_since: i64,
    ) -> Result<TreeChangeBatch> {
        let mut since = start_since;
        let mut total_upserted: BTreeMap<String, RemoteDriveItem> = BTreeMap::new();
        let mut total_removed: BTreeSet<String> = BTreeSet::new();

        loop {
            let page = self
                .client
                .list_sync_changes(access_token, since, Some(self.config.delta_page_limit))
                .await
                .inspect_err(|err| self.notify_if_protocol_too_old(err))?;

            let mut page_max_seq = since;
            // Coalesce multiple changes to the same item within a single delta page so
            // repeated edits or upsert-then-delete skip redundant HTTP fetches.
            let mut latest_op_by_item: BTreeMap<String, String> = BTreeMap::new();
            for ch in &page.items {
                if ch.seq > page_max_seq {
                    page_max_seq = ch.seq;
                }
                if ch.pillar == PILLAR_DRIVE && ch.resource_type == RESOURCE_TYPE_ITEM {
                    latest_op_by_item.insert(ch.resource_id.clone(), ch.op.clone());
                }
            }

            let mut page_upserts: Vec<RemoteDriveItem> = Vec::new();
            let mut page_deletes: Vec<String> = Vec::new();

            for (resource_id, op) in latest_op_by_item {
                match op.as_str() {
                    "delete" => {
                        // Evict cached content BEFORE committing the new cursor.
                        self.content_store.on_remote_item_removed(&resource_id)?;
                        page_deletes.push(resource_id);
                    }
                    "upsert" => {
                        let existing = self.storage.get_remote_item(&resource_id)?;
                        match self
                            .client
                            .get_drive_item(access_token, &resource_id, self.config.show_hidden)
                            .await
                            .inspect_err(|err| self.notify_if_protocol_too_old(err))?
                        {
                            Some(item) => {
                                // Only invalidate cached content blocks when content version
                                // actually changed (renames/moves/stars keep cached blocks hot).
                                let content_changed = existing
                                    .as_ref()
                                    .map(|prev| prev.content_version_differs(&item))
                                    .unwrap_or(true);
                                if content_changed {
                                    self.content_store.on_remote_item_updated(&item)?;
                                }
                                page_upserts.push(item);
                            }
                            None => {
                                // Outpost returned 404 code="not_found": item was removed.
                                self.content_store.on_remote_item_removed(&resource_id)?;
                                page_deletes.push(resource_id);
                            }
                        }
                    }
                    _ => {}
                }
            }

            let next_cursor = if page.has_more {
                if page_max_seq <= since {
                    return Err(DriveError::InvalidResponse(
                        "sync changes reported has_more=true without advancing sequence number"
                            .to_string(),
                    ));
                }
                page_max_seq
            } else {
                page_max_seq.max(page.latest_seq)
            };

            // Atomically commit this page's upserts, deletes, and cursor_seq together,
            // then notify the OS adapter immediately so partial later failures never hide
            // committed pages.
            self.storage
                .apply_remote_batch(&page_upserts, &page_deletes, next_cursor)?;

            if !page_upserts.is_empty() || !page_deletes.is_empty() {
                let page_batch = TreeChangeBatch {
                    full_snapshot: false,
                    upserted: page_upserts.clone(),
                    removed: page_deletes.clone(),
                    cursor_seq: next_cursor,
                };
                self.os_adapter.on_tree_reconciled(&page_batch)?;
            }

            for item in page_upserts {
                total_removed.remove(&item.id);
                total_upserted.insert(item.id.clone(), item);
            }
            for id in page_deletes {
                total_upserted.remove(&id);
                total_removed.insert(id);
            }

            since = next_cursor;
            if !page.has_more {
                break;
            }
        }

        Ok(TreeChangeBatch {
            full_snapshot: false,
            upserted: total_upserted.into_values().collect(),
            removed: total_removed.into_iter().collect(),
            cursor_seq: since,
        })
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::Mutex;

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use crate::adapter::{LocalContentStore, NoopOsSyncAdapter};
    use crate::config::{AccountKey, DriveClientConfig, InstanceUrl};
    use crate::sse::{ItemChangedEvent, ResyncRequiredEvent};
    use crate::storage::{AvailableOfflineMark, PendingChangeRecord, StorageRoots};

    struct ScriptedResponse {
        status: &'static str,
        headers: Vec<(&'static str, &'static str)>,
        body: String,
    }

    async fn spawn_scripted_http_server(
        responses: Vec<ScriptedResponse>,
    ) -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let reqs_clone = Arc::clone(&requests);

        tokio::spawn(async move {
            for r in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 8192];
                let n = stream.read(&mut buf).await.unwrap();
                let req_str = String::from_utf8_lossy(&buf[..n]).to_string();
                let first_line = req_str.lines().next().unwrap_or("").to_string();
                reqs_clone.lock().unwrap().push(first_line);

                let mut head = format!(
                    "HTTP/1.1 {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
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

        (format!("http://{addr}"), requests)
    }

    #[tokio::test]
    async fn initial_sync_captures_page1_seq_and_replays_delta_changes() {
        let responses = vec![
            ScriptedResponse {
                status: "200 OK",
                headers: vec![("X-Outpost-Latest-Seq", "10")],
                body: r#"{"items":[{"id":"drv_1","name":"a.txt","kind":"file","path":"a.txt","size_bytes":5}],"next_cursor":"cur_1","has_more":true}"#.to_string(),
            },
            ScriptedResponse {
                status: "200 OK",
                headers: vec![("X-Outpost-Latest-Seq", "15")],
                body: r#"{"items":[{"id":"drv_2","name":"b.txt","kind":"file","path":"b.txt","size_bytes":6}],"has_more":false}"#.to_string(),
            },
            ScriptedResponse {
                status: "200 OK",
                headers: vec![],
                body: r#"{"items":[{"seq":12,"pillar":"drive","resource_type":"item","resource_id":"drv_1","op":"upsert","changed_at":"2026-12-22T00:00:00Z"},{"seq":15,"pillar":"drive","resource_type":"item","resource_id":"drv_2","op":"delete","changed_at":"2026-12-22T00:00:01Z"}],"latest_seq":15,"has_more":false}"#.to_string(),
            },
            ScriptedResponse {
                status: "200 OK",
                headers: vec![("X-Outpost-Latest-Seq", "15")],
                body: r#"{"id":"drv_1","name":"a-renamed.txt","kind":"file","path":"a-renamed.txt","size_bytes":5}"#.to_string(),
            },
        ];

        let (base_url, reqs) = spawn_scripted_http_server(responses).await;
        let tmp = tempfile::tempdir().unwrap();
        let url = InstanceUrl::parse(&base_url).unwrap();
        let key = AccountKey::new(url.clone(), "usr_1").unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let storage = Arc::new(AccountStorage::open(&roots, &key).unwrap());
        let content_store: Arc<dyn ContentStore> =
            Arc::new(LocalContentStore::new(storage.paths().clone()));
        let os_adapter: Arc<dyn OsSyncAdapter> = Arc::new(NoopOsSyncAdapter);
        let client = DriveHttpClient::new(DriveClientConfig::new(url)).unwrap();

        let engine = SyncEngine::with_config(
            client,
            Arc::clone(&storage),
            content_store,
            os_adapter,
            SyncConfig {
                recursive_page_limit: 1,
                ..SyncConfig::default()
            },
        );

        let batch = engine.initial_sync("tok").await.unwrap();
        assert!(batch.full_snapshot);
        assert_eq!(batch.cursor_seq, 15);
        assert_eq!(storage.sync_state().unwrap().cursor_seq, 15);
        assert!(storage.sync_state().unwrap().snapshot_complete);

        let items = storage.list_remote_items().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, "drv_1");
        assert_eq!(items[0].name, "a-renamed.txt");

        let recorded = reqs.lock().unwrap().clone();
        assert!(
            recorded[2].contains("/api/v1/sync/changes?since=10&pillars=drive"),
            "delta catch-up MUST use page 1 seq (10), got: {}",
            recorded[2]
        );
    }

    #[tokio::test]
    async fn out_of_order_sse_events_catch_up_via_delta_without_skipping_earlier_seq() {
        // Cursor starts at 9. SSE delivers seq=11 BEFORE seq=10!
        // Because apply_sse_event catches up via /api/v1/sync/changes?since=9, BOTH
        // seq=10 (drv_10) AND seq=11 (drv_11) are applied cleanly, and the late seq=10
        // SSE event is then ignored as an already-applied duplicate.
        let responses = vec![
            ScriptedResponse {
                status: "200 OK",
                headers: vec![],
                body: r#"{"items":[
                    {"seq":10,"pillar":"drive","resource_type":"item","resource_id":"drv_10","op":"upsert","changed_at":"2026-12-22T00:00:00Z"},
                    {"seq":11,"pillar":"drive","resource_type":"item","resource_id":"drv_11","op":"upsert","changed_at":"2026-12-22T00:00:01Z"}
                ],"latest_seq":11,"has_more":false}"#.to_string(),
            },
            ScriptedResponse {
                status: "200 OK",
                headers: vec![("X-Outpost-Latest-Seq", "11")],
                body: r#"{"id":"drv_10","name":"ten.txt","kind":"file","path":"ten.txt","size_bytes":3}"#.to_string(),
            },
            ScriptedResponse {
                status: "200 OK",
                headers: vec![("X-Outpost-Latest-Seq", "11")],
                body: r#"{"id":"drv_11","name":"eleven.txt","kind":"file","path":"eleven.txt","size_bytes":6}"#.to_string(),
            },
        ];

        let (base_url, _reqs) = spawn_scripted_http_server(responses).await;
        let tmp = tempfile::tempdir().unwrap();
        let url = InstanceUrl::parse(&base_url).unwrap();
        let key = AccountKey::new(url.clone(), "usr_1").unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let storage = Arc::new(AccountStorage::open(&roots, &key).unwrap());
        storage.replace_remote_tree(&[], 9).unwrap();

        let engine = SyncEngine::new(
            DriveHttpClient::new(DriveClientConfig::new(url)).unwrap(),
            Arc::clone(&storage),
            Arc::new(LocalContentStore::new(storage.paths().clone())),
            Arc::new(NoopOsSyncAdapter),
        );

        let ev_11 = SseEvent::ItemChanged(ItemChangedEvent {
            seq: 11,
            pillar: "drive".to_string(),
            resource_type: "item".to_string(),
            resource_id: "drv_11".to_string(),
            parent_id: None,
            etag: None,
            op: "upsert".to_string(),
        });
        let outcome_11 = engine.apply_sse_event("tok", ev_11).await.unwrap();
        assert!(matches!(outcome_11, SseEventOutcome::Applied(_)));
        assert!(storage.get_remote_item("drv_10").unwrap().is_some());
        assert!(storage.get_remote_item("drv_11").unwrap().is_some());
        assert_eq!(storage.sync_state().unwrap().cursor_seq, 11);

        // Late seq=10 arrives after seq=11 and is cleanly ignored without extra HTTP calls.
        let ev_10 = SseEvent::ItemChanged(ItemChangedEvent {
            seq: 10,
            pillar: "drive".to_string(),
            resource_type: "item".to_string(),
            resource_id: "drv_10".to_string(),
            parent_id: None,
            etag: None,
            op: "upsert".to_string(),
        });
        let outcome_10 = engine.apply_sse_event("tok", ev_10).await.unwrap();
        assert_eq!(outcome_10, SseEventOutcome::IgnoredDuplicate { seq: 10 });
    }

    #[tokio::test]
    async fn sse_resync_required_rebuilds_cache_and_locked_account_refuses_sync() {
        let responses = vec![
            ScriptedResponse {
                status: "200 OK",
                headers: vec![("X-Outpost-Latest-Seq", "50")],
                body: r#"{"items":[{"id":"drv_r","name":"resynced.md","kind":"file","path":"resynced.md","size_bytes":4}],"has_more":false}"#.to_string(),
            },
            ScriptedResponse {
                status: "200 OK",
                headers: vec![],
                body: r#"{"items":[],"latest_seq":50,"has_more":false}"#.to_string(),
            },
        ];

        let (base_url, _reqs) = spawn_scripted_http_server(responses).await;
        let tmp = tempfile::tempdir().unwrap();
        let url = InstanceUrl::parse(&base_url).unwrap();
        let key = AccountKey::new(url.clone(), "usr_1").unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let storage = Arc::new(AccountStorage::open(&roots, &key).unwrap());
        let local_content = LocalContentStore::new(storage.paths().clone());
        local_content
            .write_offline_bytes("drv_keep", b"durable-copy")
            .unwrap();

        let engine = SyncEngine::new(
            DriveHttpClient::new(DriveClientConfig::new(url)).unwrap(),
            Arc::clone(&storage),
            Arc::new(local_content.clone()),
            Arc::new(NoopOsSyncAdapter),
        );

        let resync = engine
            .apply_sse_event(
                "tok",
                SseEvent::ResyncRequired(ResyncRequiredEvent {
                    reason: "gap_too_large".to_string(),
                    latest_seq: 50,
                }),
            )
            .await
            .unwrap();
        assert!(matches!(
            resync,
            SseEventOutcome::Resynced { reason, .. } if reason == "gap_too_large"
        ));
        assert_eq!(storage.sync_state().unwrap().cursor_seq, 50);
        assert!(local_content.has_offline_bytes("drv_keep").unwrap());

        // Locked account MUST refuse to run sync until unlocked by the same User.
        storage.mark_locked(Some("password_changed")).unwrap();
        let err = engine
            .sync_delta_or_recover("tok")
            .await
            .expect_err("locked account must refuse sync");
        assert!(matches!(err, DriveError::AccountLocked { .. }));
    }

    #[tokio::test]
    async fn proxy_404_without_outpost_not_found_code_does_not_delete_offline_bytes() {
        let responses = vec![
            ScriptedResponse {
                status: "200 OK",
                headers: vec![],
                body: r#"{"items":[{"seq":2,"pillar":"drive","resource_type":"item","resource_id":"drv_1","op":"upsert","changed_at":"2026-12-22T00:00:00Z"}],"latest_seq":2,"has_more":false}"#.to_string(),
            },
            // Reverse proxy returns HTML 404 (not Outpost's RFC 9457 code="not_found").
            ScriptedResponse {
                status: "404 Not Found",
                headers: vec![],
                body: "<html><body>404 nginx</body></html>".to_string(),
            },
        ];

        let (base_url, _reqs) = spawn_scripted_http_server(responses).await;
        let tmp = tempfile::tempdir().unwrap();
        let url = InstanceUrl::parse(&base_url).unwrap();
        let key = AccountKey::new(url.clone(), "usr_1").unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let storage = Arc::new(AccountStorage::open(&roots, &key).unwrap());
        storage.replace_remote_tree(&[], 1).unwrap();
        let local_content = LocalContentStore::new(storage.paths().clone());
        local_content
            .write_offline_bytes("drv_1", b"do-not-delete")
            .unwrap();

        let engine = SyncEngine::new(
            DriveHttpClient::new(DriveClientConfig::new(url)).unwrap(),
            Arc::clone(&storage),
            Arc::new(local_content.clone()),
            Arc::new(NoopOsSyncAdapter),
        );

        let err = engine
            .sync_delta_or_recover("tok")
            .await
            .expect_err("proxy 404 must error instead of deleting offline bytes");
        assert!(matches!(err, DriveError::ApiError { status: 404, .. }));
        assert!(local_content.has_offline_bytes("drv_1").unwrap());
        assert_eq!(storage.sync_state().unwrap().cursor_seq, 1);
    }

    #[tokio::test]
    async fn cursor_expired_410_rebuilds_cache_while_preserving_durable_state() {
        let responses = vec![
            ScriptedResponse {
                status: "410 Gone",
                headers: vec![],
                body: r#"{"code":"sync_cursor_expired","detail":"pruned","pruned_before_seq":100,"latest_seq":120}"#.to_string(),
            },
            ScriptedResponse {
                status: "200 OK",
                headers: vec![("X-Outpost-Latest-Seq", "120")],
                body: r#"{"items":[{"id":"drv_new","name":"fresh.md","kind":"file","path":"fresh.md","size_bytes":9}],"has_more":false}"#.to_string(),
            },
            ScriptedResponse {
                status: "200 OK",
                headers: vec![],
                body: r#"{"items":[],"latest_seq":120,"has_more":false}"#.to_string(),
            },
        ];

        let (base_url, _reqs) = spawn_scripted_http_server(responses).await;
        let tmp = tempfile::tempdir().unwrap();
        let url = InstanceUrl::parse(&base_url).unwrap();
        let key = AccountKey::new(url.clone(), "usr_1").unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let storage = Arc::new(AccountStorage::open(&roots, &key).unwrap());

        storage
            .replace_remote_tree(
                &[RemoteDriveItem {
                    id: "drv_old".to_string(),
                    parent_id: String::new(),
                    name: "stale.md".to_string(),
                    kind: "file".to_string(),
                    size_bytes: 3,
                    modified_at: None,
                    path: "stale.md".to_string(),
                    mime_type: None,
                    write_etag: None,
                    content_sha256: None,
                    last_modified_device_name: None,
                    last_modified_source: None,
                    starred: false,
                    hidden: false,
                }],
                5,
            )
            .unwrap();
        fs::write(storage.paths().blocks_dir.join("drv_old.0.blk"), b"stale").unwrap();
        let local_content = LocalContentStore::new(storage.paths().clone());
        local_content
            .write_offline_bytes("drv_new", b"keep-offline-bytes")
            .unwrap();
        storage
            .set_available_offline_mark(&AvailableOfflineMark {
                item_id: "drv_new".to_string(),
                marked_at: 1,
                recursive: false,
                synced_write_etag: None,
                synced_content_sha256: None,
            })
            .unwrap();
        storage
            .upsert_pending_change(&PendingChangeRecord {
                id: "pch_1".to_string(),
                item_id: Some("drv_new".to_string()),
                parent_id: None,
                op: "upload".to_string(),
                payload_path: None,
                expected_write_etag: None,
                idempotency_key: None,
                created_at: 1,
                state: "queued".to_string(),
                last_error: None,
                ..Default::default()
            })
            .unwrap();

        let content_store: Arc<dyn ContentStore> = Arc::new(local_content.clone());
        let os_adapter: Arc<dyn OsSyncAdapter> = Arc::new(NoopOsSyncAdapter);
        let client = DriveHttpClient::new(DriveClientConfig::new(url)).unwrap();
        let engine = SyncEngine::new(client, Arc::clone(&storage), content_store, os_adapter);

        let result = engine.sync_delta_or_recover("tok").await.unwrap();
        assert!(matches!(
            result,
            SyncStepResult::RecoveredFromCursorExpired {
                pruned_before_seq: 100,
                ..
            }
        ));

        assert_eq!(storage.sync_state().unwrap().cursor_seq, 120);
        assert!(storage.get_remote_item("drv_old").unwrap().is_none());
        assert!(storage.get_remote_item("drv_new").unwrap().is_some());
        assert!(!storage.paths().blocks_dir.join("drv_old.0.blk").exists());

        assert_eq!(
            local_content
                .read_offline_bytes("drv_new")
                .unwrap()
                .as_deref(),
            Some(&b"keep-offline-bytes"[..])
        );
        assert_eq!(storage.list_available_offline_marks().unwrap().len(), 1);
        assert_eq!(storage.list_pending_changes().unwrap().len(), 1);
    }
}

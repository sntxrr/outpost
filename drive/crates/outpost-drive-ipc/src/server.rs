//! Async NDJSON Unix-domain socket IPC server with cancel-safe bounded framing,
//! connection caps, lock-free event broadcast, slow-subscriber `ResyncRequired`
//! tracking, per-connection root filtering, and safe socket cleanup
//! (Ticket #1295 / ADR-0039).

#![cfg(unix)]

use std::collections::HashSet;
use std::fs;
use std::future::Future;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{broadcast, mpsc, Semaphore};
use tokio_util::sync::CancellationToken;

use crate::error::{IpcError, Result};
use crate::protocol::{
    IpcEvent, IpcEventKind, IpcRequest, PushEventEnvelope, RequestEnvelope, ResponseEnvelope,
    SubscribeResult, IPC_PROTOCOL_VERSION, MAX_BATCH_PATHS, MAX_FRAME_BYTES, MAX_REGISTERED_ROOTS,
};
use crate::socket::{harden_socket_permissions, prepare_socket_path};

const ACCEPT_ERROR_BACKOFF: Duration = Duration::from_millis(50);

/// Context attached to each incoming IPC request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RequestContext {
    /// Monotonic connection ID for scoping plugin leases and registered roots.
    pub conn_id: u64,
    /// Optional effective peer UID obtained from `SO_PEERCRED`.
    pub peer_uid: Option<u32>,
    /// Optional peer PID obtained from `SO_PEERCRED`.
    pub peer_pid: Option<i32>,
}

/// Application handler trait implemented by the Outpost Drive daemon.
pub trait IpcHandler: Send + Sync + 'static {
    /// Dispatches one validated request (all methods except `Subscribe`, which the
    /// server handles directly after notifying [`Self::on_client_subscribed`]).
    fn handle_request<'a>(
        &'a self,
        ctx: RequestContext,
        request: IpcRequest,
    ) -> Pin<Box<dyn Future<Output = std::result::Result<serde_json::Value, IpcError>> + Send + 'a>>;

    /// Invoked when a connection calls `subscribe` with optional initial roots.
    fn on_client_subscribed(&self, _ctx: RequestContext, _roots: &[String]) {}

    /// Invoked unconditionally when a connection closes so plugin leases and
    /// registered roots owned by `conn_id` are immediately cleaned up.
    fn on_client_disconnected(&self, _conn_id: u64) {}
}

/// Tunable server limits guarding against DoS and slow subscribers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IpcServerConfig {
    pub max_frame_bytes: usize,
    pub max_connections: usize,
    pub event_channel_capacity: usize,
    pub per_client_outbound_capacity: usize,
    pub write_timeout: Duration,
}

impl Default for IpcServerConfig {
    fn default() -> Self {
        Self {
            max_frame_bytes: MAX_FRAME_BYTES,
            max_connections: 128,
            event_channel_capacity: 256,
            per_client_outbound_capacity: 128,
            write_timeout: Duration::from_secs(5),
        }
    }
}

/// Lock-free, cloneable push-event publisher obtained from [`IpcServerHandle::publisher`].
/// Never contends on a mutex and never silently drops events on publish.
#[derive(Clone)]
pub struct IpcEventPublisher {
    event_tx: broadcast::Sender<PushEventEnvelope>,
    event_seq: Arc<AtomicU64>,
}

impl IpcEventPublisher {
    /// Broadcasts a typed push event to all subscribed connections.
    pub fn publish(&self, event: IpcEvent) -> u64 {
        let seq = self.event_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let _ = self.event_tx.send(PushEventEnvelope::new(seq, event));
        seq
    }

    /// Returns the latest emitted push event sequence number.
    pub fn current_seq(&self) -> u64 {
        self.event_seq.load(Ordering::SeqCst)
    }
}

/// Running handle for an [`IpcServer`], allowing event broadcast and clean shutdown.
pub struct IpcServerHandle {
    socket_path: PathBuf,
    bound_inode: Option<(u64, u64)>,
    publisher: IpcEventPublisher,
    shutdown: CancellationToken,
    accept_task: Option<tokio::task::JoinHandle<()>>,
}

impl IpcServerHandle {
    /// Returns the bound Unix socket path.
    pub fn socket_path(&self) -> &Path {
        &self.socket_path
    }

    /// Returns a lock-free cloneable [`IpcEventPublisher`] for broadcasting events.
    pub fn publisher(&self) -> IpcEventPublisher {
        self.publisher.clone()
    }

    /// Returns the latest emitted push event sequence number.
    pub fn current_event_seq(&self) -> u64 {
        self.publisher.current_seq()
    }

    /// Broadcasts a typed push event to all subscribed connections.
    pub fn publish_event(&self, event: IpcEvent) -> u64 {
        self.publisher.publish(event)
    }

    /// Stops accepting new connections, closes active client loops, and removes
    /// the socket file if it still points to our bound socket inode.
    pub async fn shutdown(mut self) {
        self.shutdown.cancel();
        if let Some(task) = self.accept_task.take() {
            let _ = task.await;
        }
        self.unlink_owned_socket();
    }

    fn unlink_owned_socket(&self) {
        let Some((expected_dev, expected_ino)) = self.bound_inode else {
            return;
        };
        if let Ok(meta) = fs::symlink_metadata(&self.socket_path) {
            if meta.dev() == expected_dev && meta.ino() == expected_ino {
                let _ = fs::remove_file(&self.socket_path);
            }
        }
    }
}

impl Drop for IpcServerHandle {
    fn drop(&mut self) {
        self.shutdown.cancel();
        if let Some(task) = self.accept_task.take() {
            task.abort();
        }
        self.unlink_owned_socket();
    }
}

/// Bound NDJSON Unix-domain socket IPC server.
pub struct IpcServer;

impl IpcServer {
    /// Binds a `0600` per-user Unix socket at `socket_path` (inside a private `0700`
    /// directory, cleaning stale sockets safely) and spawns the accept loop on the
    /// current Tokio runtime.
    pub fn start<H: IpcHandler>(
        socket_path: impl Into<PathBuf>,
        handler: Arc<H>,
        config: IpcServerConfig,
    ) -> Result<IpcServerHandle> {
        let socket_path = socket_path.into();
        prepare_socket_path(&socket_path)?;

        let listener = UnixListener::bind(&socket_path).map_err(|source| IpcError::Io {
            path: Some(socket_path.clone()),
            source,
        })?;
        harden_socket_permissions(&socket_path)?;

        let bound_inode = fs::symlink_metadata(&socket_path)
            .ok()
            .map(|m| (m.dev(), m.ino()));

        let (event_tx, _) = broadcast::channel(config.event_channel_capacity.max(16));
        let event_seq = Arc::new(AtomicU64::new(0));
        let publisher = IpcEventPublisher {
            event_tx: event_tx.clone(),
            event_seq: Arc::clone(&event_seq),
        };
        let shutdown = CancellationToken::new();
        let next_conn_id = Arc::new(AtomicU64::new(1));
        let conn_semaphore = Arc::new(Semaphore::new(config.max_connections.max(1)));

        let task_event_tx = event_tx;
        let task_event_seq = event_seq;
        let task_shutdown = shutdown.clone();

        let accept_task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = task_shutdown.cancelled() => {
                        break;
                    }
                    accepted = listener.accept() => {
                        let (stream, _addr) = match accepted {
                            Ok(pair) => pair,
                            Err(_) => {
                                // Guard against 100% CPU spin on EMFILE / ENFILE.
                                tokio::select! {
                                    _ = task_shutdown.cancelled() => break,
                                    _ = tokio::time::sleep(ACCEPT_ERROR_BACKOFF) => continue,
                                }
                            }
                        };
                        let Ok(permit) = Arc::clone(&conn_semaphore).try_acquire_owned() else {
                            drop(stream);
                            continue;
                        };
                        let conn_id = next_conn_id.fetch_add(1, Ordering::SeqCst);
                        let (peer_uid, peer_pid) = match stream.peer_cred() {
                            Ok(cred) => (Some(cred.uid()), cred.pid()),
                            Err(_) => (None, None),
                        };
                        let ctx = RequestContext {
                            conn_id,
                            peer_uid,
                            peer_pid,
                        };
                        let handler = Arc::clone(&handler);
                        let event_tx = task_event_tx.clone();
                        let event_seq = Arc::clone(&task_event_seq);
                        let conn_shutdown = task_shutdown.child_token();

                        tokio::spawn(async move {
                            let _permit = permit;
                            handle_connection(
                                stream,
                                ctx,
                                handler,
                                event_tx,
                                event_seq,
                                config,
                                conn_shutdown,
                            )
                            .await;
                        });
                    }
                }
            }
        });

        Ok(IpcServerHandle {
            socket_path,
            bound_inode,
            publisher,
            shutdown,
            accept_task: Some(accept_task),
        })
    }
}

struct DisconnectGuard<H: IpcHandler> {
    handler: Arc<H>,
    conn_id: u64,
}

impl<H: IpcHandler> Drop for DisconnectGuard<H> {
    fn drop(&mut self) {
        self.handler.on_client_disconnected(self.conn_id);
    }
}

#[derive(Debug)]
enum OutboundMessage {
    Response(String),
    Event(String),
}

struct ConnectionSubscription {
    event_rx: broadcast::Receiver<PushEventEnvelope>,
    filter: HashSet<IpcEventKind>,
    roots: Vec<String>,
    pending_resync_skipped: u64,
}

impl ConnectionSubscription {
    fn matches_event(&self, envelope: &PushEventEnvelope) -> bool {
        if !self.filter.is_empty() && !self.filter.contains(&envelope.event.kind()) {
            return false;
        }
        if self.roots.is_empty() {
            return true;
        }
        match &envelope.event {
            IpcEvent::ItemStatusChanged { paths, .. } => {
                paths.is_empty()
                    || paths
                        .iter()
                        .any(|p| self.roots.iter().any(|root| path_is_under_root(p, root)))
            }
            _ => true,
        }
    }
}

fn path_is_under_root(path: &str, root: &str) -> bool {
    let norm_root = root.trim_end_matches('/');
    if norm_root.is_empty() {
        return true;
    }
    path == norm_root
        || path
            .strip_prefix(norm_root)
            .is_some_and(|rest| rest.starts_with('/'))
}

async fn handle_connection<H: IpcHandler>(
    stream: UnixStream,
    ctx: RequestContext,
    handler: Arc<H>,
    event_tx: broadcast::Sender<PushEventEnvelope>,
    event_seq: Arc<AtomicU64>,
    config: IpcServerConfig,
    shutdown: CancellationToken,
) {
    let _disconnect_guard = DisconnectGuard {
        handler: Arc::clone(&handler),
        conn_id: ctx.conn_id,
    };

    let (read_half, mut write_half) = stream.into_split();
    let mut reader = BufReader::new(read_half);
    let (out_tx, mut out_rx) =
        mpsc::channel::<OutboundMessage>(config.per_client_outbound_capacity.max(2));

    let write_shutdown = shutdown.clone();
    let writer_task = tokio::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            let line = match msg {
                OutboundMessage::Response(s) | OutboundMessage::Event(s) => s,
            };
            let write_fut = async {
                write_half.write_all(line.as_bytes()).await?;
                write_half.write_all(b"\n").await?;
                write_half.flush().await
            };
            match tokio::time::timeout(config.write_timeout, write_fut).await {
                Ok(Ok(())) => {}
                Ok(Err(_)) | Err(_) => {
                    write_shutdown.cancel();
                    break;
                }
            }
        }
    });

    let mut subscription: Option<ConnectionSubscription> = None;
    let mut registered_roots: Vec<String> = Vec::new();
    // Persistent line buffer preserved across `tokio::select!` cancellations so
    // interleaved push events NEVER discard partial request frames!
    let mut line_buf = Vec::with_capacity(4096);

    loop {
        if let Some(ref mut sub) = subscription {
            // If prior events were dropped due to backpressure, reserve one slot
            // asynchronously to guarantee `ResyncRequired` is delivered once the
            // client drains instead of being silently dropped into a full channel.
            let flush_resync = sub.pending_resync_skipped > 0;
            tokio::select! {
                _ = shutdown.cancelled() => break,
                permit_res = out_tx.reserve(), if flush_resync => {
                    match permit_res {
                        Ok(permit) => {
                            let skipped = sub.pending_resync_skipped;
                            let seq = event_seq.load(Ordering::SeqCst);
                            let resync = PushEventEnvelope::new(
                                seq,
                                IpcEvent::ResyncRequired { skipped },
                            );
                            if let Ok(encoded) = serde_json::to_string(&resync) {
                                permit.send(OutboundMessage::Event(encoded));
                                sub.pending_resync_skipped = 0;
                            }
                        }
                        Err(_) => break,
                    }
                }
                read_res = read_bounded_line(&mut reader, &mut line_buf, config.max_frame_bytes) => {
                    let keep_going = handle_read_result(
                        read_res,
                        &mut line_buf,
                        ctx,
                        &handler,
                        &event_tx,
                        &event_seq,
                        &out_tx,
                        &mut subscription,
                        &mut registered_roots,
                        config.max_frame_bytes,
                    ).await;
                    if !keep_going {
                        break;
                    }
                }
                ev_res = sub.event_rx.recv() => {
                    match ev_res {
                        Ok(envelope) => {
                            if sub.matches_event(&envelope) {
                                // If we already owe a ResyncRequired, coalesce rather than
                                // delivering out-of-order events before the resync notice.
                                if sub.pending_resync_skipped > 0 {
                                    sub.pending_resync_skipped = sub.pending_resync_skipped.saturating_add(1);
                                } else if let Ok(encoded) = serde_json::to_string(&envelope) {
                                    if out_tx.try_send(OutboundMessage::Event(encoded)).is_err() {
                                        sub.pending_resync_skipped = sub.pending_resync_skipped.saturating_add(1);
                                    }
                                }
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(skipped)) => {
                            sub.pending_resync_skipped = sub.pending_resync_skipped.saturating_add(skipped);
                        }
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        } else {
            tokio::select! {
                _ = shutdown.cancelled() => break,
                read_res = read_bounded_line(&mut reader, &mut line_buf, config.max_frame_bytes) => {
                    let keep_going = handle_read_result(
                        read_res,
                        &mut line_buf,
                        ctx,
                        &handler,
                        &event_tx,
                        &event_seq,
                        &out_tx,
                        &mut subscription,
                        &mut registered_roots,
                        config.max_frame_bytes,
                    ).await;
                    if !keep_going {
                        break;
                    }
                }
            }
        }
    }

    drop(out_tx);
    let _ = writer_task.await;
}

#[allow(clippy::too_many_arguments)]
async fn handle_read_result<H: IpcHandler>(
    read_res: std::io::Result<LineRead>,
    line_buf: &mut Vec<u8>,
    ctx: RequestContext,
    handler: &Arc<H>,
    event_tx: &broadcast::Sender<PushEventEnvelope>,
    event_seq: &Arc<AtomicU64>,
    out_tx: &mpsc::Sender<OutboundMessage>,
    subscription: &mut Option<ConnectionSubscription>,
    registered_roots: &mut Vec<String>,
    max_frame_bytes: usize,
) -> bool {
    match read_res {
        Ok(LineRead::Eof) => {
            line_buf.clear();
            false
        }
        Ok(LineRead::Line) => {
            let keep_going = process_request_line(
                line_buf,
                ctx,
                handler,
                event_tx,
                event_seq,
                out_tx,
                subscription,
                registered_roots,
            )
            .await;
            line_buf.clear();
            keep_going
        }
        Ok(LineRead::TooLarge) => {
            line_buf.clear();
            let err = IpcError::FrameTooLarge {
                max_bytes: max_frame_bytes,
            };
            let resp = ResponseEnvelope::err(None, err.wire_code(), err.to_string());
            if let Ok(encoded) = serde_json::to_string(&resp) {
                let _ = out_tx.send(OutboundMessage::Response(encoded)).await;
            }
            false
        }
        Err(_) => {
            line_buf.clear();
            false
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn process_request_line<H: IpcHandler>(
    raw: &[u8],
    ctx: RequestContext,
    handler: &Arc<H>,
    event_tx: &broadcast::Sender<PushEventEnvelope>,
    event_seq: &Arc<AtomicU64>,
    out_tx: &mpsc::Sender<OutboundMessage>,
    subscription: &mut Option<ConnectionSubscription>,
    registered_roots: &mut Vec<String>,
) -> bool {
    let trimmed = trim_ascii_whitespace(raw);
    if trimmed.is_empty() {
        return true;
    }

    let envelope: RequestEnvelope = match serde_json::from_slice(trimmed) {
        Ok(env) => env,
        Err(err) => {
            let resp = ResponseEnvelope::err(None, "invalid_json", err.to_string());
            return send_response(out_tx, &resp).await;
        }
    };

    if envelope.v != IPC_PROTOCOL_VERSION {
        let err = IpcError::UnsupportedVersion {
            found: envelope.v,
            supported: IPC_PROTOCOL_VERSION,
        };
        let resp = ResponseEnvelope::err(envelope.id, err.wire_code(), err.to_string());
        return send_response(out_tx, &resp).await;
    }

    if let Err(err) = validate_request(&envelope.request) {
        let resp = ResponseEnvelope::err(envelope.id, err.wire_code(), err.to_string());
        return send_response(out_tx, &resp).await;
    }

    let resp = match envelope.request {
        IpcRequest::Subscribe(params) => {
            let subscribed = if params.events.is_empty() {
                IpcEventKind::all()
            } else {
                params.events.clone()
            };
            let filter: HashSet<IpcEventKind> = subscribed.iter().copied().collect();
            let rx = event_tx.subscribe();
            let current_seq = event_seq.load(Ordering::SeqCst);
            if !params.roots.is_empty() {
                *registered_roots = params.roots.clone();
            }
            handler.on_client_subscribed(ctx, registered_roots);
            *subscription = Some(ConnectionSubscription {
                event_rx: rx,
                filter,
                roots: registered_roots.clone(),
                pending_resync_skipped: 0,
            });
            let result = SubscribeResult {
                subscribed,
                current_seq,
            };
            match ResponseEnvelope::ok(envelope.id, &result) {
                Ok(r) => r,
                Err(e) => ResponseEnvelope::err(None, "encode_error", e.to_string()),
            }
        }
        IpcRequest::RegisterRoots(params) => {
            *registered_roots = params.roots.clone();
            if let Some(ref mut sub) = subscription {
                sub.roots = params.roots.clone();
            }
            match handler
                .handle_request(ctx, IpcRequest::RegisterRoots(params))
                .await
            {
                Ok(val) => ResponseEnvelope {
                    v: IPC_PROTOCOL_VERSION,
                    id: envelope.id,
                    ok: true,
                    result: Some(val),
                    error: None,
                },
                Err(err) => ResponseEnvelope::err(envelope.id, err.wire_code(), err.wire_message()),
            }
        }
        other => match handler.handle_request(ctx, other).await {
            Ok(val) => ResponseEnvelope {
                v: IPC_PROTOCOL_VERSION,
                id: envelope.id,
                ok: true,
                result: Some(val),
                error: None,
            },
            Err(err) => ResponseEnvelope::err(envelope.id, err.wire_code(), err.wire_message()),
        },
    };

    send_response(out_tx, &resp).await
}

async fn send_response(out_tx: &mpsc::Sender<OutboundMessage>, resp: &ResponseEnvelope) -> bool {
    let Ok(encoded) = serde_json::to_string(resp) else {
        return false;
    };
    out_tx
        .send(OutboundMessage::Response(encoded))
        .await
        .is_ok()
}

fn validate_request(req: &IpcRequest) -> Result<()> {
    match req {
        IpcRequest::GetStatusBatch(p) if p.paths.len() > MAX_BATCH_PATHS => {
            Err(IpcError::InvalidRequest(format!(
                "get_status_batch paths count {} exceeds max {}",
                p.paths.len(),
                MAX_BATCH_PATHS
            )))
        }
        IpcRequest::GetActions(p) if p.paths.len() > MAX_BATCH_PATHS => {
            Err(IpcError::InvalidRequest(format!(
                "get_actions paths count {} exceeds max {}",
                p.paths.len(),
                MAX_BATCH_PATHS
            )))
        }
        IpcRequest::PerformAction(p) if p.paths.len() > MAX_BATCH_PATHS => {
            Err(IpcError::InvalidRequest(format!(
                "perform_action paths count {} exceeds max {}",
                p.paths.len(),
                MAX_BATCH_PATHS
            )))
        }
        IpcRequest::SetAvailableOffline(p) => {
            if p.paths.is_empty() {
                return Err(IpcError::InvalidRequest(
                    "set_available_offline requires at least one path".to_string(),
                ));
            }
            if p.paths.len() > MAX_BATCH_PATHS {
                return Err(IpcError::InvalidRequest(format!(
                    "set_available_offline paths count {} exceeds max {}",
                    p.paths.len(),
                    MAX_BATCH_PATHS
                )));
            }
            Ok(())
        }
        IpcRequest::RegisterRoots(p) => {
            if p.client_id.trim().is_empty() {
                return Err(IpcError::InvalidRequest(
                    "register_roots requires non-empty client_id".to_string(),
                ));
            }
            if p.roots.len() > MAX_REGISTERED_ROOTS {
                return Err(IpcError::InvalidRequest(format!(
                    "register_roots roots count {} exceeds max {}",
                    p.roots.len(),
                    MAX_REGISTERED_ROOTS
                )));
            }
            Ok(())
        }
        IpcRequest::Subscribe(p) if p.roots.len() > MAX_REGISTERED_ROOTS => {
            Err(IpcError::InvalidRequest(format!(
                "subscribe roots count {} exceeds max {}",
                p.roots.len(),
                MAX_REGISTERED_ROOTS
            )))
        }
        IpcRequest::LeasePlugin(p) if p.plugin_id.trim().is_empty() => Err(
            IpcError::InvalidRequest("lease_plugin requires non-empty plugin_id".to_string()),
        ),
        _ => Ok(()),
    }
}

pub(crate) enum LineRead {
    Eof,
    Line,
    TooLarge,
}

/// Cancel-safe bounded `\n`-delimited frame reader.
///
/// IMPORTANT: Does NOT clear `buf` on entry! Callers MUST clear `buf` only after
/// handling `Line`, `Eof`, or `TooLarge` so dropping this future inside
/// `tokio::select!` preserves any partial prefix already read from the socket.
pub(crate) async fn read_bounded_line<R: AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
    buf: &mut Vec<u8>,
    max_bytes: usize,
) -> std::io::Result<LineRead> {
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(LineRead::Eof);
            }
            return Ok(LineRead::Line);
        }

        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            if buf.len().saturating_add(pos) > max_bytes {
                reader.consume(pos + 1);
                return Ok(LineRead::TooLarge);
            }
            buf.extend_from_slice(&available[..pos]);
            reader.consume(pos + 1);
            return Ok(LineRead::Line);
        }

        if buf.len().saturating_add(available.len()) > max_bytes {
            let len = available.len();
            reader.consume(len);
            return Ok(LineRead::TooLarge);
        }
        buf.extend_from_slice(available);
        let len = available.len();
        reader.consume(len);
    }
}

fn trim_ascii_whitespace(mut bytes: &[u8]) -> &[u8] {
    while let Some(&first) = bytes.first() {
        if first.is_ascii_whitespace() {
            bytes = &bytes[1..];
        } else {
            break;
        }
    }
    while let Some(&last) = bytes.last() {
        if last.is_ascii_whitespace() {
            bytes = &bytes[..bytes.len() - 1];
        } else {
            break;
        }
    }
    bytes
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    use tokio::io::AsyncWriteExt;

    use crate::client::{AsyncIpcClient, SyncIpcClient};
    use crate::lease::PluginLeaseRegistry;
    use crate::protocol::{
        LeasePluginParams, LeasePluginResult, PathStatusEntry, PathSyncState, RegisterRootsParams,
        RegisterRootsResult, StatusBatchParams, StatusBatchResult, SubscribeParams,
        TrayModeSnapshot,
    };

    struct TestHandler {
        leases: PluginLeaseRegistry,
        disconnects: Arc<tokio::sync::Notify>,
    }

    impl TestHandler {
        fn new() -> Self {
            Self {
                leases: PluginLeaseRegistry::default(),
                disconnects: Arc::new(tokio::sync::Notify::new()),
            }
        }
    }

    impl IpcHandler for TestHandler {
        fn handle_request<'a>(
            &'a self,
            ctx: RequestContext,
            request: IpcRequest,
        ) -> Pin<
            Box<dyn Future<Output = std::result::Result<serde_json::Value, IpcError>> + Send + 'a>,
        > {
            Box::pin(async move {
                match request {
                    IpcRequest::GetStatusBatch(p) => {
                        let items = p
                            .paths
                            .into_iter()
                            .map(|path| PathStatusEntry {
                                rel_path: Some(path.clone()),
                                path,
                                item_id: Some("drv_1".to_string()),
                                kind: Some("file".to_string()),
                                sync_state: PathSyncState::OnlineOnly,
                                display_label: PathSyncState::OnlineOnly
                                    .display_label()
                                    .to_string(),
                                emblem: PathSyncState::OnlineOnly.emblem_name().map(str::to_string),
                                available_offline: false,
                                has_pending_changes: false,
                                has_conflict: false,
                                size_bytes: Some(42),
                                modified_at: None,
                            })
                            .collect();
                        Ok(serde_json::to_value(StatusBatchResult {
                            mountpoint: "/tmp/Outpost Drive".to_string(),
                            state_token: 3,
                            items,
                        })?)
                    }
                    IpcRequest::RegisterRoots(p) => {
                        Ok(serde_json::to_value(RegisterRootsResult {
                            client_id: p.client_id,
                            registered: p.roots,
                            mountpoint: "/tmp/Outpost Drive".to_string(),
                        })?)
                    }
                    IpcRequest::LeasePlugin(p) => {
                        let (active, expires_at_unix) = if p.release {
                            self.leases.release(&p.plugin_id, ctx.conn_id);
                            (false, None)
                        } else {
                            let (exp, _) =
                                self.leases
                                    .acquire(&p.plugin_id, p.kind, ctx.conn_id, p.ttl_secs);
                            (true, Some(exp))
                        };
                        let mut tray_mode = TrayModeSnapshot::default();
                        tray_mode.leased_plugins = self.leases.active_plugin_ids();
                        tray_mode.omarchy_active =
                            self.leases.is_active("com.tumbleweedlabs.outpost-drive");
                        tray_mode.effective_show_generic_tray = !tray_mode.omarchy_active;
                        Ok(serde_json::to_value(LeasePluginResult {
                            plugin_id: p.plugin_id,
                            active,
                            expires_at_unix,
                            tray_mode,
                        })?)
                    }
                    _ => Err(IpcError::InvalidRequest("unhandled in test".to_string())),
                }
            })
        }

        fn on_client_disconnected(&self, conn_id: u64) {
            self.leases.release_connection(conn_id);
            self.disconnects.notify_waiters();
        }
    }

    #[tokio::test]
    async fn server_sets_0600_socket_serves_batch_push_events_and_revokes_lease_on_disconnect() {
        let tmp = tempfile::tempdir().unwrap();
        let sock = tmp.path().join("outpost-drive").join("ipc.sock");
        let handler = Arc::new(TestHandler::new());

        let handle = IpcServer::start(&sock, Arc::clone(&handler), IpcServerConfig::default())
            .expect("bind server");

        let dir_mode = fs::metadata(sock.parent().unwrap())
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        let sock_mode = fs::metadata(&sock).unwrap().permissions().mode() & 0o777;
        assert_eq!(dir_mode, 0o700);
        assert_eq!(sock_mode, 0o600);

        let mut client = AsyncIpcClient::connect(&sock).await.unwrap();
        let batch: StatusBatchResult = client
            .request_typed(IpcRequest::GetStatusBatch(StatusBatchParams {
                paths: vec!["a.md".to_string(), "b.md".to_string()],
            }))
            .await
            .unwrap();
        assert_eq!(batch.items.len(), 2);
        assert_eq!(batch.state_token, 3);

        let roots: RegisterRootsResult = client
            .request_typed(IpcRequest::RegisterRoots(RegisterRootsParams {
                client_id: "folio".to_string(),
                roots: vec!["/tmp/Outpost Drive".to_string()],
            }))
            .await
            .unwrap();
        assert_eq!(roots.registered, vec!["/tmp/Outpost Drive".to_string()]);

        let sock_for_sync = sock.clone();
        let sync_batch = tokio::task::spawn_blocking(move || {
            let mut sync_client =
                SyncIpcClient::connect(&sock_for_sync, Duration::from_secs(5)).unwrap();
            let res: StatusBatchResult = sync_client
                .request_typed(IpcRequest::GetStatusBatch(StatusBatchParams {
                    paths: vec!["sync.md".to_string()],
                }))
                .unwrap();
            res
        })
        .await
        .unwrap();
        assert_eq!(sync_batch.items.len(), 1);

        // Subscribe with a root filter and verify root-scoped ItemStatusChanged filtering.
        let mut sub = AsyncIpcClient::connect(&sock)
            .await
            .unwrap()
            .into_subscription(SubscribeParams {
                events: Vec::new(),
                roots: vec!["/tmp/Outpost Drive/Notes".to_string()],
            })
            .await
            .unwrap();
        handle.publish_event(IpcEvent::ItemStatusChanged {
            state_token: 4,
            paths: vec!["/tmp/Outpost Drive/Other/x.txt".to_string()],
        });
        handle.publish_event(IpcEvent::ItemStatusChanged {
            state_token: 5,
            paths: vec!["/tmp/Outpost Drive/Notes/a.md".to_string()],
        });
        let ev = tokio::time::timeout(Duration::from_secs(2), sub.next_event())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            ev.event,
            IpcEvent::ItemStatusChanged {
                state_token: 5,
                paths: vec!["/tmp/Outpost Drive/Notes/a.md".to_string()],
            }
        );

        let mut plugin_client = AsyncIpcClient::connect(&sock).await.unwrap();
        let lease_res: LeasePluginResult = plugin_client
            .request_typed(IpcRequest::LeasePlugin(LeasePluginParams {
                plugin_id: "com.tumbleweedlabs.outpost-drive".to_string(),
                kind: Some("bar-widget".to_string()),
                ttl_secs: Some(30),
                release: false,
            }))
            .await
            .unwrap();
        assert!(lease_res.active);
        assert!(!lease_res.tray_mode.effective_show_generic_tray);
        assert!(handler.leases.is_active("com.tumbleweedlabs.outpost-drive"));

        let disconnected = handler.disconnects.notified();
        drop(plugin_client);
        tokio::time::timeout(Duration::from_secs(2), disconnected)
            .await
            .unwrap();
        assert!(!handler.leases.is_active("com.tumbleweedlabs.outpost-drive"));

        handle.shutdown().await;
        assert!(!sock.exists());
    }

    #[tokio::test]
    async fn subscribed_client_preserves_split_request_across_interleaved_push_event() {
        let tmp = tempfile::tempdir().unwrap();
        let sock = tmp.path().join("outpost-drive").join("ipc.sock");
        let handler = Arc::new(TestHandler::new());
        let handle = IpcServer::start(&sock, handler, IpcServerConfig::default()).unwrap();

        let stream = UnixStream::connect(&sock).await.unwrap();
        let (r, mut w) = stream.into_split();
        let mut reader = BufReader::new(r);

        // Subscribe first.
        w.write_all(b"{\"v\":1,\"id\":\"s1\",\"method\":\"subscribe\",\"params\":{}}\n")
            .await
            .unwrap();
        w.flush().await.unwrap();
        let mut sub_line = String::new();
        reader.read_line(&mut sub_line).await.unwrap();
        let sub_resp: ResponseEnvelope = serde_json::from_str(&sub_line).unwrap();
        assert!(sub_resp.ok);

        // Write ONLY the first half of a request (no newline yet!).
        let full_req =
            "{\"v\":1,\"id\":\"split-1\",\"method\":\"get_status_batch\",\"params\":{\"paths\":[\"a.md\"]}}\n";
        let (first_half, second_half) = full_req.split_at(full_req.len() / 2);
        w.write_all(first_half.as_bytes()).await.unwrap();
        w.flush().await.unwrap();

        // Publish a push event while the request is half-received, forcing select! to wake on event_rx.
        handle.publish_event(IpcEvent::ConflictsChanged {
            conflicts_count: 1,
            state_token: 77,
        });

        let mut ev_line = String::new();
        tokio::time::timeout(Duration::from_secs(2), reader.read_line(&mut ev_line))
            .await
            .unwrap()
            .unwrap();
        let ev: PushEventEnvelope = serde_json::from_str(&ev_line).unwrap();
        assert_eq!(
            ev.event,
            IpcEvent::ConflictsChanged {
                conflicts_count: 1,
                state_token: 77,
            }
        );

        // Now send the second half of the split request; server MUST assemble the full line cleanly.
        w.write_all(second_half.as_bytes()).await.unwrap();
        w.flush().await.unwrap();

        let mut resp_line = String::new();
        tokio::time::timeout(Duration::from_secs(2), reader.read_line(&mut resp_line))
            .await
            .unwrap()
            .unwrap();
        let resp: ResponseEnvelope = serde_json::from_str(&resp_line).unwrap();
        assert!(resp.ok, "split request failed: {resp:?}");
        assert_eq!(resp.id.as_deref(), Some("split-1"));

        handle.shutdown().await;
    }

    #[tokio::test]
    async fn slow_subscriber_receives_resync_required_when_lagging() {
        let tmp = tempfile::tempdir().unwrap();
        let sock = tmp.path().join("outpost-drive").join("ipc.sock");
        let handler = Arc::new(TestHandler::new());
        let cfg = IpcServerConfig {
            event_channel_capacity: 16,
            per_client_outbound_capacity: 2,
            ..IpcServerConfig::default()
        };
        let handle = IpcServer::start(&sock, handler, cfg).unwrap();

        let mut sub = AsyncIpcClient::connect(&sock)
            .await
            .unwrap()
            .into_subscription(SubscribeParams::default())
            .await
            .unwrap();

        // Burst far more events than broadcast + outbound capacity while client hasn't read yet.
        for i in 1..=64u64 {
            handle.publish_event(IpcEvent::ConflictsChanged {
                conflicts_count: 1,
                state_token: i,
            });
        }

        let mut saw_resync = false;
        for _ in 0..80 {
            match tokio::time::timeout(Duration::from_secs(2), sub.next_event()).await {
                Ok(Ok(ev)) => {
                    if matches!(ev.event, IpcEvent::ResyncRequired { skipped } if skipped > 0) {
                        saw_resync = true;
                        break;
                    }
                }
                _ => break,
            }
        }
        assert!(
            saw_resync,
            "lagging subscriber must reliably receive ResyncRequired"
        );

        handle.shutdown().await;
    }

    #[tokio::test]
    async fn server_rejects_oversized_frame_without_exhausting_memory() {
        let tmp = tempfile::tempdir().unwrap();
        let sock = tmp.path().join("outpost-drive").join("ipc.sock");
        let handler = Arc::new(TestHandler::new());
        let cfg = IpcServerConfig {
            max_frame_bytes: 256,
            ..IpcServerConfig::default()
        };
        let handle = IpcServer::start(&sock, handler, cfg).unwrap();

        let mut raw = UnixStream::connect(&sock).await.unwrap();
        let huge = vec![b'a'; 1024];
        raw.write_all(&huge).await.unwrap();
        raw.write_all(b"\n").await.unwrap();
        raw.flush().await.unwrap();

        let mut reader = BufReader::new(raw);
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        let resp: ResponseEnvelope = serde_json::from_str(&line).unwrap();
        assert!(!resp.ok);
        assert_eq!(resp.error.unwrap().code, "frame_too_large");

        handle.shutdown().await;
    }

    #[tokio::test]
    async fn server_rejects_oversized_batch_paths_and_unsupported_version() {
        let tmp = tempfile::tempdir().unwrap();
        let sock = tmp.path().join("outpost-drive").join("ipc.sock");
        let handler = Arc::new(TestHandler::new());
        let handle = IpcServer::start(&sock, handler, IpcServerConfig::default()).unwrap();

        let mut client = AsyncIpcClient::connect(&sock).await.unwrap();
        let err = client
            .request_raw(IpcRequest::GetStatusBatch(StatusBatchParams {
                paths: vec!["x".to_string(); MAX_BATCH_PATHS + 1],
            }))
            .await
            .unwrap_err();
        assert!(matches!(err, IpcError::Remote { code, .. } if code == "invalid_request"));

        let mut raw = UnixStream::connect(&sock).await.unwrap();
        raw.write_all(b"{\"v\":99,\"id\":\"1\",\"method\":\"get_status\"}\n")
            .await
            .unwrap();
        raw.flush().await.unwrap();
        let mut reader = BufReader::new(raw);
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        let resp: ResponseEnvelope = serde_json::from_str(&line).unwrap();
        assert!(!resp.ok);
        assert_eq!(resp.error.unwrap().code, "unsupported_version");

        handle.shutdown().await;
    }
}

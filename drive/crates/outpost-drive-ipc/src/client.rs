//! Async and synchronous NDJSON clients for `outpost-drive-ipc` (Ticket #1295 / ADR-0039).

use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde::de::DeserializeOwned;

use crate::error::{IpcError, Result};
use crate::protocol::{
    IpcRequest, PushEventEnvelope, RequestEnvelope, ResponseEnvelope, SubscribeParams,
    SubscribeResult, MAX_FRAME_BYTES,
};

#[cfg(unix)]
use std::io::{BufRead, BufReader as StdBufReader, Write as StdWrite};
#[cfg(unix)]
use std::os::unix::net::UnixStream as StdUnixStream;

#[cfg(unix)]
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
#[cfg(unix)]
use tokio::net::UnixStream;

static NEXT_REQ_ID: AtomicU64 = AtomicU64::new(1);

fn next_req_id() -> String {
    format!("req-{}", NEXT_REQ_ID.fetch_add(1, Ordering::Relaxed))
}

/// Asynchronous NDJSON client over the Outpost Drive Unix-domain socket.
#[cfg(unix)]
pub struct AsyncIpcClient {
    reader: BufReader<tokio::net::unix::OwnedReadHalf>,
    writer: tokio::net::unix::OwnedWriteHalf,
}

#[cfg(unix)]
impl AsyncIpcClient {
    /// Connects to the daemon IPC Unix-domain socket at `socket_path`.
    pub async fn connect(socket_path: impl AsRef<Path>) -> Result<Self> {
        let path = socket_path.as_ref();
        let stream = UnixStream::connect(path)
            .await
            .map_err(|source| IpcError::Io {
                path: Some(path.to_path_buf()),
                source,
            })?;
        let (read_half, write_half) = stream.into_split();
        Ok(Self {
            reader: BufReader::new(read_half),
            writer: write_half,
        })
    }

    /// Sends one NDJSON request and waits for its matching response payload.
    pub async fn request_raw(&mut self, request: IpcRequest) -> Result<serde_json::Value> {
        let id = next_req_id();
        let env = RequestEnvelope::new(Some(id.clone()), request);
        let mut encoded = serde_json::to_string(&env)?;
        encoded.push('\n');
        self.writer
            .write_all(encoded.as_bytes())
            .await
            .map_err(|source| IpcError::Io { path: None, source })?;
        self.writer
            .flush()
            .await
            .map_err(|source| IpcError::Io { path: None, source })?;

        let mut line = String::new();
        let n = self
            .reader
            .read_line(&mut line)
            .await
            .map_err(|source| IpcError::Io { path: None, source })?;
        if n == 0 {
            return Err(IpcError::Disconnected);
        }
        if line.len() > MAX_FRAME_BYTES {
            return Err(IpcError::FrameTooLarge {
                max_bytes: MAX_FRAME_BYTES,
            });
        }
        let resp: ResponseEnvelope = serde_json::from_str(&line)?;
        decode_response(resp)
    }

    /// Sends one NDJSON request and deserializes the `result` into `T`.
    pub async fn request_typed<T: DeserializeOwned>(&mut self, request: IpcRequest) -> Result<T> {
        let val = self.request_raw(request).await?;
        Ok(serde_json::from_value(val)?)
    }

    /// Subscribes this connection to daemon push events and returns an [`EventSubscription`].
    pub async fn into_subscription(mut self, params: SubscribeParams) -> Result<EventSubscription> {
        let info: SubscribeResult = self.request_typed(IpcRequest::Subscribe(params)).await?;
        Ok(EventSubscription {
            info,
            reader: self.reader,
            writer: self.writer,
        })
    }
}

/// Active NDJSON push event subscription stream (still capable of sending requests).
#[cfg(unix)]
pub struct EventSubscription {
    info: SubscribeResult,
    reader: BufReader<tokio::net::unix::OwnedReadHalf>,
    writer: tokio::net::unix::OwnedWriteHalf,
}

#[cfg(unix)]
impl EventSubscription {
    /// Subscription metadata returned by the daemon (`subscribed` kinds and `current_seq`).
    pub fn info(&self) -> &SubscribeResult {
        &self.info
    }

    /// Awaits the next push event from the daemon (skipping any interleaved responses).
    pub async fn next_event(&mut self) -> Result<PushEventEnvelope> {
        loop {
            let mut line = String::new();
            let n = self
                .reader
                .read_line(&mut line)
                .await
                .map_err(|source| IpcError::Io { path: None, source })?;
            if n == 0 {
                return Err(IpcError::Disconnected);
            }
            if line.len() > MAX_FRAME_BYTES {
                return Err(IpcError::FrameTooLarge {
                    max_bytes: MAX_FRAME_BYTES,
                });
            }
            let val: serde_json::Value = serde_json::from_str(&line)?;
            if val.get("event").is_some() {
                return Ok(serde_json::from_value(val)?);
            }
        }
    }

    /// Sends a request over the subscribed connection (e.g. renewing a plugin lease)
    /// without waiting for a response inline; use a separate connection for strict
    /// request-response RPC if interleaving with events.
    pub async fn send_fire_and_forget(&mut self, request: IpcRequest) -> Result<()> {
        let env = RequestEnvelope::new(Some(next_req_id()), request);
        let mut encoded = serde_json::to_string(&env)?;
        encoded.push('\n');
        self.writer
            .write_all(encoded.as_bytes())
            .await
            .map_err(|source| IpcError::Io { path: None, source })?;
        self.writer
            .flush()
            .await
            .map_err(|source| IpcError::Io { path: None, source })?;
        Ok(())
    }
}

/// Blocking synchronous NDJSON IPC client for simple one-shot CLI invocations.
#[cfg(unix)]
pub struct SyncIpcClient {
    reader: StdBufReader<StdUnixStream>,
    writer: StdUnixStream,
}

#[cfg(unix)]
impl SyncIpcClient {
    /// Connects to `socket_path` with bounded read/write timeouts.
    pub fn connect(socket_path: impl AsRef<Path>, timeout: Duration) -> Result<Self> {
        let path = socket_path.as_ref();
        let stream = StdUnixStream::connect(path).map_err(|source| IpcError::Io {
            path: Some(path.to_path_buf()),
            source,
        })?;
        stream
            .set_read_timeout(Some(timeout))
            .map_err(|source| IpcError::Io {
                path: Some(path.to_path_buf()),
                source,
            })?;
        stream
            .set_write_timeout(Some(timeout))
            .map_err(|source| IpcError::Io {
                path: Some(path.to_path_buf()),
                source,
            })?;
        let reader_stream = stream.try_clone().map_err(|source| IpcError::Io {
            path: Some(path.to_path_buf()),
            source,
        })?;
        Ok(Self {
            reader: StdBufReader::new(reader_stream),
            writer: stream,
        })
    }

    /// Sends one NDJSON request and blocks for the matching response payload.
    pub fn request_raw(&mut self, request: IpcRequest) -> Result<serde_json::Value> {
        let env = RequestEnvelope::new(Some(next_req_id()), request);
        let mut encoded = serde_json::to_string(&env)?;
        encoded.push('\n');
        self.writer
            .write_all(encoded.as_bytes())
            .map_err(|source| IpcError::Io { path: None, source })?;
        self.writer
            .flush()
            .map_err(|source| IpcError::Io { path: None, source })?;

        let mut line = String::new();
        let n = self.reader.read_line(&mut line).map_err(|source| {
            if matches!(
                source.kind(),
                std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
            ) {
                IpcError::Timeout
            } else {
                IpcError::Io { path: None, source }
            }
        })?;
        if n == 0 {
            return Err(IpcError::Disconnected);
        }
        if line.len() > MAX_FRAME_BYTES {
            return Err(IpcError::FrameTooLarge {
                max_bytes: MAX_FRAME_BYTES,
            });
        }
        let resp: ResponseEnvelope = serde_json::from_str(&line)?;
        decode_response(resp)
    }

    /// Sends one NDJSON request and deserializes `result` into `T`.
    pub fn request_typed<T: DeserializeOwned>(&mut self, request: IpcRequest) -> Result<T> {
        let val = self.request_raw(request)?;
        Ok(serde_json::from_value(val)?)
    }
}

#[cfg(not(unix))]
pub struct AsyncIpcClient;
#[cfg(not(unix))]
pub struct EventSubscription;
#[cfg(not(unix))]
pub struct SyncIpcClient;

#[cfg(unix)]
fn decode_response(resp: ResponseEnvelope) -> Result<serde_json::Value> {
    if resp.ok {
        Ok(resp.result.unwrap_or(serde_json::Value::Null))
    } else if let Some(err) = resp.error {
        Err(IpcError::Remote {
            code: err.code,
            message: err.message,
        })
    } else {
        Err(IpcError::Remote {
            code: "unknown_error".to_string(),
            message: "IPC server returned ok=false without error details".to_string(),
        })
    }
}

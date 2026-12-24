//! Server-Sent Events (SSE) parser and stream client for `GET /api/v1/events?pillars=drive`.

use reqwest::Response;
use serde::{Deserialize, Serialize};

use crate::error::{DriveError, Result};

const MAX_SSE_BUFFER_BYTES: usize = 2 * 1024 * 1024;

/// Thin-signal SSE payload for `event: item.changed`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ItemChangedEvent {
    pub seq: i64,
    pub pillar: String,
    pub resource_type: String,
    pub resource_id: String,
    #[serde(default)]
    pub parent_id: Option<String>,
    #[serde(default)]
    pub etag: Option<String>,
    pub op: String,
}

/// SSE payload for `event: resync.required`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResyncRequiredEvent {
    pub reason: String,
    pub latest_seq: i64,
}

/// SSE payload for `event: auth.revoked` carrying the server's real `OAuthTeardownReason`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuthRevokedEvent {
    pub reason: String,
}

/// SSE payload for `event: auth.expired`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuthExpiredEvent {
    pub reason: String,
}

/// SSE payload for `event: job.updated`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JobUpdatedEvent {
    pub job_id: String,
    pub kind: String,
    pub status: String,
    #[serde(default)]
    pub progress: Option<serde_json::Value>,
    #[serde(default)]
    pub last_error: Option<String>,
}

/// SSE payload for `event: preview.ready`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PreviewReadyEvent {
    pub item_id: String,
    pub variant: String,
    #[serde(default)]
    pub display_preview: bool,
}

/// SSE payload for `event: sync.status`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncStatusEvent {
    pub pillar: String,
    #[serde(default)]
    pub connection_id: Option<String>,
    pub state: String,
    #[serde(default)]
    pub detail: Option<String>,
}

/// Typed Outpost Drive SSE event decoded from `GET /api/v1/events?pillars=drive`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SseEvent {
    ItemChanged(ItemChangedEvent),
    ResyncRequired(ResyncRequiredEvent),
    AuthRevoked(AuthRevokedEvent),
    AuthExpired(AuthExpiredEvent),
    JobUpdated(JobUpdatedEvent),
    PreviewReady(PreviewReadyEvent),
    SyncStatus(SyncStatusEvent),
    Unknown {
        event: String,
        id: Option<String>,
        data: String,
    },
}

/// Raw parsed SSE frame before typed JSON decoding.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseFrame {
    pub id: Option<String>,
    pub event: Option<String>,
    pub data: String,
}

/// Incremental W3C Server-Sent Events frame parser supporting `\n`, `\r\n`, and bare `\r`
/// line endings per the EventSource specification.
#[derive(Debug, Default)]
pub struct SseParser {
    buf: Vec<u8>,
    saw_trailing_cr: bool,
    current_id: Option<String>,
    current_event: Option<String>,
    current_data: Vec<String>,
    pending_frames: std::collections::VecDeque<SseFrame>,
}

impl SseParser {
    /// Creates an empty incremental SSE parser.
    pub fn new() -> Self {
        Self::default()
    }

    /// Feeds raw bytes from the HTTP response body and parses any complete SSE frames.
    pub fn push_bytes(&mut self, chunk: &[u8]) -> Result<()> {
        if self.buf.len().saturating_add(chunk.len()) > MAX_SSE_BUFFER_BYTES {
            return Err(DriveError::Sse(
                "SSE line buffer exceeded maximum allowed size".to_string(),
            ));
        }

        let mut slice = chunk;
        if self.saw_trailing_cr {
            self.saw_trailing_cr = false;
            if slice.first() == Some(&b'\n') {
                slice = &slice[1..];
            }
        }
        self.buf.extend_from_slice(slice);

        let mut i = 0;
        while i < self.buf.len() {
            match self.buf[i] {
                b'\n' => {
                    let line_bytes = self.buf.drain(..i).collect::<Vec<u8>>();
                    self.buf.remove(0); // drop '\n'
                    let line = String::from_utf8(line_bytes).map_err(|e| {
                        DriveError::Sse(format!("SSE stream contained invalid UTF-8: {e}"))
                    })?;
                    self.process_line(&line);
                    i = 0;
                }
                b'\r' => {
                    let line_bytes = self.buf.drain(..i).collect::<Vec<u8>>();
                    self.buf.remove(0); // drop '\r'
                    if self.buf.first() == Some(&b'\n') {
                        self.buf.remove(0); // drop paired '\n'
                    } else if self.buf.is_empty() {
                        // '\r' fell right at chunk boundary; swallow '\n' if it starts the next chunk.
                        self.saw_trailing_cr = true;
                    }
                    let line = String::from_utf8(line_bytes).map_err(|e| {
                        DriveError::Sse(format!("SSE stream contained invalid UTF-8: {e}"))
                    })?;
                    self.process_line(&line);
                    i = 0;
                }
                _ => {
                    i += 1;
                }
            }
        }

        Ok(())
    }

    /// Pops the next fully parsed SSE frame, if available.
    pub fn pop_frame(&mut self) -> Option<SseFrame> {
        self.pending_frames.pop_front()
    }

    fn process_line(&mut self, line: &str) {
        if line.is_empty() {
            // Blank line dispatches the accumulated event if any data was present.
            if !self.current_data.is_empty() {
                let frame = SseFrame {
                    id: self.current_id.take(),
                    event: self.current_event.take(),
                    data: self.current_data.join("\n"),
                };
                self.current_data.clear();
                self.pending_frames.push_back(frame);
            } else {
                self.current_id = None;
                self.current_event = None;
            }
            return;
        }

        // Comment / keepalive lines (e.g. `: ping`) are ignored per SSE spec.
        if line.starts_with(':') {
            return;
        }

        let (field, raw_value) = match line.split_once(':') {
            Some((f, v)) => (f, v.strip_prefix(' ').unwrap_or(v)),
            None => (line, ""),
        };

        match field {
            "event" => {
                self.current_event = Some(raw_value.to_string());
            }
            "data" => {
                self.current_data.push(raw_value.to_string());
            }
            "id" if !raw_value.contains('\0') => {
                self.current_id = Some(raw_value.to_string());
            }
            _ => {}
        }
    }
}

/// Decodes a raw [`SseFrame`] into a typed [`SseEvent`].
pub fn decode_sse_frame(frame: SseFrame) -> Result<SseEvent> {
    let event_name = frame.event.as_deref().unwrap_or("message");
    match event_name {
        "item.changed" => {
            let ev: ItemChangedEvent = serde_json::from_str(&frame.data)
                .map_err(|e| DriveError::Sse(format!("invalid item.changed payload: {e}")))?;
            Ok(SseEvent::ItemChanged(ev))
        }
        "resync.required" => {
            let ev: ResyncRequiredEvent = serde_json::from_str(&frame.data)
                .map_err(|e| DriveError::Sse(format!("invalid resync.required payload: {e}")))?;
            Ok(SseEvent::ResyncRequired(ev))
        }
        "auth.revoked" => {
            let ev: AuthRevokedEvent = serde_json::from_str(&frame.data)
                .map_err(|e| DriveError::Sse(format!("invalid auth.revoked payload: {e}")))?;
            Ok(SseEvent::AuthRevoked(ev))
        }
        "auth.expired" => {
            let ev: AuthExpiredEvent = serde_json::from_str(&frame.data)
                .map_err(|e| DriveError::Sse(format!("invalid auth.expired payload: {e}")))?;
            Ok(SseEvent::AuthExpired(ev))
        }
        "job.updated" => {
            let ev: JobUpdatedEvent = serde_json::from_str(&frame.data)
                .map_err(|e| DriveError::Sse(format!("invalid job.updated payload: {e}")))?;
            Ok(SseEvent::JobUpdated(ev))
        }
        "preview.ready" => {
            let ev: PreviewReadyEvent = serde_json::from_str(&frame.data)
                .map_err(|e| DriveError::Sse(format!("invalid preview.ready payload: {e}")))?;
            Ok(SseEvent::PreviewReady(ev))
        }
        "sync.status" => {
            let ev: SyncStatusEvent = serde_json::from_str(&frame.data)
                .map_err(|e| DriveError::Sse(format!("invalid sync.status payload: {e}")))?;
            Ok(SseEvent::SyncStatus(ev))
        }
        other => Ok(SseEvent::Unknown {
            event: other.to_string(),
            id: frame.id,
            data: frame.data,
        }),
    }
}

/// Active Server-Sent Events stream from `GET /api/v1/events?pillars=drive`.
pub struct SseStream {
    response: Response,
    parser: SseParser,
    latest_seq: Option<i64>,
}

impl SseStream {
    pub(crate) fn new(response: Response, latest_seq: Option<i64>) -> Self {
        Self {
            response,
            parser: SseParser::new(),
            latest_seq,
        }
    }

    /// Returns the `X-Outpost-Latest-Seq` header observed when the stream registered, if present.
    pub fn latest_seq(&self) -> Option<i64> {
        self.latest_seq
    }

    /// Reads the next typed SSE event from the stream, returning `Ok(None)` on clean EOF.
    pub async fn next_event(&mut self) -> Result<Option<SseEvent>> {
        loop {
            if let Some(frame) = self.parser.pop_frame() {
                return decode_sse_frame(frame).map(Some);
            }
            match self.response.chunk().await? {
                Some(chunk) => {
                    self.parser.push_bytes(&chunk)?;
                }
                None => return Ok(None),
            }
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn parser_handles_chunked_frames_pings_and_typed_events() {
        let mut parser = SseParser::new();
        let raw = concat!(
            ": ping\n\n",
            "id: 42\n",
            "event: item.changed\n",
            "data: {\"seq\":42,\"pillar\":\"drive\",\"resource_type\":\"item\",\"resource_id\":\"drv_1\",\"op\":\"upsert\"}\n\n",
            "event: auth.revoked\r\n",
            "data: {\"reason\":\"device_revoked\"}\r\n\r\n",
            "event: resync.required\r",
            "data: {\"reason\":\"cursor_expired\",\"latest_seq\":99}\r\r"
        );

        // Feed 7 bytes at a time to exercise arbitrary TCP chunk splits.
        for chunk in raw.as_bytes().chunks(7) {
            parser.push_bytes(chunk).unwrap();
        }

        let ev1 = decode_sse_frame(parser.pop_frame().unwrap()).unwrap();
        assert_eq!(
            ev1,
            SseEvent::ItemChanged(ItemChangedEvent {
                seq: 42,
                pillar: "drive".to_string(),
                resource_type: "item".to_string(),
                resource_id: "drv_1".to_string(),
                parent_id: None,
                etag: None,
                op: "upsert".to_string(),
            })
        );

        let ev2 = decode_sse_frame(parser.pop_frame().unwrap()).unwrap();
        assert_eq!(
            ev2,
            SseEvent::AuthRevoked(AuthRevokedEvent {
                reason: "device_revoked".to_string(),
            })
        );

        let ev3 = decode_sse_frame(parser.pop_frame().unwrap()).unwrap();
        assert_eq!(
            ev3,
            SseEvent::ResyncRequired(ResyncRequiredEvent {
                reason: "cursor_expired".to_string(),
                latest_seq: 99,
            })
        );

        assert!(parser.pop_frame().is_none());
    }
}

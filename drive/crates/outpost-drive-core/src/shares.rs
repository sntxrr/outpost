//! Drive `Share Link` client (`POST/GET/PATCH/DELETE /api/v1/shares`, ADR-0039).
//!
//! Uses Outpost's Drive-scoped OAuth routes (`drive:read` for list/get and
//! `drive:write` for create/update/revoke). Never calls
//! `POST /api/v1/shares/{id}/password/reveal`, which is intentionally excluded
//! from the `outpost-drive` route allowlist.

use std::fmt;

use reqwest::Method;
use serde::{Deserialize, Serialize};

use crate::config::InstanceUrl;
use crate::error::{DriveError, Result};
use crate::http::{
    apply_optional_idempotency_key, decode_ok_json, ensure_success_status, DriveHttpClient,
};
use crate::keystore::SecretString;

/// Maximum page size accepted by `GET /api/v1/shares`.
pub const MAX_SHARE_LIST_LIMIT: u32 = 200;

/// Maximum pagination iterations guard when collecting active links across pages.
const MAX_SHARE_LIST_PAGES: usize = 500;

/// Owner-visible status of a Drive `Share Link`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ShareLinkStatus {
    Active,
    Expired,
    Revoked,
    TargetMissing,
    Paused,
    #[serde(other)]
    Unknown,
}

impl ShareLinkStatus {
    /// Returns `true` when recipients can currently access this `Share Link`.
    pub fn is_active(&self) -> bool {
        matches!(self, Self::Active)
    }

    /// Returns `true` when this `Share Link` is known to be unexpired and unrevoked.
    /// Unknown future statuses fail closed (`false`).
    pub fn is_current(&self) -> bool {
        matches!(self, Self::Active | Self::Paused | Self::TargetMissing)
    }
}

/// Lifecycle filter accepted by `GET /api/v1/shares?lifecycle=...`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ShareLinkLifecycle {
    /// All unexpired, unrevoked links (`active`, `paused`, `target_missing`).
    Current,
    /// Expired and revoked links.
    Archived,
}

impl ShareLinkLifecycle {
    pub fn as_wire(self) -> &'static str {
        match self {
            Self::Current => "current",
            Self::Archived => "archived",
        }
    }
}

/// Owner-facing representation of a Drive `Share Link` returned by `/api/v1/shares`.
///
/// Custom `Debug` redacts `url` because it contains the bearer Share Link token.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShareLink {
    pub id: String,
    pub item_id: String,
    #[serde(default)]
    pub item_name: Option<String>,
    #[serde(default)]
    pub item_kind: Option<String>,
    #[serde(default)]
    pub item_path: Option<String>,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub permission: String,
    pub status: ShareLinkStatus,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub can_copy: bool,
    #[serde(default)]
    pub password_protected: bool,
    #[serde(default)]
    pub can_reveal_password: bool,
    #[serde(default)]
    pub view_count: i64,
    #[serde(default)]
    pub download_count: i64,
    #[serde(default)]
    pub last_accessed_at: Option<String>,
    #[serde(default)]
    pub expires_at: Option<String>,
    #[serde(default)]
    pub revoked_at: Option<String>,
    #[serde(default)]
    pub revoked_reason: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

impl fmt::Debug for ShareLink {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ShareLink")
            .field("id", &self.id)
            .field("item_id", &self.item_id)
            .field("item_name", &self.item_name)
            .field("item_kind", &self.item_kind)
            .field("item_path", &self.item_path)
            .field("label", &self.label)
            .field("permission", &self.permission)
            .field("status", &self.status)
            .field("url", &self.url.as_ref().map(|_| "[REDACTED]"))
            .field("can_copy", &self.can_copy)
            .field("password_protected", &self.password_protected)
            .field("can_reveal_password", &self.can_reveal_password)
            .field("view_count", &self.view_count)
            .field("download_count", &self.download_count)
            .field("last_accessed_at", &self.last_accessed_at)
            .field("expires_at", &self.expires_at)
            .field("revoked_at", &self.revoked_at)
            .field("revoked_reason", &self.revoked_reason)
            .field("created_at", &self.created_at)
            .field("updated_at", &self.updated_at)
            .finish()
    }
}

impl ShareLink {
    /// Returns `true` when this `Share Link` is currently active.
    pub fn is_active(&self) -> bool {
        self.status.is_active()
    }

    /// Returns a complete, copyable public URL for this `Share Link` if copying is
    /// permitted and the link is neither expired nor revoked.
    ///
    /// When the `Instance` returns a relative path (`/s/<token>`) because
    /// `OUTPOST_PUBLIC_URL` is unset, resolves it against `instance_url`.
    pub fn copyable_url(&self, instance_url: &InstanceUrl) -> Option<String> {
        if !self.can_copy || !self.status.is_current() {
            return None;
        }
        let raw = self.url.as_deref()?.trim();
        if raw.is_empty() {
            return None;
        }
        if raw.starts_with('/') {
            return Some(instance_url.endpoint(raw));
        }
        let parsed = url::Url::parse(raw).ok()?;
        match parsed.scheme() {
            "https" | "http" => Some(raw.to_string()),
            _ => None,
        }
    }
}

/// Request parameters for creating a read-only Drive `Share Link` (`POST /api/v1/shares`).
#[derive(Clone)]
pub struct CreateShareLinkRequest {
    pub item_id: String,
    pub label: Option<String>,
    pub password: Option<SecretString>,
    /// Optional UTC RFC 3339 expiration timestamp (e.g. `"2027-01-01T00:00:00Z"`).
    pub expires_at: Option<String>,
    /// Optional `Idempotency-Key` header for retry safety (retained 24h by Outpost).
    pub idempotency_key: Option<String>,
}

impl fmt::Debug for CreateShareLinkRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CreateShareLinkRequest")
            .field("item_id", &self.item_id)
            .field("label", &self.label)
            .field("password", &self.password.as_ref().map(|_| "[REDACTED]"))
            .field("expires_at", &self.expires_at)
            .field("idempotency_key", &self.idempotency_key)
            .finish()
    }
}

impl CreateShareLinkRequest {
    /// Creates a minimal request to share `item_id` with no label, password, or expiry.
    pub fn new(item_id: impl Into<String>) -> Self {
        Self {
            item_id: item_id.into(),
            label: None,
            password: None,
            expires_at: None,
            idempotency_key: None,
        }
    }

    /// Sets an optional human-readable label (server enforces <= 128 chars).
    pub fn with_label(mut self, label: impl Into<String>) -> Self {
        self.label = Some(label.into());
        self
    }

    /// Sets an optional recipient password (server enforces 8 chars ..= 1024 bytes).
    pub fn with_password(mut self, password: impl Into<String>) -> Self {
        self.password = Some(SecretString::new(password));
        self
    }

    /// Sets an optional UTC RFC 3339 expiration timestamp.
    pub fn with_expires_at(mut self, rfc3339_utc: impl Into<String>) -> Self {
        self.expires_at = Some(rfc3339_utc.into());
        self
    }

    /// Sets expiration to `now_unix_secs + ttl_secs`, formatted as UTC RFC 3339.
    pub fn with_expires_in_secs(mut self, now_unix_secs: i64, ttl_secs: u64) -> Self {
        let target = now_unix_secs.saturating_add(i64::try_from(ttl_secs).unwrap_or(i64::MAX));
        self.expires_at = Some(format_unix_secs_rfc3339(target));
        self
    }

    /// Sets an optional `Idempotency-Key` header for safe retries.
    pub fn with_idempotency_key(mut self, key: impl Into<String>) -> Self {
        self.idempotency_key = Some(key.into());
        self
    }
}

/// Request parameters for updating an unexpired, unrevoked `Share Link` in place
/// (`PATCH /api/v1/shares/{id}`).
#[derive(Clone, Default)]
pub struct UpdateShareLinkRequest {
    pub label: Option<String>,
    pub expires_at: Option<String>,
    pub clear_expiration: bool,
    pub password: Option<SecretString>,
    pub clear_password: bool,
}

impl fmt::Debug for UpdateShareLinkRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("UpdateShareLinkRequest")
            .field("label", &self.label)
            .field("expires_at", &self.expires_at)
            .field("clear_expiration", &self.clear_expiration)
            .field("password", &self.password.as_ref().map(|_| "[REDACTED]"))
            .field("clear_password", &self.clear_password)
            .finish()
    }
}

/// Query options for `GET /api/v1/shares`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ListShareLinksOptions {
    pub item_id: Option<String>,
    pub include_revoked: bool,
    pub lifecycle: Option<ShareLinkLifecycle>,
    pub cursor: Option<String>,
    pub limit: Option<u32>,
}

/// Paginated response envelope from `GET /api/v1/shares`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShareLinksPage {
    #[serde(default)]
    pub items: Vec<ShareLink>,
    #[serde(default)]
    pub next_cursor: Option<String>,
    #[serde(default)]
    pub has_more: bool,
}

/// Formats a Unix timestamp in seconds as an ISO-8601 / RFC 3339 UTC string
/// (`YYYY-MM-DDTHH:MM:SSZ`) using Howard Hinnant's civil-from-days algorithm.
pub fn format_unix_secs_rfc3339(unix_secs: i64) -> String {
    let days = unix_secs.div_euclid(86_400);
    let secs_of_day = unix_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;

    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365; // [0, 399]
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = doy - (153 * mp + 2) / 5 + 1; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    let year = y + i64::from(m <= 2);

    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}Z")
}

/// High-level client for Outpost's Drive-scoped `Share Link` endpoints (`/api/v1/shares`).
#[derive(Clone)]
pub struct ShareLinksClient {
    http: DriveHttpClient,
}

impl ShareLinksClient {
    /// Creates a new `ShareLinksClient` backed by `http`.
    pub fn new(http: DriveHttpClient) -> Self {
        Self { http }
    }

    /// Returns the underlying `DriveHttpClient`.
    pub fn http(&self) -> &DriveHttpClient {
        &self.http
    }

    /// Resolves a complete, copyable URL from `link` using this client's `InstanceUrl`.
    pub fn copyable_url_for(&self, link: &ShareLink) -> Option<String> {
        link.copyable_url(self.http.instance_url())
    }

    /// Creates a new read-only Drive `Share Link` via `POST /api/v1/shares` (`drive:write`).
    pub async fn create_share_link(
        &self,
        access_token: &str,
        request: &CreateShareLinkRequest,
    ) -> Result<ShareLink> {
        let item_id = request.item_id.trim();
        if item_id.is_empty() {
            return Err(DriveError::InvalidConfig(
                "Share Link item_id must not be empty".to_string(),
            ));
        }

        let mut payload = serde_json::Map::new();
        payload.insert(
            "item_id".to_string(),
            serde_json::Value::String(item_id.to_string()),
        );
        if let Some(label) = request.label.as_deref() {
            let trimmed = label.trim();
            if !trimmed.is_empty() {
                payload.insert(
                    "label".to_string(),
                    serde_json::Value::String(trimmed.to_string()),
                );
            }
        }
        if let Some(password) = request.password.as_ref() {
            payload.insert(
                "password".to_string(),
                serde_json::Value::String(password.expose_secret().to_string()),
            );
        }
        if let Some(raw_expires_at) = request.expires_at.as_deref() {
            let trimmed = raw_expires_at.trim();
            if trimmed.is_empty() {
                return Err(DriveError::InvalidConfig(
                    "Share Link expires_at must not be blank".to_string(),
                ));
            }
            payload.insert(
                "expires_at".to_string(),
                serde_json::Value::String(trimmed.to_string()),
            );
        }

        let mut req = self
            .http
            .request(Method::POST, "/api/v1/shares", Some(access_token))?;
        req = apply_optional_idempotency_key(req, request.idempotency_key.as_deref())?;
        let resp = req.json(&serde_json::Value::Object(payload)).send().await?;
        let resp = ensure_share_status(resp, ShareErrorContext::Item(item_id)).await?;
        decode_ok_json(resp).await
    }

    /// Lists one page of `Share Link`s via `GET /api/v1/shares` (`drive:read`).
    pub async fn list_share_links_page(
        &self,
        access_token: &str,
        options: &ListShareLinksOptions,
    ) -> Result<ShareLinksPage> {
        if let Some(limit) = options.limit {
            if limit == 0 || limit > MAX_SHARE_LIST_LIMIT {
                return Err(DriveError::InvalidConfig(format!(
                    "Share Link list limit must be between 1 and {MAX_SHARE_LIST_LIMIT}, got {limit}"
                )));
            }
        }

        let mut query: Vec<(&str, String)> = Vec::new();
        if let Some(item_id) = options
            .item_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            query.push(("item_id", item_id.to_string()));
        }
        if let Some(lifecycle) = options.lifecycle {
            query.push(("lifecycle", lifecycle.as_wire().to_string()));
        } else if options.include_revoked {
            query.push(("include_revoked", "true".to_string()));
        }
        if let Some(cursor) = options
            .cursor
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            query.push(("cursor", cursor.to_string()));
        }
        if let Some(limit) = options.limit {
            query.push(("limit", limit.to_string()));
        }

        let resp = self
            .http
            .request(Method::GET, "/api/v1/shares", Some(access_token))?
            .query(&query)
            .send()
            .await?;
        let ctx = match options
            .item_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(id) => ShareErrorContext::Item(id),
            None => ShareErrorContext::None,
        };
        let resp = ensure_share_status(resp, ctx).await?;
        decode_ok_json(resp).await
    }

    /// Lists all current (unexpired, unrevoked) `Share Link`s by paginating
    /// `GET /api/v1/shares?lifecycle=current` to completion.
    pub async fn list_current_share_links(
        &self,
        access_token: &str,
        item_id: Option<&str>,
    ) -> Result<Vec<ShareLink>> {
        let mut out = Vec::new();
        let mut cursor: Option<String> = None;
        let mut seen_cursors = std::collections::HashSet::new();

        for _ in 0..MAX_SHARE_LIST_PAGES {
            let page = self
                .list_share_links_page(
                    access_token,
                    &ListShareLinksOptions {
                        item_id: item_id.map(str::to_string),
                        include_revoked: false,
                        lifecycle: Some(ShareLinkLifecycle::Current),
                        cursor: cursor.clone(),
                        limit: Some(MAX_SHARE_LIST_LIMIT),
                    },
                )
                .await?;
            out.extend(page.items);

            if !page.has_more {
                return Ok(out);
            }
            let Some(next) = page
                .next_cursor
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return Err(DriveError::InvalidResponse(
                    "GET /api/v1/shares returned has_more=true without next_cursor".to_string(),
                ));
            };
            if !seen_cursors.insert(next.to_string()) {
                return Err(DriveError::InvalidResponse(
                    "GET /api/v1/shares returned a repeated pagination cursor".to_string(),
                ));
            }
            cursor = Some(next.to_string());
        }

        Err(DriveError::InvalidResponse(format!(
            "GET /api/v1/shares exceeded {MAX_SHARE_LIST_PAGES} pagination pages"
        )))
    }

    /// Lists all active `Share Link`s (paginating `lifecycle=current` automatically
    /// and returning links with `status == ShareLinkStatus::Active`).
    pub async fn list_active_share_links(
        &self,
        access_token: &str,
        item_id: Option<&str>,
    ) -> Result<Vec<ShareLink>> {
        let links = self.list_current_share_links(access_token, item_id).await?;
        Ok(links.into_iter().filter(ShareLink::is_active).collect())
    }

    /// Fetches a single `Share Link` by ID via `GET /api/v1/shares/{id}` (`drive:read`).
    pub async fn get_share_link(&self, access_token: &str, share_id: &str) -> Result<ShareLink> {
        let share_id = validate_share_id(share_id)?;
        let url = self.share_item_url(share_id)?;
        let resp = self
            .http
            .build_api_request(Method::GET, url, access_token)?
            .send()
            .await?;
        let resp = ensure_share_status(resp, ShareErrorContext::Share(share_id)).await?;
        decode_ok_json(resp).await
    }

    /// Fetches a `Share Link` by ID and returns its copyable public URL when available.
    pub async fn get_copyable_url(
        &self,
        access_token: &str,
        share_id: &str,
    ) -> Result<Option<String>> {
        let link = self.get_share_link(access_token, share_id).await?;
        Ok(self.copyable_url_for(&link))
    }

    /// Updates an unexpired, unrevoked `Share Link` in place via
    /// `PATCH /api/v1/shares/{id}` (`drive:write`).
    pub async fn update_share_link(
        &self,
        access_token: &str,
        share_id: &str,
        request: &UpdateShareLinkRequest,
    ) -> Result<ShareLink> {
        let share_id = validate_share_id(share_id)?;
        let mut payload = serde_json::Map::new();
        if let Some(label) = request.label.as_deref() {
            payload.insert(
                "label".to_string(),
                serde_json::Value::String(label.to_string()),
            );
        }
        if let Some(raw_expires_at) = request.expires_at.as_deref() {
            let trimmed = raw_expires_at.trim();
            if trimmed.is_empty() {
                return Err(DriveError::InvalidConfig(
                    "Share Link expires_at must not be blank".to_string(),
                ));
            }
            payload.insert(
                "expires_at".to_string(),
                serde_json::Value::String(trimmed.to_string()),
            );
        }
        if request.clear_expiration {
            payload.insert(
                "clear_expiration".to_string(),
                serde_json::Value::Bool(true),
            );
        }
        if let Some(password) = request.password.as_ref() {
            payload.insert(
                "password".to_string(),
                serde_json::Value::String(password.expose_secret().to_string()),
            );
        }
        if request.clear_password {
            payload.insert("clear_password".to_string(), serde_json::Value::Bool(true));
        }

        let url = self.share_item_url(share_id)?;
        let resp = self
            .http
            .build_api_request(Method::PATCH, url, access_token)?
            .json(&serde_json::Value::Object(payload))
            .send()
            .await?;
        let resp = ensure_share_status(resp, ShareErrorContext::Share(share_id)).await?;
        decode_ok_json(resp).await
    }

    /// Permanently revokes a `Share Link` via `DELETE /api/v1/shares/{id}` (`drive:write`).
    pub async fn revoke_share_link(&self, access_token: &str, share_id: &str) -> Result<()> {
        let share_id = validate_share_id(share_id)?;
        let url = self.share_item_url(share_id)?;
        let resp = self
            .http
            .build_api_request(Method::DELETE, url, access_token)?
            .send()
            .await?;
        ensure_share_status(resp, ShareErrorContext::Share(share_id)).await?;
        Ok(())
    }

    fn share_item_url(&self, share_id: &str) -> Result<url::Url> {
        let mut url = url::Url::parse(&self.http.instance_url().endpoint("/api/v1/shares"))
            .map_err(|e| DriveError::InvalidInstanceUrl(format!("invalid Share Link URL: {e}")))?;
        {
            let mut segments = url.path_segments_mut().map_err(|()| {
                DriveError::InvalidInstanceUrl("Instance URL cannot be a base".to_string())
            })?;
            segments.push(share_id);
        }
        Ok(url)
    }
}

fn validate_share_id(raw: &str) -> Result<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(DriveError::InvalidConfig(
            "Share Link id must not be empty".to_string(),
        ));
    }
    Ok(trimmed)
}

#[derive(Clone, Copy)]
enum ShareErrorContext<'a> {
    None,
    Item(&'a str),
    Share(&'a str),
}

async fn ensure_share_status(
    resp: reqwest::Response,
    ctx: ShareErrorContext<'_>,
) -> Result<reqwest::Response> {
    match ensure_success_status(resp, false).await {
        Ok(ok) => Ok(ok),
        Err(DriveError::ApiError {
            status: 403,
            ref code,
            message,
        }) if code == "sharing_paused" => Err(DriveError::SharingPaused { message }),
        Err(DriveError::ApiError {
            status: 404,
            code,
            message,
        }) if code == "not_found" => match ctx {
            ShareErrorContext::Share(id) => Err(DriveError::ShareLinkNotFound {
                share_id: id.to_string(),
            }),
            ShareErrorContext::Item(id) => Err(DriveError::ItemNotFound {
                item_id: id.to_string(),
            }),
            ShareErrorContext::None => Err(DriveError::ApiError {
                status: 404,
                code,
                message,
            }),
        },
        Err(other) => Err(other),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use crate::config::DriveClientConfig;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn read_full_http_request(stream: &mut tokio::net::TcpStream) -> String {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 2048];
        let mut header_end: Option<usize> = None;
        let mut content_length: usize = 0;

        loop {
            if let Some(end) = header_end {
                if buf.len() >= end + content_length {
                    break;
                }
            }
            let n = stream.read(&mut chunk).await.unwrap_or(0);
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
            if header_end.is_none() {
                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    let end = pos + 4;
                    header_end = Some(end);
                    let headers = String::from_utf8_lossy(&buf[..pos]);
                    for line in headers.lines() {
                        if let Some((k, v)) = line.split_once(':') {
                            if k.trim().eq_ignore_ascii_case("content-length") {
                                content_length = v.trim().parse::<usize>().unwrap_or(0);
                            }
                        }
                    }
                }
            }
        }
        String::from_utf8_lossy(&buf).to_string()
    }

    async fn spawn_scripted_http_server(
        responses: Vec<(&'static str, String)>,
    ) -> (
        std::net::SocketAddr,
        tokio::sync::oneshot::Receiver<Vec<String>>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let mut captured = Vec::new();
            for (status_line, body) in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                captured.push(read_full_http_request(&mut stream).await);
                let resp = format!(
                    "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.shutdown().await;
            }
            let _ = tx.send(captured);
        });
        (addr, rx)
    }

    #[test]
    fn format_unix_secs_rfc3339_handles_epoch_leap_year_and_standard_dates() {
        assert_eq!(format_unix_secs_rfc3339(0), "1970-01-01T00:00:00Z");
        assert_eq!(
            format_unix_secs_rfc3339(1_709_251_199),
            "2024-02-29T23:59:59Z"
        );
        assert_eq!(
            format_unix_secs_rfc3339(1_798_761_600),
            "2027-01-01T00:00:00Z"
        );
    }

    #[test]
    fn create_and_update_requests_redact_passwords_in_debug() {
        let create = CreateShareLinkRequest::new("itm_01")
            .with_label("Quarterly deck")
            .with_password("super-secret-share-pass");
        let debug_create = format!("{create:?}");
        assert!(!debug_create.contains("super-secret-share-pass"));
        assert!(debug_create.contains("[REDACTED]"));

        let update = UpdateShareLinkRequest {
            password: Some(SecretString::new("another-secret-pass")),
            ..Default::default()
        };
        let debug_update = format!("{update:?}");
        assert!(!debug_update.contains("another-secret-pass"));
        assert!(debug_update.contains("[REDACTED]"));
    }

    #[tokio::test]
    async fn create_list_copyable_url_and_revoke_share_links_over_http() {
        let created_json = serde_json::json!({
            "id": "shr_01",
            "item_id": "itm_01",
            "item_name": "report.pdf",
            "item_kind": "file",
            "item_path": "Docs/report.pdf",
            "label": "Client review",
            "permission": "read",
            "status": "active",
            "url": "/s/opaqueToken1234567890ab",
            "can_copy": true,
            "password_protected": true,
            "can_reveal_password": true,
            "view_count": 0,
            "download_count": 0,
            "expires_at": "2027-01-01T00:00:00Z",
            "created_at": "2026-12-23T00:00:00Z",
            "updated_at": "2026-12-23T00:00:00Z"
        })
        .to_string();

        let page1_json = serde_json::json!({
            "items": [
                {
                    "id": "shr_01",
                    "item_id": "itm_01",
                    "label": "Client review",
                    "permission": "read",
                    "status": "active",
                    "url": "https://cloud.example.test/s/opaqueToken1234567890ab",
                    "can_copy": true,
                    "password_protected": true,
                    "view_count": 1,
                    "download_count": 0,
                    "created_at": "2026-12-23T00:00:00Z",
                    "updated_at": "2026-12-23T00:00:00Z"
                },
                {
                    "id": "shr_02",
                    "item_id": "itm_01",
                    "label": "Paused link",
                    "permission": "read",
                    "status": "paused",
                    "url": "/s/pausedToken123456789012",
                    "can_copy": true,
                    "password_protected": false,
                    "view_count": 0,
                    "download_count": 0,
                    "created_at": "2026-12-22T00:00:00Z",
                    "updated_at": "2026-12-22T00:00:00Z"
                }
            ],
            "next_cursor": "cur_page_2",
            "has_more": true
        })
        .to_string();

        let page2_json = serde_json::json!({
            "items": [
                {
                    "id": "shr_03",
                    "item_id": "itm_01",
                    "label": "Second active",
                    "permission": "read",
                    "status": "active",
                    "url": "/s/secondActiveToken123456",
                    "can_copy": true,
                    "password_protected": false,
                    "view_count": 2,
                    "download_count": 1,
                    "created_at": "2026-12-21T00:00:00Z",
                    "updated_at": "2026-12-21T00:00:00Z"
                }
            ],
            "next_cursor": null,
            "has_more": false
        })
        .to_string();

        let (addr, reqs_rx) = spawn_scripted_http_server(vec![
            ("201 Created", created_json.clone()),
            ("200 OK", page1_json),
            ("200 OK", page2_json),
            ("200 OK", created_json),
            ("204 No Content", String::new()),
        ])
        .await;

        let url = InstanceUrl::parse(&format!("http://{addr}")).unwrap();
        let http = DriveHttpClient::new(DriveClientConfig::new(url.clone())).unwrap();
        let shares = ShareLinksClient::new(http);

        // 1. Create with label, password, expiry, and Idempotency-Key
        let created = shares
            .create_share_link(
                "tok_write",
                &CreateShareLinkRequest::new("itm_01")
                    .with_label("Client review")
                    .with_password("correct-horse-pass")
                    .with_expires_at("2027-01-01T00:00:00Z")
                    .with_idempotency_key("idem-share-1"),
            )
            .await
            .unwrap();
        assert_eq!(created.id, "shr_01");
        assert_eq!(
            shares.copyable_url_for(&created),
            Some(format!("http://{addr}/s/opaqueToken1234567890ab"))
        );

        // 2. List active links across 2 pages (excludes paused link)
        let active = shares
            .list_active_share_links("tok_read", Some("itm_01"))
            .await
            .unwrap();
        assert_eq!(active.len(), 2);
        assert_eq!(active[0].id, "shr_01");
        assert_eq!(active[1].id, "shr_03");
        assert_eq!(
            shares.copyable_url_for(&active[0]),
            Some("https://cloud.example.test/s/opaqueToken1234567890ab".to_string())
        );

        // 3. Copyable URL retrieval by ID
        let copy_url = shares.get_copyable_url("tok_read", "shr_01").await.unwrap();
        assert_eq!(
            copy_url,
            Some(format!("http://{addr}/s/opaqueToken1234567890ab"))
        );

        // 4. Revoke
        shares
            .revoke_share_link("tok_write", "shr_01")
            .await
            .unwrap();

        let captured = reqs_rx.await.unwrap();
        assert_eq!(captured.len(), 5);
        assert!(captured[0].starts_with("POST /api/v1/shares "));
        assert!(captured[0]
            .to_ascii_lowercase()
            .contains("idempotency-key: idem-share-1"));
        assert!(captured[0].contains("\"item_id\":\"itm_01\""));
        assert!(captured[0].contains("\"password\":\"correct-horse-pass\""));
        assert!(captured[1].contains("GET /api/v1/shares?"));
        assert!(captured[1].contains("lifecycle=current"));
        assert!(captured[1].contains("item_id=itm_01"));
        assert!(captured[2].contains("cursor=cur_page_2"));
        assert!(captured[3].starts_with("GET /api/v1/shares/shr_01 "));
        assert!(captured[4].starts_with("DELETE /api/v1/shares/shr_01 "));
    }

    #[tokio::test]
    async fn share_links_map_sharing_paused_not_found_and_426_errors() {
        let (addr, _rx) = spawn_scripted_http_server(vec![
            (
                "403 Forbidden",
                serde_json::json!({
                    "code": "sharing_paused",
                    "detail": "Sharing is currently paused by an Instance Admin."
                })
                .to_string(),
            ),
            (
                "404 Not Found",
                serde_json::json!({
                    "code": "not_found",
                    "detail": "Share Link or Drive item not found"
                })
                .to_string(),
            ),
            (
                "426 Upgrade Required",
                serde_json::json!({
                    "code": "app_too_old",
                    "detail": "Please update Outpost Drive",
                    "min_drive_protocol_revision": 4
                })
                .to_string(),
            ),
        ])
        .await;

        let url = InstanceUrl::parse(&format!("http://{addr}")).unwrap();
        let shares =
            ShareLinksClient::new(DriveHttpClient::new(DriveClientConfig::new(url)).unwrap());

        let err1 = shares
            .create_share_link("tok", &CreateShareLinkRequest::new("itm_01"))
            .await
            .expect_err("403 sharing_paused");
        assert!(matches!(err1, DriveError::SharingPaused { .. }));

        let err2 = shares
            .revoke_share_link("tok", "shr_missing")
            .await
            .expect_err("404 not_found");
        assert!(matches!(
            err2,
            DriveError::ShareLinkNotFound { ref share_id } if share_id == "shr_missing"
        ));

        let err3 = shares
            .get_share_link("tok", "shr_01")
            .await
            .expect_err("426 app_too_old");
        assert!(matches!(
            err3,
            DriveError::ProtocolTooOld {
                min_revision: 4,
                ..
            }
        ));
    }

    #[test]
    fn copyable_url_rejects_revoked_expired_uncopyable_and_unsafe_schemes() {
        let instance = InstanceUrl::parse("https://cloud.example.test").unwrap();
        let base = ShareLink {
            id: "shr_1".to_string(),
            item_id: "itm_1".to_string(),
            item_name: None,
            item_kind: None,
            item_path: None,
            label: String::new(),
            permission: "read".to_string(),
            status: ShareLinkStatus::Active,
            url: Some("/s/abc123".to_string()),
            can_copy: true,
            password_protected: false,
            can_reveal_password: false,
            view_count: 0,
            download_count: 0,
            last_accessed_at: None,
            expires_at: None,
            revoked_at: None,
            revoked_reason: None,
            created_at: "2026-12-23T00:00:00Z".to_string(),
            updated_at: "2026-12-23T00:00:00Z".to_string(),
        };

        assert_eq!(
            base.copyable_url(&instance),
            Some("https://cloud.example.test/s/abc123".to_string())
        );

        let mut revoked = base.clone();
        revoked.status = ShareLinkStatus::Revoked;
        assert_eq!(revoked.copyable_url(&instance), None);

        let mut expired = base.clone();
        expired.status = ShareLinkStatus::Expired;
        assert_eq!(expired.copyable_url(&instance), None);

        let mut uncopyable = base.clone();
        uncopyable.can_copy = false;
        assert_eq!(uncopyable.copyable_url(&instance), None);

        let mut unsafe_url = base.clone();
        unsafe_url.url = Some("javascript:alert(1)".to_string());
        assert_eq!(unsafe_url.copyable_url(&instance), None);

        let mut unknown_status = base.clone();
        unknown_status.status = ShareLinkStatus::Unknown;
        assert_eq!(unknown_status.copyable_url(&instance), None);

        // Debug output on ShareLink and ShareLinksPage must redact token-bearing URLs.
        let mut token_link = base;
        token_link.url = Some("https://cloud.example.test/s/secretTokenValue999999".to_string());
        let debug_link = format!("{token_link:?}");
        assert!(!debug_link.contains("secretTokenValue999999"));
        assert!(debug_link.contains("[REDACTED]"));

        let page = ShareLinksPage {
            items: vec![token_link],
            next_cursor: None,
            has_more: false,
        };
        let debug_page = format!("{page:?}");
        assert!(!debug_page.contains("secretTokenValue999999"));
        assert!(debug_page.contains("[REDACTED]"));
    }

    #[tokio::test]
    async fn blank_expires_at_is_rejected_on_create_and_update() {
        let url = InstanceUrl::parse("https://cloud.example.test").unwrap();
        let shares =
            ShareLinksClient::new(DriveHttpClient::new(DriveClientConfig::new(url)).unwrap());

        let create_err = shares
            .create_share_link(
                "tok",
                &CreateShareLinkRequest::new("itm_01").with_expires_at("   "),
            )
            .await
            .expect_err("blank expires_at must fail validation");
        assert!(matches!(create_err, DriveError::InvalidConfig(_)));

        let update_err = shares
            .update_share_link(
                "tok",
                "shr_01",
                &UpdateShareLinkRequest {
                    expires_at: Some("".to_string()),
                    ..Default::default()
                },
            )
            .await
            .expect_err("blank expires_at on update must fail validation");
        assert!(matches!(update_err, DriveError::InvalidConfig(_)));
    }
}

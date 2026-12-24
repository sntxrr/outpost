//! Protocol-aware Outpost Drive HTTP client (`X-Outpost-Drive-Protocol`,
//! `426 app_too_old`, and `warn_drive_protocol_revision` handling).

use std::collections::BTreeMap;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64_STD;
use base64::Engine;
use reqwest::header::{
    HeaderMap, HeaderName, HeaderValue, ACCEPT, AUTHORIZATION, CONTENT_LENGTH, CONTENT_RANGE,
    CONTENT_TYPE, ETAG, IF_MATCH, LOCATION, RANGE,
};
use reqwest::{Client, Method, RequestBuilder, Response, StatusCode};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::config::{DeviceMetadata, DriveClientConfig, InstanceUrl};
use crate::error::{DriveError, Result};
use crate::protocol::{
    ProtocolCompatibility, RevocationAction, CODE_APP_TOO_OLD, CODE_SYNC_CURSOR_EXPIRED,
    HEADER_DRIVE_PROTOCOL, HEADER_LATEST_SEQ,
};
use crate::sse::SseStream;
use crate::storage::RemoteDriveItem;
use crate::tls::build_tls_client_config;

const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// Per-read idle timeout for streaming file downloads (no total timeout so multi-GB
/// `Available Offline` files on slower links never abort at 60 seconds).
const DEFAULT_DOWNLOAD_READ_TIMEOUT: Duration = Duration::from_secs(60);
/// Per-read idle timeout for SSE streams (server sends `: ping` every 25s, so
/// 75s catches dead/half-open connections after sleep or network changes).
const DEFAULT_SSE_READ_TIMEOUT: Duration = Duration::from_secs(75);
/// Maximum allowed byte size for a single `/api/v1/drive/items/{id}/thumbnail` response
/// (matches the server's 16 MiB derived preview cap so a faulty server cannot OOM the daemon).
const MAX_THUMBNAIL_RESPONSE_BYTES: usize = 16 * 1024 * 1024;

/// OAuth discovery endpoints advertised in `GET /api/v1/meta`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OAuthMeta {
    pub authorization_endpoint: String,
    pub token_endpoint: String,
    pub revocation_endpoint: String,
}

/// Subset of `GET /api/v1/meta` relevant to Outpost Drive compatibility and discovery.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstanceMeta {
    pub instance_name: String,
    pub server_version: String,
    pub api_version: String,
    #[serde(default)]
    pub drive_protocol_revision: u32,
    #[serde(default)]
    pub min_drive_protocol_revision: u32,
    #[serde(default)]
    pub warn_drive_protocol_revision: u32,
    #[serde(default)]
    pub capabilities: Vec<String>,
    pub initialized: bool,
    pub oauth: OAuthMeta,
}

impl InstanceMeta {
    /// Returns `true` when the Instance advertises the named capability (e.g. `"drive_oauth"`).
    pub fn has_capability(&self, name: &str) -> bool {
        self.capabilities.iter().any(|c| c == name)
    }

    /// Evaluates compatibility for a given client Drive protocol revision.
    /// Older servers that do not advertise `drive_oauth` or a positive
    /// `drive_protocol_revision` return `ProtocolCompatibility::ServerTooOld`.
    pub fn evaluate_compatibility(&self, client_revision: u32) -> ProtocolCompatibility {
        if !self.has_capability("drive_oauth") || self.drive_protocol_revision == 0 {
            return ProtocolCompatibility::ServerTooOld;
        }
        ProtocolCompatibility::evaluate(
            client_revision,
            self.min_drive_protocol_revision,
            self.warn_drive_protocol_revision,
            self.drive_protocol_revision,
        )
    }
}

/// Subset of `GET /api/v1/me/capabilities` relevant to Outpost Drive.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CapabilitiesResponse {
    #[serde(default)]
    pub user_id: Option<String>,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub features: serde_json::Value,
    #[serde(default)]
    pub drive: serde_json::Value,
    #[serde(default)]
    pub limits: serde_json::Value,
}

impl CapabilitiesResponse {
    /// Returns `true` when the Instance advertises the named capability (e.g. `"drive_oauth"`).
    pub fn has_capability(&self, name: &str) -> bool {
        self.capabilities.iter().any(|c| c == name)
    }

    /// Returns `true` when the `Instance` permits optional external lookups / outside calls
    /// according to `GET /api/v1/me/capabilities`.
    ///
    /// Obeys both the current `features.external_lookups` boolean and any successor global
    /// outside-calls switch (`features.external_calls`, `features.optional_external_calls`,
    /// `features.external_lookups_enabled`, `features.external_calls_enabled`, or inverted
    /// `features.disable_optional_external_calls` / `features.disable_external_calls`).
    /// Fails closed (`false`) if `features` is missing or omits all positive switches.
    pub fn allows_external_lookups(&self) -> bool {
        let Some(features) = self.features.as_object() else {
            return false;
        };

        const NEGATIVE_SWITCHES: &[&str] =
            &["disable_optional_external_calls", "disable_external_calls"];
        for key in NEGATIVE_SWITCHES {
            if let Some(val) = features.get(*key) {
                match val.as_bool() {
                    Some(true) => return false,
                    Some(false) => {}
                    None => return false,
                }
            }
        }

        const POSITIVE_SWITCHES: &[&str] = &[
            "external_lookups",
            "external_calls",
            "optional_external_calls",
            "external_lookups_enabled",
            "external_calls_enabled",
        ];
        let mut saw_positive_true = false;
        for key in POSITIVE_SWITCHES {
            if let Some(val) = features.get(*key) {
                match val.as_bool() {
                    Some(false) => return false,
                    Some(true) => saw_positive_true = true,
                    None => return false,
                }
            }
        }

        saw_positive_true
    }

    /// Returns `true` when `Share Link` creation is currently enabled on the `Instance`.
    pub fn share_links_enabled(&self) -> bool {
        self.features
            .get("share_links")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false)
    }

    /// Returns the Instance's maximum `Share Link` lifetime in hours, if capped.
    pub fn share_max_lifetime_hours(&self) -> Option<u64> {
        self.limits
            .get("share_max_lifetime_hours")
            .and_then(serde_json::Value::as_u64)
            .filter(|&h| h > 0)
    }
}

/// One page of `GET /api/v1/drive/items?recursive=true`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecursiveListingPage {
    pub items: Vec<RemoteDriveItem>,
    pub next_cursor: Option<String>,
    pub has_more: bool,
    pub latest_seq: i64,
}

#[derive(Debug, Deserialize)]
struct RecursiveListingBody {
    items: Vec<RemoteDriveItem>,
    #[serde(default)]
    next_cursor: Option<String>,
    #[serde(default)]
    has_more: bool,
}

/// One ordered mutation from `GET /api/v1/sync/changes`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncChangeItem {
    pub seq: i64,
    pub pillar: String,
    pub resource_type: String,
    pub resource_id: String,
    #[serde(default)]
    pub parent_id: Option<String>,
    pub op: String,
    #[serde(default)]
    pub etag: Option<String>,
    pub changed_at: String,
}

/// Response body of `GET /api/v1/sync/changes`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncChangesPage {
    #[serde(default)]
    pub items: Vec<SyncChangeItem>,
    pub latest_seq: i64,
    #[serde(default)]
    pub has_more: bool,
}

/// Response from `GET /api/v1/drive/items/{id}/download` when sending a `Range` header.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RangeDownloadResponse {
    /// Server honored `Range` with HTTP `206 Partial Content`.
    Partial {
        start: u64,
        end_inclusive: u64,
        total_size: Option<u64>,
        http_etag: Option<String>,
        write_etag: Option<String>,
        bytes: Vec<u8>,
    },
    /// Server or proxy ignored `Range` and returned the full representation (`200 OK`).
    Full {
        http_etag: Option<String>,
        write_etag: Option<String>,
        bytes: Vec<u8>,
    },
}

/// Response from a full `GET /api/v1/drive/items/{id}/download` request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FullDownloadResponse {
    pub http_etag: Option<String>,
    pub write_etag: Option<String>,
    pub bytes: Vec<u8>,
}

/// Response from `GET /api/v1/drive/items/{id}/thumbnail`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ThumbnailFetchResponse {
    /// Server returned thumbnail image bytes (`200 OK`).
    Ready {
        bytes: Vec<u8>,
        media_type: String,
        etag: Option<String>,
    },
    /// Thumbnail generation is still running (`202 Accepted`) or the thumbnail
    /// worker queue is temporarily full (`503 Service Unavailable`).
    Pending { retry_after: Duration },
    /// Server cannot generate a thumbnail for this file (`415` or `413`).
    Unsupported,
}

/// Metadata returned after streaming `GET /api/v1/drive/items/{id}/download` directly
/// into an `io::Write` sink while computing SHA-256 incrementally (O(1) RAM).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StreamedDownloadMeta {
    pub bytes_written: u64,
    pub sha256_hex: String,
    pub http_etag: Option<String>,
    pub write_etag: Option<String>,
}

/// Collision handling policy for simple and `tus` Drive uploads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UploadCollisionPolicy {
    /// Fail with `409 already_exists` if an item with the same name exists.
    FailIfExists,
    /// Replace an existing file (requires `If-Match` with strong `write_etag`).
    Replace,
    /// Server assigns a numbered sibling name (`name (2).ext`).
    KeepBoth,
}

impl UploadCollisionPolicy {
    pub fn as_wire(self) -> Option<&'static str> {
        match self {
            Self::FailIfExists => None,
            Self::Replace => Some("replace"),
            Self::KeepBoth => Some("keep_both"),
        }
    }
}

/// Response from `POST /api/v1/drive/items/upload`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UploadItemResponse {
    #[serde(flatten)]
    pub item: RemoteDriveItem,
    #[serde(default)]
    pub etag: Option<String>,
}

/// Response from `POST /api/v1/uploads` (`tus` v1.0 creation).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TusCreateResponse {
    pub upload_id: String,
    pub offset: u64,
    pub expires: Option<String>,
}

/// Response from `HEAD /api/v1/uploads/{id}` (`tus` v1.0 offset inspection).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TusHeadResponse {
    pub offset: u64,
    pub total_length: u64,
    pub committed_item_id: Option<String>,
    pub committed_etag: Option<String>,
    pub expires: Option<String>,
}

/// Response from `PATCH /api/v1/uploads/{id}` (`tus` v1.0 chunk upload).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TusPatchResponse {
    pub offset: u64,
    pub committed_item_id: Option<String>,
    pub committed_etag: Option<String>,
    pub expires: Option<String>,
}

/// Outcome of a Drive mutation that completes synchronously on Local Disk (`200`/`204`)
/// or queues a durable job on S3 (`202 Accepted`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DriveMutationOutcome<T> {
    Immediate(T),
    AcceptedJob { job_id: String },
}

/// Response body of `POST /api/v1/drive/items/transfer` (`200 OK`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TransferItemsResponse {
    #[serde(default)]
    pub items: Vec<RemoteDriveItem>,
}

/// Response body of `POST /api/v1/drive/trash/impact`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrashImpactResponse {
    pub active_share_count: u64,
    pub affected_item_count: u64,
}

/// Response body of `GET /api/v1/jobs/{id}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DriveJobStatus {
    pub id: String,
    pub kind: String,
    pub status: String,
    #[serde(default)]
    pub attempts: i64,
    #[serde(default)]
    pub max_attempts: i64,
    #[serde(default)]
    pub progress: Option<serde_json::Value>,
    #[serde(default)]
    pub last_error: Option<String>,
}

impl DriveJobStatus {
    pub fn is_terminal(&self) -> bool {
        matches!(self.status.as_str(), "succeeded" | "failed" | "cancelled")
    }

    pub fn is_succeeded(&self) -> bool {
        self.status == "succeeded"
    }
}

/// Entry from `GET /api/v1/drive/jobs`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DriveS3JobActivity {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    pub operation: String,
    pub status: String,
    #[serde(default)]
    pub attempts: i64,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Deserialize)]
struct DriveAcceptedJobBody {
    job_id: String,
}

#[derive(Debug, Deserialize)]
struct DriveS3JobsListBody {
    #[serde(default)]
    jobs: Vec<DriveS3JobActivity>,
}

/// RFC 9457 Problem Details or OAuth error payload parsed from non-2xx responses.
#[derive(Debug, Default, Deserialize)]
struct ErrorPayload {
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    detail: Option<String>,
    #[serde(default)]
    error_description: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    min_drive_protocol_revision: Option<u32>,
    #[serde(default)]
    revocation_action: Option<String>,
    #[serde(default)]
    pruned_before_seq: Option<i64>,
    #[serde(default)]
    latest_seq: Option<i64>,
    #[serde(default)]
    item_id: Option<String>,
    #[serde(default)]
    existing_name: Option<String>,
    #[serde(default)]
    etag: Option<String>,
    #[serde(default)]
    current_etag: Option<String>,
    #[serde(default)]
    updated_at: Option<String>,
    #[serde(default)]
    upload_offset: Option<u64>,
}

/// HTTP client for talking to one Outpost `Instance`.
///
/// Always verifies TLS against the OS root store (`rustls-platform-verifier`) plus
/// any configured per-Instance PEM CA pin, always sends `X-Outpost-Drive-Protocol`,
/// and surfaces `426 app_too_old` cleanly without modifying local credentials or data.
#[derive(Clone)]
pub struct DriveHttpClient {
    http: Client,
    download_http: Client,
    sse_http: Client,
    instance_url: InstanceUrl,
    protocol_revision: u32,
    device: DeviceMetadata,
}

impl DriveHttpClient {
    /// Builds a new `DriveHttpClient` from `config`.
    pub fn new(config: DriveClientConfig) -> Result<Self> {
        let tls_config = build_tls_client_config(config.ca_cert_path.as_deref())?;
        let download_tls_config = tls_config.clone();
        let sse_tls_config = tls_config.clone();

        let mut default_headers = HeaderMap::new();
        let rev_value =
            HeaderValue::from_str(&config.protocol_revision.to_string()).map_err(|e| {
                DriveError::InvalidConfig(format!("invalid protocol revision header: {e}"))
            })?;
        default_headers.insert(
            HeaderName::from_static("x-outpost-drive-protocol"),
            rev_value,
        );
        default_headers.insert(ACCEPT, HeaderValue::from_static("application/json"));

        let user_agent = format!(
            "OutpostDrive/{} ({})",
            config.device.app_version, config.device.device_platform
        );

        let mut builder = Client::builder()
            .use_preconfigured_tls(tls_config)
            .default_headers(default_headers.clone())
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(DEFAULT_CONNECT_TIMEOUT)
            .timeout(DEFAULT_REQUEST_TIMEOUT)
            .user_agent(user_agent.clone());

        let mut download_builder = Client::builder()
            .use_preconfigured_tls(download_tls_config)
            .default_headers(default_headers.clone())
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(DEFAULT_CONNECT_TIMEOUT)
            .read_timeout(DEFAULT_DOWNLOAD_READ_TIMEOUT)
            .user_agent(user_agent.clone());

        let mut sse_builder = Client::builder()
            .use_preconfigured_tls(sse_tls_config)
            .default_headers(default_headers)
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(DEFAULT_CONNECT_TIMEOUT)
            .read_timeout(DEFAULT_SSE_READ_TIMEOUT)
            .user_agent(user_agent);

        // Never route same-machine loopback http:// traffic through ambient HTTP_PROXY
        // environment variables, which could leak plaintext tokens to another host.
        if config.instance_url.is_loopback_http() {
            builder = builder.no_proxy();
            download_builder = download_builder.no_proxy();
            sse_builder = sse_builder.no_proxy();
        }

        let http = builder.build()?;
        let download_http = download_builder.build()?;
        let sse_http = sse_builder.build()?;

        Ok(Self {
            http,
            download_http,
            sse_http,
            instance_url: config.instance_url,
            protocol_revision: config.protocol_revision,
            device: config.device,
        })
    }

    /// Returns the canonical Instance base URL.
    pub fn instance_url(&self) -> &InstanceUrl {
        &self.instance_url
    }

    /// Returns the integer Drive protocol revision sent in `X-Outpost-Drive-Protocol`.
    pub fn protocol_revision(&self) -> u32 {
        self.protocol_revision
    }

    /// Returns the configured device metadata.
    pub fn device(&self) -> &DeviceMetadata {
        &self.device
    }

    /// Builds a request targeting `path` on the configured Instance, always carrying
    /// `X-Outpost-Drive-Protocol` and optional `Authorization: Bearer <token>`.
    pub fn request(
        &self,
        method: Method,
        path: &str,
        access_token: Option<&str>,
    ) -> Result<RequestBuilder> {
        let mut req = self
            .http
            .request(method, self.instance_url.endpoint(path))
            .header(HEADER_DRIVE_PROTOCOL, self.protocol_revision.to_string());
        if let Some(token) = access_token {
            let mut value = HeaderValue::from_str(&format!("Bearer {token}")).map_err(|e| {
                DriveError::InvalidConfig(format!("invalid Bearer token header: {e}"))
            })?;
            value.set_sensitive(true);
            req = req.header(AUTHORIZATION, value);
        }
        Ok(req)
    }

    /// Fetches unauthenticated `GET /api/v1/meta`.
    pub async fn get_meta(&self) -> Result<InstanceMeta> {
        let resp = self
            .request(Method::GET, "/api/v1/meta", None)?
            .send()
            .await?;
        decode_json_response(resp, false).await
    }

    /// Fetches `GET /api/v1/meta` and evaluates `warn_drive_protocol_revision` /
    /// `min_drive_protocol_revision` compatibility for this client without wiping data.
    pub async fn check_compatibility(&self) -> Result<(InstanceMeta, ProtocolCompatibility)> {
        let meta = self.get_meta().await?;
        let compat = meta.evaluate_compatibility(self.protocol_revision);
        Ok((meta, compat))
    }

    /// Fetches authenticated `GET /api/v1/me/capabilities` (`drive:read`).
    pub async fn get_capabilities(&self, access_token: &str) -> Result<CapabilitiesResponse> {
        let resp = self
            .request(Method::GET, "/api/v1/me/capabilities", Some(access_token))?
            .send()
            .await?;
        decode_json_response(resp, false).await
    }

    /// Lists top-level Drive items via `GET /api/v1/drive/items` (`drive:read`).
    pub async fn list_drive_items(&self, access_token: &str) -> Result<serde_json::Value> {
        let resp = self
            .request(Method::GET, "/api/v1/drive/items", Some(access_token))?
            .send()
            .await?;
        decode_json_response(resp, false).await
    }

    /// Paginates the flat SQLite-only recursive Drive tree snapshot via
    /// `GET /api/v1/drive/items?recursive=true&show_hidden=<bool>` (`drive:read`)
    /// and captures the response's `X-Outpost-Latest-Seq` header.
    pub async fn list_drive_items_recursive(
        &self,
        access_token: &str,
        cursor: Option<&str>,
        limit: Option<u32>,
        show_hidden: bool,
    ) -> Result<RecursiveListingPage> {
        let mut query: Vec<(&str, String)> = vec![
            ("recursive", "true".to_string()),
            ("show_hidden", show_hidden.to_string()),
        ];
        if let Some(c) = cursor.filter(|s| !s.is_empty()) {
            query.push(("cursor", c.to_string()));
        }
        if let Some(l) = limit {
            query.push(("limit", l.to_string()));
        }
        let resp = self
            .request(Method::GET, "/api/v1/drive/items", Some(access_token))?
            .query(&query)
            .send()
            .await?;
        let resp = ensure_success_status(resp, false).await?;
        let latest_seq = parse_required_latest_seq(&resp)?;
        let body: RecursiveListingBody = decode_ok_json(resp).await?;
        Ok(RecursiveListingPage {
            items: body.items,
            next_cursor: body.next_cursor,
            has_more: body.has_more,
            latest_seq,
        })
    }

    /// Fetches one browsable Drive item via `GET /api/v1/drive/items/{id}?show_hidden=<bool>`.
    /// Returns `Ok(None)` ONLY when Outpost returns HTTP `404 Not Found` with RFC 9457
    /// JSON `code == "not_found"` (preventing a misconfigured proxy 404 from deleting
    /// durable `Available Offline` files).
    pub async fn get_drive_item(
        &self,
        access_token: &str,
        item_id: &str,
        show_hidden: bool,
    ) -> Result<Option<RemoteDriveItem>> {
        let mut url = url::Url::parse(&self.instance_url.endpoint("/api/v1/drive/items"))
            .map_err(|e| DriveError::InvalidInstanceUrl(format!("invalid Drive item URL: {e}")))?;
        {
            let mut segments = url.path_segments_mut().map_err(|()| {
                DriveError::InvalidInstanceUrl("Instance URL cannot be a base".to_string())
            })?;
            segments.push(item_id);
        }
        url.query_pairs_mut()
            .append_pair("show_hidden", &show_hidden.to_string());

        let mut bearer = HeaderValue::from_str(&format!("Bearer {access_token}"))
            .map_err(|e| DriveError::InvalidConfig(format!("invalid Bearer token header: {e}")))?;
        bearer.set_sensitive(true);

        let resp = self
            .http
            .request(Method::GET, url)
            .header(HEADER_DRIVE_PROTOCOL, self.protocol_revision.to_string())
            .header(AUTHORIZATION, bearer)
            .send()
            .await?;
        match decode_json_response::<RemoteDriveItem>(resp, false).await {
            Ok(item) => Ok(Some(item)),
            Err(DriveError::ApiError {
                status: 404,
                ref code,
                ..
            }) if code == "not_found" => Ok(None),
            Err(err) => Err(err),
        }
    }

    /// Downloads a single byte range `[start, end_inclusive]` of a Drive file via
    /// `GET /api/v1/drive/items/{id}/download?show_hidden=<bool>`.
    ///
    /// Supports `206 Partial Content`, `200 OK` fallback, optional `If-Match` strong
    /// ETag pinning (`412 Precondition Failed` -> [`DriveError::PreconditionFailed`]),
    /// `416 Range Not Satisfiable`, and `404 code="not_found"` -> [`DriveError::ItemNotFound`].
    pub async fn download_item_range(
        &self,
        access_token: &str,
        item_id: &str,
        start: u64,
        end_inclusive: u64,
        if_match: Option<&str>,
        show_hidden: bool,
    ) -> Result<RangeDownloadResponse> {
        if start > end_inclusive {
            return Err(DriveError::InvalidConfig(format!(
                "invalid byte range: start ({start}) > end_inclusive ({end_inclusive})"
            )));
        }

        let url = self.drive_item_download_url(item_id, show_hidden)?;
        let mut bearer = HeaderValue::from_str(&format!("Bearer {access_token}"))
            .map_err(|e| DriveError::InvalidConfig(format!("invalid Bearer token header: {e}")))?;
        bearer.set_sensitive(true);

        let range_val = HeaderValue::from_str(&format!("bytes={start}-{end_inclusive}"))
            .map_err(|e| DriveError::InvalidConfig(format!("invalid Range header: {e}")))?;

        let mut req = self
            .download_http
            .request(Method::GET, url)
            .header(HEADER_DRIVE_PROTOCOL, self.protocol_revision.to_string())
            .header(AUTHORIZATION, bearer)
            .header(
                ACCEPT,
                HeaderValue::from_static("application/octet-stream, application/json;q=0.9"),
            )
            .header(RANGE, range_val);

        if let Some(etag) = if_match.map(str::trim).filter(|s| !s.is_empty()) {
            let val = HeaderValue::from_str(etag)
                .map_err(|e| DriveError::InvalidConfig(format!("invalid If-Match header: {e}")))?;
            req = req.header(IF_MATCH, val);
        }

        let resp = req.send().await?;
        let status = resp.status();

        if status == StatusCode::PRECONDITION_FAILED {
            let body = resp.bytes().await.unwrap_or_default();
            let parsed: ErrorPayload = serde_json::from_slice(&body).unwrap_or_default();
            let message = parsed
                .detail
                .or(parsed.title)
                .unwrap_or_else(|| "precondition failed".to_string());
            return Err(DriveError::PreconditionFailed {
                item_id: item_id.to_string(),
                message,
            });
        }

        if status == StatusCode::RANGE_NOT_SATISFIABLE {
            let total_size = resp
                .headers()
                .get(CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                .and_then(parse_unsatisfied_content_range_total);
            return Err(DriveError::RangeNotSatisfiable {
                item_id: item_id.to_string(),
                total_size,
            });
        }

        let resp = match ensure_success_status(resp, false).await {
            Ok(r) => r,
            Err(DriveError::ApiError {
                status: 404,
                ref code,
                ..
            }) if code == "not_found" => {
                return Err(DriveError::ItemNotFound {
                    item_id: item_id.to_string(),
                });
            }
            Err(err) => return Err(err),
        };

        let http_etag = header_string(&resp, ETAG);
        let write_etag = header_string_name(&resp, "x-outpost-write-etag");

        if status == StatusCode::PARTIAL_CONTENT {
            let content_range_raw = header_string(&resp, CONTENT_RANGE).ok_or_else(|| {
                DriveError::InvalidResponse(
                    "HTTP 206 Partial Content missing Content-Range header".to_string(),
                )
            })?;
            let (resp_start, resp_end, total_size) = parse_content_range(&content_range_raw)?;
            let bytes = resp.bytes().await?.to_vec();
            let expected_len = resp_end
                .checked_sub(resp_start)
                .and_then(|d| d.checked_add(1))
                .ok_or_else(|| {
                    DriveError::InvalidResponse(format!(
                        "Content-Range overflow: {content_range_raw:?}"
                    ))
                })?;
            if resp_start != start || (bytes.len() as u64) != expected_len {
                return Err(DriveError::InvalidResponse(format!(
                    "HTTP 206 byte range mismatch: requested start={start}, got Content-Range {content_range_raw:?} with {} bytes",
                    bytes.len()
                )));
            }
            return Ok(RangeDownloadResponse::Partial {
                start: resp_start,
                end_inclusive: resp_end,
                total_size,
                http_etag,
                write_etag,
                bytes,
            });
        }

        if status == StatusCode::OK {
            let bytes = resp.bytes().await?.to_vec();
            return Ok(RangeDownloadResponse::Full {
                http_etag,
                write_etag,
                bytes,
            });
        }

        Err(DriveError::InvalidResponse(format!(
            "unexpected HTTP status {} for Drive range download",
            status.as_u16()
        )))
    }

    /// Downloads the complete bytes of a Drive file via
    /// `GET /api/v1/drive/items/{id}/download?show_hidden=<bool>` (handles 0-byte files cleanly).
    pub async fn download_item_full(
        &self,
        access_token: &str,
        item_id: &str,
        if_match: Option<&str>,
        show_hidden: bool,
    ) -> Result<FullDownloadResponse> {
        let url = self.drive_item_download_url(item_id, show_hidden)?;
        let mut bearer = HeaderValue::from_str(&format!("Bearer {access_token}"))
            .map_err(|e| DriveError::InvalidConfig(format!("invalid Bearer token header: {e}")))?;
        bearer.set_sensitive(true);

        let mut req = self
            .download_http
            .request(Method::GET, url)
            .header(HEADER_DRIVE_PROTOCOL, self.protocol_revision.to_string())
            .header(AUTHORIZATION, bearer)
            .header(
                ACCEPT,
                HeaderValue::from_static("application/octet-stream, application/json;q=0.9"),
            );

        if let Some(etag) = if_match.map(str::trim).filter(|s| !s.is_empty()) {
            let val = HeaderValue::from_str(etag)
                .map_err(|e| DriveError::InvalidConfig(format!("invalid If-Match header: {e}")))?;
            req = req.header(IF_MATCH, val);
        }

        let resp = req.send().await?;
        let status = resp.status();

        if status == StatusCode::PRECONDITION_FAILED {
            let body = resp.bytes().await.unwrap_or_default();
            let parsed: ErrorPayload = serde_json::from_slice(&body).unwrap_or_default();
            let message = parsed
                .detail
                .or(parsed.title)
                .unwrap_or_else(|| "precondition failed".to_string());
            return Err(DriveError::PreconditionFailed {
                item_id: item_id.to_string(),
                message,
            });
        }

        let resp = match ensure_success_status(resp, false).await {
            Ok(r) => r,
            Err(DriveError::ApiError {
                status: 404,
                ref code,
                ..
            }) if code == "not_found" => {
                return Err(DriveError::ItemNotFound {
                    item_id: item_id.to_string(),
                });
            }
            Err(err) => return Err(err),
        };

        let http_etag = header_string(&resp, ETAG);
        let write_etag = header_string_name(&resp, "x-outpost-write-etag");
        let bytes = resp.bytes().await?.to_vec();
        Ok(FullDownloadResponse {
            http_etag,
            write_etag,
            bytes,
        })
    }

    /// Streams a Drive file directly into `writer` while computing lowercase hex SHA-256
    /// incrementally using the idle-`read_timeout` download client (no total request timeout
    /// and O(1) memory footprint for multi-GB `Available Offline` files).
    pub async fn download_item_to_writer<W: std::io::Write>(
        &self,
        access_token: &str,
        item_id: &str,
        if_match: Option<&str>,
        show_hidden: bool,
        writer: &mut W,
        writer_path: &std::path::Path,
    ) -> Result<StreamedDownloadMeta> {
        use sha2::{Digest, Sha256};

        let url = self.drive_item_download_url(item_id, show_hidden)?;
        let mut bearer = HeaderValue::from_str(&format!("Bearer {access_token}"))
            .map_err(|e| DriveError::InvalidConfig(format!("invalid Bearer token header: {e}")))?;
        bearer.set_sensitive(true);

        let mut req = self
            .download_http
            .request(Method::GET, url)
            .header(HEADER_DRIVE_PROTOCOL, self.protocol_revision.to_string())
            .header(AUTHORIZATION, bearer)
            .header(
                ACCEPT,
                HeaderValue::from_static("application/octet-stream, application/json;q=0.9"),
            );

        if let Some(etag) = if_match.map(str::trim).filter(|s| !s.is_empty()) {
            let val = HeaderValue::from_str(etag)
                .map_err(|e| DriveError::InvalidConfig(format!("invalid If-Match header: {e}")))?;
            req = req.header(IF_MATCH, val);
        }

        let resp = req.send().await?;
        let status = resp.status();

        if status == StatusCode::PRECONDITION_FAILED {
            let body = resp.bytes().await.unwrap_or_default();
            let parsed: ErrorPayload = serde_json::from_slice(&body).unwrap_or_default();
            let message = parsed
                .detail
                .or(parsed.title)
                .unwrap_or_else(|| "precondition failed".to_string());
            return Err(DriveError::PreconditionFailed {
                item_id: item_id.to_string(),
                message,
            });
        }

        let mut resp = match ensure_success_status(resp, false).await {
            Ok(r) => r,
            Err(DriveError::ApiError {
                status: 404,
                ref code,
                ..
            }) if code == "not_found" => {
                return Err(DriveError::ItemNotFound {
                    item_id: item_id.to_string(),
                });
            }
            Err(err) => return Err(err),
        };

        let http_etag = header_string(&resp, ETAG);
        let write_etag = header_string_name(&resp, "x-outpost-write-etag");
        let mut hasher = Sha256::new();
        let mut bytes_written: u64 = 0;

        while let Some(chunk) = resp.chunk().await? {
            writer.write_all(&chunk).map_err(|source| DriveError::Io {
                path: writer_path.to_path_buf(),
                source,
            })?;
            hasher.update(&chunk);
            bytes_written = bytes_written.saturating_add(chunk.len() as u64);
        }

        let digest = hasher.finalize();
        let mut sha256_hex = String::with_capacity(64);
        for b in digest {
            use std::fmt::Write as _;
            let _ = write!(&mut sha256_hex, "{b:02x}");
        }

        Ok(StreamedDownloadMeta {
            bytes_written,
            sha256_hex,
            http_etag,
            write_etag,
        })
    }

    fn drive_item_download_url(&self, item_id: &str, show_hidden: bool) -> Result<url::Url> {
        let mut url = url::Url::parse(&self.instance_url.endpoint("/api/v1/drive/items"))
            .map_err(|e| DriveError::InvalidInstanceUrl(format!("invalid Drive item URL: {e}")))?;
        {
            let mut segments = url.path_segments_mut().map_err(|()| {
                DriveError::InvalidInstanceUrl("Instance URL cannot be a base".to_string())
            })?;
            segments.push(item_id);
            segments.push("download");
        }
        url.query_pairs_mut()
            .append_pair("show_hidden", &show_hidden.to_string());
        Ok(url)
    }

    fn drive_item_thumbnail_url(
        &self,
        item_id: &str,
        show_hidden: bool,
        version: Option<&str>,
    ) -> Result<url::Url> {
        let mut url = url::Url::parse(&self.instance_url.endpoint("/api/v1/drive/items"))
            .map_err(|e| DriveError::InvalidInstanceUrl(format!("invalid Drive item URL: {e}")))?;
        {
            let mut segments = url.path_segments_mut().map_err(|()| {
                DriveError::InvalidInstanceUrl("Instance URL cannot be a base".to_string())
            })?;
            segments.push(item_id);
            segments.push("thumbnail");
        }
        {
            let mut q = url.query_pairs_mut();
            q.append_pair("show_hidden", &show_hidden.to_string());
            if let Some(ver) = version.map(str::trim).filter(|s| !s.is_empty()) {
                q.append_pair("version", ver);
            }
        }
        Ok(url)
    }

    /// Fetches a Drive item's server-generated thumbnail via
    /// `GET /api/v1/drive/items/{id}/thumbnail?show_hidden=<bool>`.
    ///
    /// Maps:
    /// - `200 OK` -> [`ThumbnailFetchResponse::Ready`]
    /// - `202 Accepted` or `503 Service Unavailable` -> [`ThumbnailFetchResponse::Pending`]
    /// - `415 Unsupported Media Type` or `413 Payload Too Large` -> [`ThumbnailFetchResponse::Unsupported`]
    /// - `412 Precondition Failed` -> [`DriveError::PreconditionFailed`]
    /// - `404 code="not_found"` -> [`DriveError::ItemNotFound`]
    pub async fn fetch_item_thumbnail(
        &self,
        access_token: &str,
        item_id: &str,
        show_hidden: bool,
        version: Option<&str>,
    ) -> Result<ThumbnailFetchResponse> {
        let url = self.drive_item_thumbnail_url(item_id, show_hidden, version)?;
        let mut bearer = HeaderValue::from_str(&format!("Bearer {access_token}"))
            .map_err(|e| DriveError::InvalidConfig(format!("invalid Bearer token header: {e}")))?;
        bearer.set_sensitive(true);

        let resp = self
            .http
            .request(Method::GET, url)
            .header(HEADER_DRIVE_PROTOCOL, self.protocol_revision.to_string())
            .header(AUTHORIZATION, bearer)
            .header(
                ACCEPT,
                HeaderValue::from_static(
                    "image/png, image/jpeg, image/webp, application/json;q=0.9",
                ),
            )
            .send()
            .await?;

        let status = resp.status();
        if status == StatusCode::ACCEPTED || status == StatusCode::SERVICE_UNAVAILABLE {
            let secs = header_string_name(&resp, "retry-after")
                .and_then(|v| v.trim().parse::<u64>().ok())
                .unwrap_or(1)
                .clamp(1, 30);
            return Ok(ThumbnailFetchResponse::Pending {
                retry_after: Duration::from_secs(secs),
            });
        }
        if status == StatusCode::UNSUPPORTED_MEDIA_TYPE || status == StatusCode::PAYLOAD_TOO_LARGE {
            return Ok(ThumbnailFetchResponse::Unsupported);
        }
        if status == StatusCode::PRECONDITION_FAILED {
            let body = resp.bytes().await.unwrap_or_default();
            let parsed: ErrorPayload = serde_json::from_slice(&body).unwrap_or_default();
            let message = parsed
                .detail
                .or(parsed.title)
                .unwrap_or_else(|| "thumbnail version changed".to_string());
            return Err(DriveError::PreconditionFailed {
                item_id: item_id.to_string(),
                message,
            });
        }

        let resp = match ensure_success_status(resp, false).await {
            Ok(r) => r,
            Err(DriveError::ApiError {
                status: 404,
                ref code,
                ..
            }) if code == "not_found" => {
                return Err(DriveError::ItemNotFound {
                    item_id: item_id.to_string(),
                });
            }
            Err(err) => return Err(err),
        };

        if status != StatusCode::OK {
            return Err(DriveError::InvalidResponse(format!(
                "unexpected HTTP status {} for Drive thumbnail fetch",
                status.as_u16()
            )));
        }

        let media_type = header_string(&resp, CONTENT_TYPE)
            .and_then(|ct| ct.split(';').next().map(|s| s.trim().to_ascii_lowercase()))
            .unwrap_or_default();
        let etag = header_string(&resp, ETAG);

        if let Some(cl) = resp.content_length() {
            if cl > MAX_THUMBNAIL_RESPONSE_BYTES as u64 {
                return Err(DriveError::InvalidResponse(format!(
                    "thumbnail response Content-Length ({cl} bytes) exceeds {} byte limit",
                    MAX_THUMBNAIL_RESPONSE_BYTES
                )));
            }
        }

        let mut resp = resp;
        let mut bytes = Vec::new();
        while let Some(chunk) = resp.chunk().await? {
            if bytes.len().saturating_add(chunk.len()) > MAX_THUMBNAIL_RESPONSE_BYTES {
                return Err(DriveError::InvalidResponse(format!(
                    "thumbnail response body exceeds {} byte limit",
                    MAX_THUMBNAIL_RESPONSE_BYTES
                )));
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(ThumbnailFetchResponse::Ready {
            bytes,
            media_type,
            etag,
        })
    }

    /// Fetches Drive delta changes strictly after `since` via
    /// `GET /api/v1/sync/changes?since=<since>&pillars=drive`.
    /// Surfaces `DriveError::SyncCursorExpired` on HTTP `410 Gone` (`sync_cursor_expired`).
    pub async fn list_sync_changes(
        &self,
        access_token: &str,
        since: i64,
        limit: Option<u32>,
    ) -> Result<SyncChangesPage> {
        let mut query: Vec<(&str, String)> = vec![
            ("since", since.max(0).to_string()),
            ("pillars", "drive".to_string()),
        ];
        if let Some(l) = limit {
            query.push(("limit", l.to_string()));
        }
        let resp = self
            .request(Method::GET, "/api/v1/sync/changes", Some(access_token))?
            .query(&query)
            .send()
            .await?;
        decode_json_response(resp, false).await
    }

    /// Opens a long-lived Server-Sent Events stream on `GET /api/v1/events?pillars=drive`
    /// with optional `Last-Event-ID` header and no total request timeout.
    pub async fn open_events_stream(
        &self,
        access_token: &str,
        last_event_id: Option<i64>,
    ) -> Result<SseStream> {
        let mut bearer = HeaderValue::from_str(&format!("Bearer {access_token}"))
            .map_err(|e| DriveError::InvalidConfig(format!("invalid Bearer token header: {e}")))?;
        bearer.set_sensitive(true);

        let mut req = self
            .sse_http
            .request(Method::GET, self.instance_url.endpoint("/api/v1/events"))
            .query(&[("pillars", "drive")])
            .header(HEADER_DRIVE_PROTOCOL, self.protocol_revision.to_string())
            .header(ACCEPT, HeaderValue::from_static("text/event-stream"))
            .header(AUTHORIZATION, bearer);
        if let Some(seq) = last_event_id.filter(|&s| s >= 0) {
            req = req.header("Last-Event-ID", seq.to_string());
        }

        let resp = req.send().await?;
        let resp = ensure_success_status(resp, false).await?;
        let latest_seq = parse_optional_latest_seq(&resp)?;
        Ok(SseStream::new(resp, latest_seq))
    }

    /// Creates a Drive folder via `POST /api/v1/drive/items/folders` (`drive:write`).
    pub async fn create_drive_folder(
        &self,
        access_token: &str,
        name: &str,
        parent_id: Option<&str>,
    ) -> Result<serde_json::Value> {
        let mut payload = serde_json::json!({ "name": name });
        if let Some(pid) = parent_id {
            payload["parent_id"] = serde_json::Value::String(pid.to_string());
        }
        let resp = self
            .request(
                Method::POST,
                "/api/v1/drive/items/folders",
                Some(access_token),
            )?
            .json(&payload)
            .send()
            .await?;
        decode_json_response(resp, false).await
    }

    /// Creates a Drive folder via `POST /api/v1/drive/items/folders` with optional
    /// `reuse_existing` and `Idempotency-Key`, returning the typed [`RemoteDriveItem`].
    pub async fn create_drive_folder_typed(
        &self,
        access_token: &str,
        name: &str,
        parent_id: Option<&str>,
        reuse_existing: bool,
        idempotency_key: Option<&str>,
    ) -> Result<RemoteDriveItem> {
        let mut payload = serde_json::json!({ "name": name });
        if let Some(pid) = parent_id.filter(|s| !s.is_empty()) {
            payload["parent_id"] = serde_json::Value::String(pid.to_string());
        }
        if reuse_existing {
            payload["reuse_existing"] = serde_json::Value::Bool(true);
        }
        let mut req = self.request(
            Method::POST,
            "/api/v1/drive/items/folders",
            Some(access_token),
        )?;
        req = apply_optional_idempotency_key(req, idempotency_key)?;
        let resp = req.json(&payload).send().await?;
        decode_drive_mutation_json(resp, None).await
    }

    /// Uploads a small Drive file via `POST /api/v1/drive/items/upload` (`drive:write`)
    /// with optional `collision`, `If-Match`, and `Idempotency-Key`.
    #[allow(clippy::too_many_arguments)]
    pub async fn upload_drive_file_simple(
        &self,
        access_token: &str,
        parent_id: Option<&str>,
        name: &str,
        bytes: Vec<u8>,
        collision: UploadCollisionPolicy,
        if_match: Option<&str>,
        idempotency_key: Option<&str>,
    ) -> Result<UploadItemResponse> {
        let mut url = url::Url::parse(&self.instance_url.endpoint("/api/v1/drive/items/upload"))
            .map_err(|e| DriveError::InvalidInstanceUrl(format!("invalid upload URL: {e}")))?;
        {
            let mut q = url.query_pairs_mut();
            q.append_pair("name", name);
            if let Some(pid) = parent_id.filter(|s| !s.is_empty()) {
                q.append_pair("parent_id", pid);
            }
            if let Some(policy) = collision.as_wire() {
                q.append_pair("collision", policy);
            }
        }

        let mut req = self
            .build_transfer_request(Method::POST, url, access_token)?
            .header(
                CONTENT_TYPE,
                HeaderValue::from_static("application/octet-stream"),
            )
            .header(CONTENT_LENGTH, bytes.len().to_string());
        req = apply_optional_if_match(req, if_match)?;
        req = apply_optional_idempotency_key(req, idempotency_key)?;

        let resp = req.body(bytes).send().await?;
        let resp = ensure_drive_mutation_status(resp, None).await?;
        let header_etag = header_string(&resp, ETAG);
        let mut parsed: UploadItemResponse = decode_ok_json(resp).await?;
        if parsed.etag.is_none() {
            parsed.etag = header_etag.clone();
        }
        if parsed.item.write_etag.is_none() {
            parsed.item.write_etag = parsed.etag.clone().or(header_etag);
        }
        Ok(parsed)
    }

    /// Starts a `tus` v1.0 resumable upload session via `POST /api/v1/uploads`.
    #[allow(clippy::too_many_arguments)]
    pub async fn tus_create_upload(
        &self,
        access_token: &str,
        parent_id: Option<&str>,
        name: &str,
        total_bytes: u64,
        collision: UploadCollisionPolicy,
        if_match: Option<&str>,
        idempotency_key: Option<&str>,
    ) -> Result<TusCreateResponse> {
        let mut meta_parts = vec![format!("filename {}", BASE64_STD.encode(name.as_bytes()))];
        if let Some(pid) = parent_id.filter(|s| !s.is_empty()) {
            meta_parts.push(format!("parent_id {}", BASE64_STD.encode(pid.as_bytes())));
        }
        if let Some(policy) = collision.as_wire() {
            meta_parts.push(format!(
                "collision {}",
                BASE64_STD.encode(policy.as_bytes())
            ));
        }
        let upload_metadata = meta_parts.join(",");

        let mut req = self
            .request(Method::POST, "/api/v1/uploads", Some(access_token))?
            .header("Tus-Resumable", "1.0.0")
            .header("Upload-Length", total_bytes.to_string())
            .header("Upload-Metadata", upload_metadata);
        req = apply_optional_if_match(req, if_match)?;
        req = apply_optional_idempotency_key(req, idempotency_key)?;

        let resp = req.send().await?;
        let resp = ensure_drive_mutation_status(resp, None).await?;
        let location = header_string(&resp, LOCATION).ok_or_else(|| {
            DriveError::InvalidResponse(
                "tus POST /api/v1/uploads missing Location header".to_string(),
            )
        })?;
        let upload_id = extract_tus_upload_id(&location)?;
        let offset = header_string_name(&resp, "upload-offset")
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(0);
        let expires = header_string_name(&resp, "upload-expires");
        Ok(TusCreateResponse {
            upload_id,
            offset,
            expires,
        })
    }

    /// Inspects a `tus` v1.0 upload session via `HEAD /api/v1/uploads/{id}` to recover
    /// the server's persisted `Upload-Offset` or detect already-committed uploads.
    pub async fn tus_head_upload(
        &self,
        access_token: &str,
        upload_id: &str,
    ) -> Result<TusHeadResponse> {
        let url = self.tus_upload_item_url(upload_id)?;
        let resp = self
            .build_transfer_request(Method::HEAD, url, access_token)?
            .header("Tus-Resumable", "1.0.0")
            .send()
            .await?;
        if resp.status() == StatusCode::NOT_FOUND {
            return Err(DriveError::ItemNotFound {
                item_id: upload_id.to_string(),
            });
        }
        let resp = ensure_drive_mutation_status(resp, Some(upload_id)).await?;
        let offset = header_string_name(&resp, "upload-offset")
            .ok_or_else(|| {
                DriveError::InvalidResponse("tus HEAD missing Upload-Offset header".to_string())
            })?
            .parse::<u64>()
            .map_err(|_| {
                DriveError::InvalidResponse("tus HEAD invalid Upload-Offset header".to_string())
            })?;
        let total_length = header_string_name(&resp, "upload-length")
            .ok_or_else(|| {
                DriveError::InvalidResponse("tus HEAD missing Upload-Length header".to_string())
            })?
            .parse::<u64>()
            .map_err(|_| {
                DriveError::InvalidResponse("tus HEAD invalid Upload-Length header".to_string())
            })?;
        let committed_item_id = header_string_name(&resp, "x-outpost-item-id");
        let committed_etag = header_string(&resp, ETAG);
        let expires = header_string_name(&resp, "upload-expires");
        Ok(TusHeadResponse {
            offset,
            total_length,
            committed_item_id,
            committed_etag,
            expires,
        })
    }

    /// Appends one chunk at `offset` to a `tus` v1.0 upload via `PATCH /api/v1/uploads/{id}`.
    /// Surfaces [`DriveError::TusOffsetMismatch`] on `409 upload_offset_mismatch`.
    pub async fn tus_patch_chunk(
        &self,
        access_token: &str,
        upload_id: &str,
        offset: u64,
        chunk: Vec<u8>,
    ) -> Result<TusPatchResponse> {
        let url = self.tus_upload_item_url(upload_id)?;
        let resp = self
            .build_transfer_request(Method::PATCH, url, access_token)?
            .header("Tus-Resumable", "1.0.0")
            .header(
                CONTENT_TYPE,
                HeaderValue::from_static("application/offset+octet-stream"),
            )
            .header("Upload-Offset", offset.to_string())
            .header(CONTENT_LENGTH, chunk.len().to_string())
            .body(chunk)
            .send()
            .await?;

        let status = resp.status();
        if status == StatusCode::CONFLICT {
            let header_offset =
                header_string_name(&resp, "upload-offset").and_then(|v| v.parse::<u64>().ok());
            let body = resp.bytes().await.unwrap_or_default();
            let parsed: ErrorPayload = serde_json::from_slice(&body).unwrap_or_default();
            let code = parsed.code.as_deref().unwrap_or("");
            if code == "upload_offset_mismatch" {
                let server_offset = parsed.upload_offset.or(header_offset).ok_or_else(|| {
                    DriveError::InvalidResponse(
                        "tus 409 upload_offset_mismatch missing server offset".to_string(),
                    )
                })?;
                return Err(DriveError::TusOffsetMismatch {
                    upload_id: upload_id.to_string(),
                    server_offset,
                });
            }
            return Err(map_drive_error_payload(
                status,
                parsed,
                &body,
                Some(upload_id),
                None,
            ));
        }

        let resp = ensure_drive_mutation_status(resp, Some(upload_id)).await?;
        let new_offset = header_string_name(&resp, "upload-offset")
            .ok_or_else(|| {
                DriveError::InvalidResponse("tus PATCH missing Upload-Offset header".to_string())
            })?
            .parse::<u64>()
            .map_err(|_| {
                DriveError::InvalidResponse("tus PATCH invalid Upload-Offset header".to_string())
            })?;
        let committed_item_id = header_string_name(&resp, "x-outpost-item-id");
        let committed_etag = header_string(&resp, ETAG);
        let expires = header_string_name(&resp, "upload-expires");
        Ok(TusPatchResponse {
            offset: new_offset,
            committed_item_id,
            committed_etag,
            expires,
        })
    }

    /// Cancels an active `tus` v1.0 upload session via `DELETE /api/v1/uploads/{id}`.
    pub async fn tus_cancel_upload(&self, access_token: &str, upload_id: &str) -> Result<()> {
        let url = self.tus_upload_item_url(upload_id)?;
        let resp = self
            .build_transfer_request(Method::DELETE, url, access_token)?
            .header("Tus-Resumable", "1.0.0")
            .send()
            .await?;
        if resp.status() == StatusCode::NOT_FOUND {
            return Ok(());
        }
        ensure_drive_mutation_status(resp, Some(upload_id)).await?;
        Ok(())
    }

    /// Renames a Drive item via `PATCH /api/v1/drive/items/{id}` with optional `If-Match`
    /// and `Idempotency-Key`. Returns `Immediate(RemoteDriveItem)` on Local Disk (`200 OK`)
    /// or `AcceptedJob { job_id }` on S3 (`202 Accepted`).
    pub async fn rename_drive_item(
        &self,
        access_token: &str,
        item_id: &str,
        new_name: &str,
        if_match: Option<&str>,
        idempotency_key: Option<&str>,
    ) -> Result<DriveMutationOutcome<RemoteDriveItem>> {
        let url = self.drive_item_url(item_id)?;
        let mut req = self.build_api_request(Method::PATCH, url, access_token)?;
        req = apply_optional_if_match(req, if_match)?;
        req = apply_optional_idempotency_key(req, idempotency_key)?;
        let resp = req
            .json(&serde_json::json!({ "name": new_name }))
            .send()
            .await?;
        let status = resp.status();
        let resp = ensure_drive_mutation_status(resp, Some(item_id)).await?;
        if status == StatusCode::ACCEPTED {
            let job: DriveAcceptedJobBody = decode_ok_json(resp).await?;
            return Ok(DriveMutationOutcome::AcceptedJob { job_id: job.job_id });
        }
        let item: RemoteDriveItem = decode_ok_json(resp).await?;
        Ok(DriveMutationOutcome::Immediate(item))
    }

    /// Moves one or more Drive items via `POST /api/v1/drive/items/transfer` (`operation: "move"`)
    /// with optional per-item `expected_write_etag` and `Idempotency-Key`.
    pub async fn move_drive_items(
        &self,
        access_token: &str,
        destination_id: Option<&str>,
        item_ids: &[String],
        expected_write_etag: &BTreeMap<String, String>,
        idempotency_key: Option<&str>,
    ) -> Result<DriveMutationOutcome<TransferItemsResponse>> {
        let mut body = serde_json::json!({
            "item_ids": item_ids,
            "operation": "move",
        });
        if let Some(dest) = destination_id.filter(|s| !s.is_empty()) {
            body["destination_id"] = serde_json::Value::String(dest.to_string());
        }
        if !expected_write_etag.is_empty() {
            body["expected_write_etag"] = serde_json::json!(expected_write_etag);
        }
        let mut req = self.request(
            Method::POST,
            "/api/v1/drive/items/transfer",
            Some(access_token),
        )?;
        req = apply_optional_idempotency_key(req, idempotency_key)?;
        let resp = req.json(&body).send().await?;
        let status = resp.status();
        let resp = ensure_drive_mutation_status(resp, item_ids.first().map(String::as_str)).await?;
        if status == StatusCode::ACCEPTED {
            let job: DriveAcceptedJobBody = decode_ok_json(resp).await?;
            return Ok(DriveMutationOutcome::AcceptedJob { job_id: job.job_id });
        }
        let result: TransferItemsResponse = decode_ok_json(resp).await?;
        Ok(DriveMutationOutcome::Immediate(result))
    }

    /// Checks whether moving `item_ids` to Trash would revoke active `Share Link`s via
    /// `POST /api/v1/drive/trash/impact`.
    pub async fn get_trash_impact(
        &self,
        access_token: &str,
        item_ids: &[String],
    ) -> Result<TrashImpactResponse> {
        let resp = self
            .request(
                Method::POST,
                "/api/v1/drive/trash/impact",
                Some(access_token),
            )?
            .json(&serde_json::json!({ "item_ids": item_ids }))
            .send()
            .await?;
        decode_drive_mutation_json(resp, item_ids.first().map(String::as_str)).await
    }

    /// Moves one or more Drive items strictly to Workspace Trash via `POST /api/v1/drive/trash`
    /// (NEVER permanent Trash purge) with optional per-item `expected_write_etag` and
    /// `Idempotency-Key`.
    pub async fn trash_drive_items(
        &self,
        access_token: &str,
        item_ids: &[String],
        expected_write_etag: &BTreeMap<String, String>,
        idempotency_key: Option<&str>,
    ) -> Result<DriveMutationOutcome<()>> {
        let mut body = serde_json::json!({ "item_ids": item_ids });
        if !expected_write_etag.is_empty() {
            body["expected_write_etag"] = serde_json::json!(expected_write_etag);
        }
        let mut req = self.request(Method::POST, "/api/v1/drive/trash", Some(access_token))?;
        req = apply_optional_idempotency_key(req, idempotency_key)?;
        let resp = req.json(&body).send().await?;
        let status = resp.status();
        let resp = ensure_drive_mutation_status(resp, item_ids.first().map(String::as_str)).await?;
        if status == StatusCode::ACCEPTED {
            let job: DriveAcceptedJobBody = decode_ok_json(resp).await?;
            return Ok(DriveMutationOutcome::AcceptedJob { job_id: job.job_id });
        }
        Ok(DriveMutationOutcome::Immediate(()))
    }

    /// Fetches the current status of a Workspace Drive job via `GET /api/v1/jobs/{id}`.
    pub async fn get_drive_job(&self, access_token: &str, job_id: &str) -> Result<DriveJobStatus> {
        let mut url = url::Url::parse(&self.instance_url.endpoint("/api/v1/jobs"))
            .map_err(|e| DriveError::InvalidInstanceUrl(format!("invalid jobs URL: {e}")))?;
        {
            let mut segments = url.path_segments_mut().map_err(|()| {
                DriveError::InvalidInstanceUrl("Instance URL cannot be a base".to_string())
            })?;
            segments.push(job_id);
        }
        let resp = self
            .build_api_request(Method::GET, url, access_token)?
            .send()
            .await?;
        decode_drive_mutation_json(resp, Some(job_id)).await
    }

    /// Lists recent S3 Drive jobs for the authenticated Workspace via `GET /api/v1/drive/jobs`.
    pub async fn list_drive_jobs(&self, access_token: &str) -> Result<Vec<DriveS3JobActivity>> {
        let resp = self
            .request(Method::GET, "/api/v1/drive/jobs", Some(access_token))?
            .send()
            .await?;
        let body: DriveS3JobsListBody = decode_json_response(resp, false).await?;
        Ok(body.jobs)
    }

    fn drive_item_url(&self, item_id: &str) -> Result<url::Url> {
        let mut url = url::Url::parse(&self.instance_url.endpoint("/api/v1/drive/items"))
            .map_err(|e| DriveError::InvalidInstanceUrl(format!("invalid Drive item URL: {e}")))?;
        {
            let mut segments = url.path_segments_mut().map_err(|()| {
                DriveError::InvalidInstanceUrl("Instance URL cannot be a base".to_string())
            })?;
            segments.push(item_id);
        }
        Ok(url)
    }

    fn tus_upload_item_url(&self, upload_id: &str) -> Result<url::Url> {
        let mut url = url::Url::parse(&self.instance_url.endpoint("/api/v1/uploads"))
            .map_err(|e| DriveError::InvalidInstanceUrl(format!("invalid tus upload URL: {e}")))?;
        {
            let mut segments = url.path_segments_mut().map_err(|()| {
                DriveError::InvalidInstanceUrl("Instance URL cannot be a base".to_string())
            })?;
            segments.push(upload_id);
        }
        Ok(url)
    }

    pub(crate) fn build_api_request(
        &self,
        method: Method,
        url: url::Url,
        access_token: &str,
    ) -> Result<RequestBuilder> {
        let mut bearer = HeaderValue::from_str(&format!("Bearer {access_token}"))
            .map_err(|e| DriveError::InvalidConfig(format!("invalid Bearer token header: {e}")))?;
        bearer.set_sensitive(true);
        Ok(self
            .http
            .request(method, url)
            .header(HEADER_DRIVE_PROTOCOL, self.protocol_revision.to_string())
            .header(AUTHORIZATION, bearer))
    }

    fn build_transfer_request(
        &self,
        method: Method,
        url: url::Url,
        access_token: &str,
    ) -> Result<RequestBuilder> {
        let mut bearer = HeaderValue::from_str(&format!("Bearer {access_token}"))
            .map_err(|e| DriveError::InvalidConfig(format!("invalid Bearer token header: {e}")))?;
        bearer.set_sensitive(true);
        Ok(self
            .download_http
            .request(method, url)
            .header(HEADER_DRIVE_PROTOCOL, self.protocol_revision.to_string())
            .header(AUTHORIZATION, bearer))
    }

    /// Sends a form-encoded POST request to an OAuth endpoint (always carrying
    /// `X-Outpost-Drive-Protocol`) and decodes a JSON response body.
    pub(crate) async fn post_oauth_form_json<T: DeserializeOwned>(
        &self,
        path: &str,
        params: &[(String, String)],
    ) -> Result<T> {
        let resp = self
            .request(Method::POST, path, None)?
            .form(params)
            .send()
            .await?;
        decode_json_response(resp, true).await
    }

    /// Sends a form-encoded POST request to an OAuth endpoint expecting an empty 2xx response.
    pub(crate) async fn post_oauth_form_empty(
        &self,
        path: &str,
        params: &[(String, String)],
    ) -> Result<()> {
        let resp = self
            .request(Method::POST, path, None)?
            .form(params)
            .send()
            .await?;
        ensure_success_status(resp, true).await?;
        Ok(())
    }
}

fn apply_optional_if_match(req: RequestBuilder, if_match: Option<&str>) -> Result<RequestBuilder> {
    if let Some(etag) = if_match.map(str::trim).filter(|s| !s.is_empty()) {
        let val = HeaderValue::from_str(etag)
            .map_err(|e| DriveError::InvalidConfig(format!("invalid If-Match header: {e}")))?;
        Ok(req.header(IF_MATCH, val))
    } else {
        Ok(req)
    }
}

pub(crate) fn apply_optional_idempotency_key(
    req: RequestBuilder,
    idempotency_key: Option<&str>,
) -> Result<RequestBuilder> {
    if let Some(key) = idempotency_key.map(str::trim).filter(|s| !s.is_empty()) {
        let val = HeaderValue::from_str(key).map_err(|e| {
            DriveError::InvalidConfig(format!("invalid Idempotency-Key header: {e}"))
        })?;
        Ok(req.header("Idempotency-Key", val))
    } else {
        Ok(req)
    }
}

fn extract_tus_upload_id(location: &str) -> Result<String> {
    let trimmed = location.trim().trim_end_matches('/');
    let id = trimmed
        .rsplit('/')
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            DriveError::InvalidResponse(format!(
                "tus Location header did not contain an upload ID: {location:?}"
            ))
        })?;
    Ok(id.to_string())
}

async fn decode_drive_mutation_json<T: DeserializeOwned>(
    resp: Response,
    fallback_item_id: Option<&str>,
) -> Result<T> {
    let resp = ensure_drive_mutation_status(resp, fallback_item_id).await?;
    decode_ok_json(resp).await
}

async fn ensure_drive_mutation_status(
    resp: Response,
    fallback_item_id: Option<&str>,
) -> Result<Response> {
    let status = resp.status();
    if status.is_success() {
        return Ok(resp);
    }

    let header_etag = header_string(&resp, ETAG);
    let body = resp.bytes().await.unwrap_or_default();
    let parsed: ErrorPayload = serde_json::from_slice(&body).unwrap_or_default();
    Err(map_drive_error_payload(
        status,
        parsed,
        &body,
        fallback_item_id,
        header_etag,
    ))
}

fn map_drive_error_payload(
    status: StatusCode,
    parsed: ErrorPayload,
    raw_body: &[u8],
    fallback_item_id: Option<&str>,
    header_etag: Option<String>,
) -> DriveError {
    let code = parsed
        .error
        .or(parsed.code)
        .unwrap_or_else(|| format!("http_{}", status.as_u16()));
    let message = parsed
        .error_description
        .or(parsed.detail)
        .or(parsed.title)
        .unwrap_or_else(|| String::from_utf8_lossy(raw_body).trim().to_string());

    if status == StatusCode::UPGRADE_REQUIRED || code == CODE_APP_TOO_OLD {
        return DriveError::ProtocolTooOld {
            min_revision: parsed.min_drive_protocol_revision.unwrap_or(0),
            message,
        };
    }

    if status == StatusCode::PRECONDITION_FAILED && code == "version_conflict" {
        return DriveError::VersionConflict {
            item_id: parsed
                .item_id
                .or_else(|| fallback_item_id.map(str::to_string)),
            existing_name: parsed.existing_name,
            current_etag: parsed.current_etag.or(parsed.etag).or(header_etag),
            updated_at: parsed.updated_at,
            message,
        };
    }

    if status == StatusCode::CONFLICT && code == "already_exists" {
        return DriveError::NameConflict {
            existing_name: parsed.existing_name,
            current_etag: parsed.current_etag.or(parsed.etag).or(header_etag),
            updated_at: parsed.updated_at,
            message,
        };
    }

    if status == StatusCode::CONFLICT && code == "storage_job_conflict" {
        return DriveError::StorageBusy { message };
    }

    if status == StatusCode::NOT_FOUND && code == "not_found" {
        return DriveError::ItemNotFound {
            item_id: fallback_item_id.unwrap_or("").to_string(),
        };
    }

    DriveError::ApiError {
        status: status.as_u16(),
        code,
        message,
    }
}

async fn decode_json_response<T: DeserializeOwned>(resp: Response, is_oauth: bool) -> Result<T> {
    let resp = ensure_success_status(resp, is_oauth).await?;
    decode_ok_json(resp).await
}

pub(crate) async fn decode_ok_json<T: DeserializeOwned>(resp: Response) -> Result<T> {
    let status = resp.status();
    let bytes = resp.bytes().await?;
    let body_len = bytes.len();
    // Never include the raw response body (or serde's quoted value snippets) in
    // errors, so OAuth access/refresh tokens can never leak into logs or error reports.
    serde_json::from_slice(&bytes).map_err(|e| {
        DriveError::InvalidResponse(format!(
            "failed to decode JSON response (status {}, {} bytes, kind {:?}, line {}, col {})",
            status.as_u16(),
            body_len,
            e.classify(),
            e.line(),
            e.column()
        ))
    })
}

fn header_string(resp: &Response, name: HeaderName) -> Option<String> {
    resp.headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn header_string_name(resp: &Response, name: &str) -> Option<String> {
    resp.headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn parse_content_range(raw: &str) -> Result<(u64, u64, Option<u64>)> {
    let trimmed = raw.trim();
    let rest = trimmed
        .strip_prefix("bytes ")
        .or_else(|| trimmed.strip_prefix("BYTES "))
        .ok_or_else(|| {
            DriveError::InvalidResponse(format!("unsupported Content-Range unit: {raw:?}"))
        })?;
    let (range_part, total_part) = rest.split_once('/').ok_or_else(|| {
        DriveError::InvalidResponse(format!("malformed Content-Range header: {raw:?}"))
    })?;
    let (start_s, end_s) = range_part.split_once('-').ok_or_else(|| {
        DriveError::InvalidResponse(format!("malformed Content-Range bounds: {raw:?}"))
    })?;
    let start = start_s.trim().parse::<u64>().map_err(|_| {
        DriveError::InvalidResponse(format!("invalid Content-Range start: {raw:?}"))
    })?;
    let end = end_s
        .trim()
        .parse::<u64>()
        .map_err(|_| DriveError::InvalidResponse(format!("invalid Content-Range end: {raw:?}")))?;
    if start > end {
        return Err(DriveError::InvalidResponse(format!(
            "inverted Content-Range bounds: {raw:?}"
        )));
    }
    let total = match total_part.trim() {
        "*" => None,
        s => {
            let parsed = s.parse::<u64>().map_err(|_| {
                DriveError::InvalidResponse(format!("invalid Content-Range total: {raw:?}"))
            })?;
            if end >= parsed {
                return Err(DriveError::InvalidResponse(format!(
                    "Content-Range end exceeds total size: {raw:?}"
                )));
            }
            Some(parsed)
        }
    };
    Ok((start, end, total))
}

fn parse_unsatisfied_content_range_total(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    let rest = trimmed
        .strip_prefix("bytes ")
        .or_else(|| trimmed.strip_prefix("BYTES "))?;
    let (star, total_s) = rest.split_once('/')?;
    if star.trim() != "*" {
        return None;
    }
    total_s.trim().parse::<u64>().ok()
}

fn parse_required_latest_seq(resp: &Response) -> Result<i64> {
    parse_optional_latest_seq(resp)?.ok_or_else(|| {
        DriveError::InvalidResponse(format!("missing {HEADER_LATEST_SEQ} response header"))
    })
}

fn parse_optional_latest_seq(resp: &Response) -> Result<Option<i64>> {
    let Some(val) = resp.headers().get(HEADER_LATEST_SEQ) else {
        return Ok(None);
    };
    let s = val.to_str().map_err(|_| {
        DriveError::InvalidResponse(format!("non-ASCII {HEADER_LATEST_SEQ} header"))
    })?;
    let seq = s.trim().parse::<i64>().map_err(|_| {
        DriveError::InvalidResponse(format!("invalid {HEADER_LATEST_SEQ} value: {s:?}"))
    })?;
    Ok(Some(seq))
}

pub(crate) async fn ensure_success_status(resp: Response, is_oauth: bool) -> Result<Response> {
    let status = resp.status();
    if status.is_success() {
        return Ok(resp);
    }

    let body = resp.bytes().await.unwrap_or_default();
    let parsed: ErrorPayload = serde_json::from_slice(&body).unwrap_or_default();
    let code = parsed
        .error
        .or(parsed.code)
        .unwrap_or_else(|| format!("http_{}", status.as_u16()));
    let message = parsed
        .error_description
        .or(parsed.detail)
        .or(parsed.title)
        .unwrap_or_else(|| String::from_utf8_lossy(&body).trim().to_string());

    if status == StatusCode::UPGRADE_REQUIRED || code == CODE_APP_TOO_OLD {
        return Err(DriveError::ProtocolTooOld {
            min_revision: parsed.min_drive_protocol_revision.unwrap_or(0),
            message,
        });
    }

    if status == StatusCode::GONE && code == CODE_SYNC_CURSOR_EXPIRED {
        return Err(DriveError::SyncCursorExpired {
            pruned_before_seq: parsed.pruned_before_seq.unwrap_or(0),
            latest_seq: parsed.latest_seq.unwrap_or(0),
        });
    }

    if is_oauth {
        if status == StatusCode::BAD_REQUEST && code == "invalid_grant" {
            let revocation_action = parsed
                .revocation_action
                .as_deref()
                .and_then(RevocationAction::parse_wire);
            return Err(DriveError::OAuthInvalidGrant {
                description: message,
                revocation_action,
            });
        }
        return Err(DriveError::OAuthError {
            error: code,
            description: message,
        });
    }

    Err(DriveError::ApiError {
        status: status.as_u16(),
        code,
        message,
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use crate::config::AccountKey;
    use crate::keystore::{
        passphrase_secret, CredentialStore, FileKeySource, FileKeystore, SecretString,
        StoredCredentials,
    };
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn spawn_one_shot_http_server(
        status_line: &'static str,
        body: &'static str,
    ) -> (std::net::SocketAddr, tokio::sync::oneshot::Receiver<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let n = stream.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            let _ = tx.send(req);
            let resp = format!(
                "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes()).await;
            let _ = stream.shutdown().await;
        });
        (addr, rx)
    }

    #[tokio::test]
    async fn client_sends_drive_protocol_header_and_evaluates_warn_revision() {
        let meta_body = r#"{
            "instance_name": "Test Outpost",
            "server_version": "1.2.0",
            "api_version": "1",
            "drive_protocol_revision": 3,
            "min_drive_protocol_revision": 1,
            "warn_drive_protocol_revision": 2,
            "capabilities": ["drive_oauth"],
            "initialized": true,
            "oauth": {
                "authorization_endpoint": "http://127.0.0.1/api/v1/oauth/authorize",
                "token_endpoint": "http://127.0.0.1/api/v1/oauth/token",
                "revocation_endpoint": "http://127.0.0.1/api/v1/oauth/revoke"
            }
        }"#;
        let (addr, req_rx) = spawn_one_shot_http_server("200 OK", meta_body).await;
        let url = InstanceUrl::parse(&format!("http://{addr}")).unwrap();
        let client =
            DriveHttpClient::new(DriveClientConfig::new(url).with_protocol_revision(1)).unwrap();

        let (meta, compat) = client.check_compatibility().await.unwrap();
        let raw_req = req_rx.await.unwrap();
        assert!(
            raw_req
                .to_ascii_lowercase()
                .contains("x-outpost-drive-protocol: 1"),
            "missing X-Outpost-Drive-Protocol header in:\n{raw_req}"
        );
        assert!(meta.has_capability("drive_oauth"));
        assert_eq!(
            compat,
            ProtocolCompatibility::UpdateRecommended {
                client_revision: 1,
                warn_revision: 2,
                server_revision: 3,
            }
        );
    }

    #[tokio::test]
    async fn http_426_app_too_old_returns_protocol_too_old_without_wiping_keystore() {
        let body = r#"{
            "code": "app_too_old",
            "detail": "Outpost Drive protocol revision is no longer supported; please update Outpost Drive",
            "min_drive_protocol_revision": 3
        }"#;
        let (addr, _rx) = spawn_one_shot_http_server("426 Upgrade Required", body).await;
        let url = InstanceUrl::parse(&format!("http://{addr}")).unwrap();

        // Populate a real encrypted keystore before triggering 426.
        let dir = tempfile::tempdir().unwrap();
        let ks_path = dir.path().join("creds.enc");
        let keystore = FileKeystore::open(
            ks_path,
            FileKeySource::Passphrase(passphrase_secret("keep my local data")),
        )
        .unwrap();
        let key = AccountKey::new(url.clone(), "usr_1").unwrap();
        let creds = StoredCredentials {
            instance_url: url.clone(),
            user_id: "usr_1".to_string(),
            family_id: Some("oaf_1".to_string()),
            access_token: SecretString::new("tok_alive"),
            refresh_token: Some(SecretString::new("ref_alive")),
            scope: "drive:read drive:write offline_access".to_string(),
            expires_at_unix: 1_900_000_000,
            pending_refresh_attempt_id: None,
        };
        keystore.save(&key, &creds).unwrap();

        let client =
            DriveHttpClient::new(DriveClientConfig::new(url).with_protocol_revision(1)).unwrap();
        let err = client
            .list_drive_items(creds.access_token.expose_secret())
            .await
            .expect_err("426 must surface ProtocolTooOld");
        assert!(err.is_protocol_too_old());
        match err {
            DriveError::ProtocolTooOld {
                min_revision,
                message,
            } => {
                assert_eq!(min_revision, 3);
                assert!(message.contains("update Outpost Drive"));
            }
            other => panic!("unexpected error variant: {other:?}"),
        }

        // Credentials remain completely intact after 426 app_too_old.
        assert_eq!(keystore.load(&key).unwrap(), Some(creds));
    }

    #[tokio::test]
    async fn older_server_missing_drive_meta_fields_reports_server_too_old_and_hides_decode_bodies()
    {
        let old_meta = r#"{
            "instance_name": "Legacy Outpost",
            "server_version": "0.9.0",
            "api_version": "1",
            "capabilities": [],
            "initialized": true,
            "oauth": {
                "authorization_endpoint": "http://127.0.0.1/api/v1/oauth/authorize",
                "token_endpoint": "http://127.0.0.1/api/v1/oauth/token",
                "revocation_endpoint": "http://127.0.0.1/api/v1/oauth/revoke"
            }
        }"#;
        let (addr, _rx) = spawn_one_shot_http_server("200 OK", old_meta).await;
        let url = InstanceUrl::parse(&format!("http://{addr}")).unwrap();
        let client = DriveHttpClient::new(DriveClientConfig::new(url)).unwrap();
        let (meta, compat) = client.check_compatibility().await.unwrap();
        assert_eq!(meta.drive_protocol_revision, 0);
        assert_eq!(compat, ProtocolCompatibility::ServerTooOld);

        // A corrupt OAuth JSON response must NEVER leak raw tokens in the error string.
        let secret_body =
            r#"{"access_token":"super-secret-oauth-token","expires_in":"not-a-number"}"#;
        let (addr2, _rx2) = spawn_one_shot_http_server("200 OK", secret_body).await;
        let url2 = InstanceUrl::parse(&format!("http://{addr2}")).unwrap();
        let client2 = DriveHttpClient::new(DriveClientConfig::new(url2)).unwrap();
        let err = client2
            .post_oauth_form_json::<crate::auth::OAuthTokenResponse>("/api/v1/oauth/token", &[])
            .await
            .expect_err("malformed token response must fail");
        let rendered = err.to_string();
        assert!(!rendered.contains("super-secret-oauth-token"));
    }

    #[tokio::test]
    async fn oauth_invalid_grant_parses_revocation_action_and_defaults_safely() {
        for (body, expected) in [
            (
                r#"{"error":"invalid_grant","revocation_action":"wipe"}"#,
                Some(RevocationAction::Wipe),
            ),
            (
                r#"{"error":"invalid_grant","revocation_action":"lock"}"#,
                Some(RevocationAction::Lock),
            ),
            (r#"{"error":"invalid_grant"}"#, None),
            (
                r#"{"error":"invalid_grant","revocation_action":"unexpected_future_value"}"#,
                None,
            ),
        ] {
            let (addr, _rx) = spawn_one_shot_http_server("400 Bad Request", body).await;
            let url = InstanceUrl::parse(&format!("http://{addr}")).unwrap();
            let client = DriveHttpClient::new(DriveClientConfig::new(url)).unwrap();
            let err = client
                .post_oauth_form_json::<crate::auth::OAuthTokenResponse>("/api/v1/oauth/token", &[])
                .await
                .expect_err("400 invalid_grant must fail");
            assert!(
                matches!(
                    err,
                    DriveError::OAuthInvalidGrant {
                        revocation_action,
                        ..
                    } if revocation_action == expected
                ),
                "body={body} produced unexpected error: {err:?}"
            );
        }
    }

    #[tokio::test]
    async fn sync_changes_410_surfaces_typed_sync_cursor_expired() {
        let body = r#"{
            "code": "sync_cursor_expired",
            "detail": "sync cursor predates the retained change-log horizon; perform a full resync",
            "pruned_before_seq": 120,
            "latest_seq": 145
        }"#;
        let (addr, _rx) = spawn_one_shot_http_server("410 Gone", body).await;
        let url = InstanceUrl::parse(&format!("http://{addr}")).unwrap();
        let client = DriveHttpClient::new(DriveClientConfig::new(url)).unwrap();
        let err = client
            .list_sync_changes("tok", 5, Some(50))
            .await
            .expect_err("410 must surface SyncCursorExpired");
        assert!(matches!(
            err,
            DriveError::SyncCursorExpired {
                pruned_before_seq: 120,
                latest_seq: 145
            }
        ));
    }

    async fn spawn_raw_http_server(
        status_line: &'static str,
        extra_headers: Vec<(&'static str, &'static str)>,
        body: Vec<u8>,
    ) -> (std::net::SocketAddr, tokio::sync::oneshot::Receiver<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let n = stream.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            let _ = tx.send(req);
            let mut head = format!(
                "HTTP/1.1 {status_line}\r\nContent-Length: {}\r\nConnection: close\r\n",
                body.len()
            );
            for (k, v) in extra_headers {
                head.push_str(&format!("{k}: {v}\r\n"));
            }
            head.push_str("\r\n");
            let _ = stream.write_all(head.as_bytes()).await;
            let _ = stream.write_all(&body).await;
            let _ = stream.shutdown().await;
        });
        (addr, rx)
    }

    #[tokio::test]
    async fn download_item_range_handles_206_200_412_416_and_malformed_content_range() {
        // 206 Partial Content with ETag, X-Outpost-Write-ETag, and If-Match sent
        let (addr, req_rx) = spawn_raw_http_server(
            "206 Partial Content",
            vec![
                ("Content-Range", "bytes 4-7/16"),
                ("ETag", "\"etag-read-1\""),
                ("X-Outpost-Write-ETag", "\"etag-write-1\""),
            ],
            b"4567".to_vec(),
        )
        .await;
        let client = DriveHttpClient::new(DriveClientConfig::new(
            InstanceUrl::parse(&format!("http://{addr}")).unwrap(),
        ))
        .unwrap();
        let resp = client
            .download_item_range("tok", "drv_1", 4, 7, Some("\"etag-read-1\""), true)
            .await
            .unwrap();
        let raw_req = req_rx.await.unwrap().to_ascii_lowercase();
        assert!(raw_req.contains("range: bytes=4-7"));
        assert!(raw_req.contains("if-match: \"etag-read-1\""));
        assert!(raw_req.contains("/api/v1/drive/items/drv_1/download?show_hidden=true"));
        assert_eq!(
            resp,
            RangeDownloadResponse::Partial {
                start: 4,
                end_inclusive: 7,
                total_size: Some(16),
                http_etag: Some("\"etag-read-1\"".to_string()),
                write_etag: Some("\"etag-write-1\"".to_string()),
                bytes: b"4567".to_vec(),
            }
        );

        // 200 OK fallback
        let (addr2, _) = spawn_raw_http_server(
            "200 OK",
            vec![("ETag", "\"etag-full\"")],
            b"0123456789abcdef".to_vec(),
        )
        .await;
        let client2 = DriveHttpClient::new(DriveClientConfig::new(
            InstanceUrl::parse(&format!("http://{addr2}")).unwrap(),
        ))
        .unwrap();
        let resp2 = client2
            .download_item_range("tok", "drv_1", 0, 3, None, true)
            .await
            .unwrap();
        assert_eq!(
            resp2,
            RangeDownloadResponse::Full {
                http_etag: Some("\"etag-full\"".to_string()),
                write_etag: None,
                bytes: b"0123456789abcdef".to_vec(),
            }
        );

        // 412 Precondition Failed
        let (addr3, _) = spawn_raw_http_server(
            "412 Precondition Failed",
            vec![("Content-Type", "application/json")],
            br#"{"code":"version_conflict","detail":"newer version"}"#.to_vec(),
        )
        .await;
        let client3 = DriveHttpClient::new(DriveClientConfig::new(
            InstanceUrl::parse(&format!("http://{addr3}")).unwrap(),
        ))
        .unwrap();
        let err3 = client3
            .download_item_range("tok", "drv_1", 0, 3, Some("\"stale\""), true)
            .await
            .expect_err("412 must surface PreconditionFailed");
        assert!(matches!(err3, DriveError::PreconditionFailed { .. }));

        // 416 Range Not Satisfiable
        let (addr4, _) = spawn_raw_http_server(
            "416 Range Not Satisfiable",
            vec![("Content-Range", "bytes */0")],
            br#"{"code":"range_not_satisfiable"}"#.to_vec(),
        )
        .await;
        let client4 = DriveHttpClient::new(DriveClientConfig::new(
            InstanceUrl::parse(&format!("http://{addr4}")).unwrap(),
        ))
        .unwrap();
        let err4 = client4
            .download_item_range("tok", "drv_empty", 0, 10, None, true)
            .await
            .expect_err("416 must surface RangeNotSatisfiable");
        assert!(matches!(
            err4,
            DriveError::RangeNotSatisfiable {
                total_size: Some(0),
                ..
            }
        ));

        // 206 with mismatched body length must be rejected (never cached!)
        let (addr5, _) = spawn_raw_http_server(
            "206 Partial Content",
            vec![("Content-Range", "bytes 0-10/100")],
            b"too-short".to_vec(),
        )
        .await;
        let client5 = DriveHttpClient::new(DriveClientConfig::new(
            InstanceUrl::parse(&format!("http://{addr5}")).unwrap(),
        ))
        .unwrap();
        let err5 = client5
            .download_item_range("tok", "drv_1", 0, 10, None, true)
            .await
            .expect_err("truncated 206 must fail");
        assert!(matches!(err5, DriveError::InvalidResponse(_)));
    }

    #[tokio::test]
    async fn drive_mutations_send_preconditions_idempotency_and_parse_202_and_412() {
        // Rename returning 202 Accepted (S3 async job) with If-Match & Idempotency-Key.
        let (addr, req_rx) = spawn_raw_http_server(
            "202 Accepted",
            vec![
                ("Content-Type", "application/json"),
                ("Location", "/api/v1/jobs/job_123"),
            ],
            br#"{"job_id":"job_123"}"#.to_vec(),
        )
        .await;
        let client = DriveHttpClient::new(DriveClientConfig::new(
            InstanceUrl::parse(&format!("http://{addr}")).unwrap(),
        ))
        .unwrap();
        let outcome = client
            .rename_drive_item(
                "tok",
                "itm_1",
                "renamed.md",
                Some("\"etag-1\""),
                Some("550e8400-e29b-41d4-a716-446655440000"),
            )
            .await
            .unwrap();
        assert_eq!(
            outcome,
            DriveMutationOutcome::AcceptedJob {
                job_id: "job_123".to_string()
            }
        );
        let raw_req = req_rx.await.unwrap().to_ascii_lowercase();
        assert!(raw_req.contains("patch /api/v1/drive/items/itm_1"));
        assert!(raw_req.contains("if-match: \"etag-1\""));
        assert!(raw_req.contains("idempotency-key: 550e8400-e29b-41d4-a716-446655440000"));

        // Trash returning 412 version_conflict parses current_etag & item_id.
        let (addr2, req_rx2) = spawn_raw_http_server(
            "412 Precondition Failed",
            vec![
                ("Content-Type", "application/problem+json"),
                ("ETag", "\"etag-live\""),
            ],
            br#"{"code":"version_conflict","detail":"changed","item_id":"itm_1","current_etag":"\"etag-live\""}"#.to_vec(),
        )
        .await;
        let client2 = DriveHttpClient::new(DriveClientConfig::new(
            InstanceUrl::parse(&format!("http://{addr2}")).unwrap(),
        ))
        .unwrap();
        let mut expected = BTreeMap::new();
        expected.insert("itm_1".to_string(), "\"etag-stale\"".to_string());
        let err = client2
            .trash_drive_items(
                "tok",
                &["itm_1".to_string()],
                &expected,
                Some("550e8400-e29b-41d4-a716-446655440001"),
            )
            .await
            .expect_err("412 must map to VersionConflict");
        let raw_req2 = req_rx2.await.unwrap();
        assert!(raw_req2.contains("POST /api/v1/drive/trash"));
        assert!(raw_req2.contains("expected_write_etag"));
        assert!(matches!(
            err,
            DriveError::VersionConflict {
                item_id: Some(ref id),
                current_etag: Some(ref etag),
                ..
            } if id == "itm_1" && etag == "\"etag-live\""
        ));

        // tus PATCH returning 409 upload_offset_mismatch surfaces typed TusOffsetMismatch.
        let (addr3, req_rx3) = spawn_raw_http_server(
            "409 Conflict",
            vec![
                ("Content-Type", "application/problem+json"),
                ("Upload-Offset", "4096"),
            ],
            br#"{"code":"upload_offset_mismatch","detail":"stale offset","upload_offset":4096}"#
                .to_vec(),
        )
        .await;
        let client3 = DriveHttpClient::new(DriveClientConfig::new(
            InstanceUrl::parse(&format!("http://{addr3}")).unwrap(),
        ))
        .unwrap();
        let err3 = client3
            .tus_patch_chunk("tok", "upl_abc", 0, vec![1, 2, 3, 4])
            .await
            .expect_err("409 offset mismatch must map to TusOffsetMismatch");
        let raw_req3 = req_rx3.await.unwrap().to_ascii_lowercase();
        assert!(raw_req3.contains("tus-resumable: 1.0.0"));
        assert!(raw_req3.contains("content-type: application/offset+octet-stream"));
        assert!(raw_req3.contains("upload-offset: 0"));
        assert!(matches!(
            err3,
            DriveError::TusOffsetMismatch {
                ref upload_id,
                server_offset: 4096,
            } if upload_id == "upl_abc"
        ));
    }

    #[tokio::test]
    async fn fetch_item_thumbnail_handles_200_202_503_415_413_412_and_404() {
        let png_sig = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
        let (addr, req_rx) = spawn_raw_http_server(
            "200 OK",
            vec![("Content-Type", "image/png"), ("ETag", "\"thumb-etag-1\"")],
            png_sig.clone(),
        )
        .await;
        let client = DriveHttpClient::new(DriveClientConfig::new(
            InstanceUrl::parse(&format!("http://{addr}")).unwrap(),
        ))
        .unwrap();
        let resp = client
            .fetch_item_thumbnail("tok", "itm_img", true, Some("v1"))
            .await
            .unwrap();
        let raw_req = req_rx.await.unwrap().to_ascii_lowercase();
        assert!(
            raw_req.contains("/api/v1/drive/items/itm_img/thumbnail?show_hidden=true&version=v1")
        );
        assert_eq!(
            resp,
            ThumbnailFetchResponse::Ready {
                bytes: png_sig,
                media_type: "image/png".to_string(),
                etag: Some("\"thumb-etag-1\"".to_string()),
            }
        );

        let (addr2, _) =
            spawn_raw_http_server("202 Accepted", vec![("Retry-After", "3")], Vec::new()).await;
        let client2 = DriveHttpClient::new(DriveClientConfig::new(
            InstanceUrl::parse(&format!("http://{addr2}")).unwrap(),
        ))
        .unwrap();
        assert_eq!(
            client2
                .fetch_item_thumbnail("tok", "itm_vid", false, None)
                .await
                .unwrap(),
            ThumbnailFetchResponse::Pending {
                retry_after: Duration::from_secs(3),
            }
        );

        let (addr3, _) = spawn_raw_http_server(
            "503 Service Unavailable",
            vec![("Retry-After", "2")],
            br#"{"code":"thumbnail_busy"}"#.to_vec(),
        )
        .await;
        let client3 = DriveHttpClient::new(DriveClientConfig::new(
            InstanceUrl::parse(&format!("http://{addr3}")).unwrap(),
        ))
        .unwrap();
        assert_eq!(
            client3
                .fetch_item_thumbnail("tok", "itm_vid", false, None)
                .await
                .unwrap(),
            ThumbnailFetchResponse::Pending {
                retry_after: Duration::from_secs(2),
            }
        );

        for status in ["415 Unsupported Media Type", "413 Payload Too Large"] {
            let (addr_u, _) = spawn_raw_http_server(
                status,
                vec![("Content-Type", "application/problem+json")],
                br#"{"code":"thumbnail_unsupported"}"#.to_vec(),
            )
            .await;
            let client_u = DriveHttpClient::new(DriveClientConfig::new(
                InstanceUrl::parse(&format!("http://{addr_u}")).unwrap(),
            ))
            .unwrap();
            assert_eq!(
                client_u
                    .fetch_item_thumbnail("tok", "itm_bin", false, None)
                    .await
                    .unwrap(),
                ThumbnailFetchResponse::Unsupported
            );
        }

        let (addr4, _) = spawn_raw_http_server(
            "412 Precondition Failed",
            vec![("Content-Type", "application/problem+json")],
            br#"{"code":"version_conflict","detail":"newer version"}"#.to_vec(),
        )
        .await;
        let client4 = DriveHttpClient::new(DriveClientConfig::new(
            InstanceUrl::parse(&format!("http://{addr4}")).unwrap(),
        ))
        .unwrap();
        let err4 = client4
            .fetch_item_thumbnail("tok", "itm_img", false, Some("stale"))
            .await
            .expect_err("412 must map to PreconditionFailed");
        assert!(matches!(err4, DriveError::PreconditionFailed { .. }));

        let (addr5, _) = spawn_raw_http_server(
            "404 Not Found",
            vec![("Content-Type", "application/problem+json")],
            br#"{"code":"not_found","detail":"missing"}"#.to_vec(),
        )
        .await;
        let client5 = DriveHttpClient::new(DriveClientConfig::new(
            InstanceUrl::parse(&format!("http://{addr5}")).unwrap(),
        ))
        .unwrap();
        let err5 = client5
            .fetch_item_thumbnail("tok", "itm_missing", false, None)
            .await
            .expect_err("404 not_found must map to ItemNotFound");
        assert!(matches!(err5, DriveError::ItemNotFound { .. }));

        // Oversized thumbnail Content-Length must be rejected before buffering into memory.
        let (addr6, _) = spawn_raw_http_server(
            "200 OK",
            vec![("Content-Type", "image/png")],
            vec![0u8; MAX_THUMBNAIL_RESPONSE_BYTES + 1],
        )
        .await;
        let client6 = DriveHttpClient::new(DriveClientConfig::new(
            InstanceUrl::parse(&format!("http://{addr6}")).unwrap(),
        ))
        .unwrap();
        let err6 = client6
            .fetch_item_thumbnail("tok", "itm_huge", false, None)
            .await
            .expect_err("oversized thumbnail response must fail");
        assert!(matches!(err6, DriveError::InvalidResponse(_)));
    }

    #[test]
    fn capabilities_response_deserializes_optional_user_id() {
        let with_uid: CapabilitiesResponse = serde_json::from_str(
            r#"{"user_id":"usr_alice_123","capabilities":["drive_oauth"],"features":{},"drive":{},"limits":{}}"#,
        )
        .unwrap();
        assert_eq!(with_uid.user_id.as_deref(), Some("usr_alice_123"));
        assert!(with_uid.has_capability("drive_oauth"));

        let legacy: CapabilitiesResponse = serde_json::from_str(
            r#"{"capabilities":["drive_oauth"],"features":{},"drive":{},"limits":{}}"#,
        )
        .unwrap();
        assert_eq!(legacy.user_id, None);
        assert!(legacy.has_capability("drive_oauth"));
    }
}

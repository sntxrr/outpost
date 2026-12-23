//! Protocol-aware Outpost Drive HTTP client (`X-Outpost-Drive-Protocol`,
//! `426 app_too_old`, and `warn_drive_protocol_revision` handling).

use std::time::Duration;

use reqwest::header::{HeaderMap, HeaderName, HeaderValue, ACCEPT, AUTHORIZATION};
use reqwest::{Client, Method, RequestBuilder, Response, StatusCode};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::config::{DeviceMetadata, DriveClientConfig, InstanceUrl};
use crate::error::{DriveError, Result};
use crate::protocol::{ProtocolCompatibility, CODE_APP_TOO_OLD, HEADER_DRIVE_PROTOCOL};
use crate::tls::build_tls_client_config;

const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(60);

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
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CapabilitiesResponse {
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub features: serde_json::Value,
    #[serde(default)]
    pub drive: serde_json::Value,
    #[serde(default)]
    pub limits: serde_json::Value,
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
}

/// HTTP client for talking to one Outpost `Instance`.
///
/// Always verifies TLS against the OS root store (`rustls-platform-verifier`) plus
/// any configured per-Instance PEM CA pin, always sends `X-Outpost-Drive-Protocol`,
/// and surfaces `426 app_too_old` cleanly without modifying local credentials or data.
#[derive(Clone)]
pub struct DriveHttpClient {
    http: Client,
    instance_url: InstanceUrl,
    protocol_revision: u32,
    device: DeviceMetadata,
}

impl DriveHttpClient {
    /// Builds a new `DriveHttpClient` from `config`.
    pub fn new(config: DriveClientConfig) -> Result<Self> {
        let tls_config = build_tls_client_config(config.ca_cert_path.as_deref())?;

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

        let mut builder = Client::builder()
            .use_preconfigured_tls(tls_config)
            .default_headers(default_headers)
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(DEFAULT_CONNECT_TIMEOUT)
            .timeout(DEFAULT_REQUEST_TIMEOUT)
            .user_agent(format!(
                "OutpostDrive/{} ({})",
                config.device.app_version, config.device.device_platform
            ));

        // Never route same-machine loopback http:// traffic through ambient HTTP_PROXY
        // environment variables, which could leak plaintext tokens to another host.
        if config.instance_url.is_loopback_http() {
            builder = builder.no_proxy();
        }

        let http = builder.build()?;

        Ok(Self {
            http,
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

async fn decode_json_response<T: DeserializeOwned>(resp: Response, is_oauth: bool) -> Result<T> {
    let status = resp.status();
    let resp = ensure_success_status(resp, is_oauth).await?;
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

async fn ensure_success_status(resp: Response, is_oauth: bool) -> Result<Response> {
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

    if is_oauth {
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
}

//! OAuth 2.0 Authorization Code + PKCE (`S256`) loopback authentication,
//! `--no-browser` URL printing for headless SSH, token refresh (with `attempt_id`),
//! and token revocation (ADR-0039).

use std::collections::HashMap;
use std::io::Write;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use url::Url;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::config::InstanceUrl;
use crate::error::{DriveError, Result};
use crate::http::DriveHttpClient;
use crate::keystore::{SecretString, StoredCredentials};
use crate::protocol::{
    CODE_APP_TOO_OLD, DEFAULT_DRIVE_SCOPES, OAUTH_CLIENT_ID, PARAM_DRIVE_PROTOCOL,
};

const OAUTH_AUTHORIZE_PATH: &str = "/api/v1/oauth/authorize";
const OAUTH_TOKEN_PATH: &str = "/api/v1/oauth/token";
const OAUTH_REVOKE_PATH: &str = "/api/v1/oauth/revoke";
const CALLBACK_PATH: &str = "/oauth/callback";
const MAX_CALLBACK_HTTP_BYTES: usize = 8192;

/// RFC 7636 PKCE (`S256`) verifier + challenge pair.
#[derive(Clone)]
pub struct PkcePair {
    verifier: Zeroizing<String>,
    challenge: String,
}

impl PkcePair {
    /// Generates a cryptographically random 256-bit PKCE verifier and its `S256` challenge.
    pub fn generate() -> Self {
        let mut raw = [0u8; 32];
        OsRng.fill_bytes(&mut raw);
        let verifier = URL_SAFE_NO_PAD.encode(raw);
        Self::from_verifier(verifier)
    }

    /// Computes the `S256` challenge from an existing verifier (useful for RFC 7636 vector tests).
    pub fn from_verifier(verifier: impl Into<String>) -> Self {
        let verifier = Zeroizing::new(verifier.into());
        let digest = Sha256::digest(verifier.as_bytes());
        let challenge = URL_SAFE_NO_PAD.encode(digest);
        Self {
            verifier,
            challenge,
        }
    }

    /// Returns the raw PKCE `code_verifier`.
    pub fn verifier(&self) -> &str {
        self.verifier.as_str()
    }

    /// Returns the `S256` `code_challenge`.
    pub fn challenge(&self) -> &str {
        &self.challenge
    }
}

/// Loopback IP family used for RFC 8252 OAuth redirects.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum LoopbackFamily {
    #[default]
    Ipv4,
    Ipv6,
}

/// Controls whether `login` attempts to launch the local desktop browser or prints
/// the authorization URL for headless SSH sessions (`--no-browser`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum LoginMode {
    /// Launch the user's browser and wait on the loopback callback listener.
    #[default]
    Browser,
    /// Never launch a browser; print the sign-in URL for headless SSH sessions.
    NoBrowser,
}

/// Options for starting an OAuth 2.0 PKCE browser sign-in.
#[derive(Debug, Clone)]
pub struct LoginOptions {
    pub scopes: String,
    pub loopback: LoopbackFamily,
    pub mode: LoginMode,
}

impl Default for LoginOptions {
    fn default() -> Self {
        Self {
            scopes: DEFAULT_DRIVE_SCOPES.to_string(),
            loopback: LoopbackFamily::Ipv4,
            mode: LoginMode::Browser,
        }
    }
}

/// Abstraction for launching the system browser during `LoginMode::Browser`.
pub trait BrowserOpener: Send + Sync {
    fn open_url(&self, url: &str) -> Result<()>;
}

/// Default OS browser launcher (`xdg-open` on Linux, `open` on macOS, `cmd /C start` on Windows).
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemBrowserOpener;

impl BrowserOpener for SystemBrowserOpener {
    fn open_url(&self, url: &str) -> Result<()> {
        let mut cmd = if cfg!(target_os = "macos") {
            let mut c = std::process::Command::new("open");
            c.arg(url);
            c
        } else if cfg!(target_os = "windows") {
            let mut c = std::process::Command::new("cmd");
            c.args(["/C", "start", "", url]);
            c
        } else {
            let mut c = std::process::Command::new("xdg-open");
            c.arg(url);
            c
        };
        cmd.stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|e| DriveError::OAuthCallback(format!("failed to launch browser: {e}")))?;
        Ok(())
    }
}

/// OAuth token payload returned by `POST /api/v1/oauth/token`.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OAuthTokenResponse {
    pub access_token: SecretString,
    pub token_type: String,
    pub expires_in: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_token: Option<SecretString>,
    pub scope: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub family_id: Option<String>,
}

impl std::fmt::Debug for OAuthTokenResponse {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OAuthTokenResponse")
            .field("access_token", &self.access_token)
            .field("token_type", &self.token_type)
            .field("expires_in", &self.expires_in)
            .field("refresh_token", &self.refresh_token)
            .field("scope", &self.scope)
            .field("family_id", &self.family_id)
            .finish()
    }
}

impl OAuthTokenResponse {
    /// Converts a token exchange response into `StoredCredentials` keyed by
    /// `(instance_url, user_id)`.
    pub fn into_stored_credentials(
        self,
        instance_url: InstanceUrl,
        user_id: impl Into<String>,
    ) -> StoredCredentials {
        let now_unix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        StoredCredentials {
            instance_url,
            user_id: user_id.into(),
            family_id: self.family_id,
            access_token: self.access_token,
            refresh_token: self.refresh_token,
            scope: self.scope,
            expires_at_unix: now_unix.saturating_add(self.expires_in.max(0)),
        }
    }
}

/// Active loopback OAuth 2.0 PKCE login awaiting the browser redirect callback.
pub struct PendingLogin {
    listener: TcpListener,
    redirect_uri: String,
    authorization_url: String,
    state: String,
    pkce: PkcePair,
    client: DriveHttpClient,
}

impl PendingLogin {
    /// Starts the ephemeral loopback listener, constructs the PKCE `S256` authorization
    /// URL (including `drive_protocol_revision`), and either opens the browser or prints
    /// the URL to `output` when `options.mode == LoginMode::NoBrowser`.
    pub async fn start<W: Write>(
        client: DriveHttpClient,
        options: LoginOptions,
        browser_opener: &dyn BrowserOpener,
        mut output: W,
    ) -> Result<Self> {
        let bind_addr = match options.loopback {
            LoopbackFamily::Ipv4 => SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
            LoopbackFamily::Ipv6 => SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), 0),
        };
        let listener = TcpListener::bind(bind_addr).await.map_err(|e| {
            DriveError::OAuthCallback(format!("failed to bind loopback callback listener: {e}"))
        })?;
        let local_addr = listener.local_addr().map_err(|e| {
            DriveError::OAuthCallback(format!("failed to inspect loopback address: {e}"))
        })?;

        let redirect_uri = match local_addr.ip() {
            IpAddr::V4(ip) => format!("http://{ip}:{}{CALLBACK_PATH}", local_addr.port()),
            IpAddr::V6(ip) => format!("http://[{ip}]:{}{CALLBACK_PATH}", local_addr.port()),
        };

        let pkce = PkcePair::generate();
        let mut state_bytes = [0u8; 32];
        OsRng.fill_bytes(&mut state_bytes);
        let state = URL_SAFE_NO_PAD.encode(state_bytes);

        let authorization_url = build_authorize_url(
            client.instance_url(),
            &redirect_uri,
            &state,
            &pkce,
            &options.scopes,
            client.protocol_revision(),
            client.device(),
        )?;

        match options.mode {
            LoginMode::NoBrowser => {
                writeln!(
                    output,
                    "Open this URL in your browser to sign in to Outpost Drive:\n\n  {authorization_url}\n"
                )
                .map_err(|e| DriveError::OAuthCallback(format!("failed to write sign-in URL: {e}")))?;
                let _ = output.flush();
            }
            LoginMode::Browser => {
                if let Err(err) = browser_opener.open_url(&authorization_url) {
                    writeln!(
                        output,
                        "Could not open browser automatically ({err}). Open this URL manually:\n\n  {authorization_url}\n"
                    )
                    .map_err(|e| {
                        DriveError::OAuthCallback(format!("failed to write fallback URL: {e}"))
                    })?;
                    let _ = output.flush();
                }
            }
        }

        Ok(Self {
            listener,
            redirect_uri,
            authorization_url,
            state,
            pkce,
            client,
        })
    }

    /// Returns the full OAuth authorization URL to open in a browser.
    pub fn authorization_url(&self) -> &str {
        &self.authorization_url
    }

    /// Returns the bound RFC 8252 loopback redirect URI (`http://127.0.0.1:<port>/oauth/callback`
    /// or `http://[::1]:<port>/oauth/callback`).
    pub fn redirect_uri(&self) -> &str {
        &self.redirect_uri
    }

    /// Returns the expected CSRF `state` token.
    pub fn state(&self) -> &str {
        &self.state
    }

    /// Waits on the bound loopback socket for the browser redirect callback (up to `timeout`),
    /// validates `state` and `iss`, and exchanges the authorization code for tokens.
    pub async fn wait_and_exchange(self, timeout: Duration) -> Result<OAuthTokenResponse> {
        let code = tokio::time::timeout(timeout, self.accept_callback_code())
            .await
            .map_err(|_| {
                DriveError::OAuthCallback(
                    "timed out waiting for OAuth callback on loopback listener".to_string(),
                )
            })??;

        self.exchange_code(&code).await
    }

    /// Completes login using a callback URL copied from a browser in headless `--no-browser`
    /// sessions without SSH port forwarding, validating `state` and `iss` identically to
    /// the loopback listener.
    pub async fn complete_from_callback_url(
        self,
        callback_url: &str,
    ) -> Result<OAuthTokenResponse> {
        let parsed = Url::parse(callback_url.trim())
            .map_err(|e| DriveError::OAuthCallback(format!("invalid callback URL: {e}")))?;
        if parsed.path() != CALLBACK_PATH {
            return Err(DriveError::OAuthCallback(format!(
                "unexpected callback path {:?}; expected {CALLBACK_PATH:?}",
                parsed.path()
            )));
        }
        let params: HashMap<String, String> = parsed.query_pairs().into_owned().collect();
        let code = validate_callback_params(&params, &self.state, self.client.instance_url())?;
        self.exchange_code(&code).await
    }

    async fn accept_callback_code(&self) -> Result<String> {
        loop {
            let (mut stream, _) =
                self.listener.accept().await.map_err(|e| {
                    DriveError::OAuthCallback(format!("loopback accept failed: {e}"))
                })?;

            let mut buf = vec![0u8; MAX_CALLBACK_HTTP_BYTES];
            let mut total = 0usize;
            loop {
                let n = stream.read(&mut buf[total..]).await.map_err(|e| {
                    DriveError::OAuthCallback(format!("failed reading callback HTTP request: {e}"))
                })?;
                if n == 0 {
                    break;
                }
                total += n;
                if buf[..total].windows(4).any(|w| w == b"\r\n\r\n")
                    || total >= MAX_CALLBACK_HTTP_BYTES
                {
                    break;
                }
            }

            let req_text = String::from_utf8_lossy(&buf[..total]);
            let Some(request_line) = req_text.lines().next() else {
                let _ = write_http_html(
                    &mut stream,
                    "400 Bad Request",
                    "Invalid OAuth callback request.",
                )
                .await;
                continue;
            };
            let mut parts = request_line.split_whitespace();
            let method = parts.next().unwrap_or("");
            let target = parts.next().unwrap_or("");

            if method != "GET" {
                let _ =
                    write_http_html(&mut stream, "405 Method Not Allowed", "Method not allowed.")
                        .await;
                continue;
            }

            let Ok(parsed_target) = Url::parse(&format!("http://localhost{target}")) else {
                let _ = write_http_html(&mut stream, "400 Bad Request", "Malformed callback URL.")
                    .await;
                continue;
            };

            // Browsers commonly probe /favicon.ico; answer 404 and keep waiting.
            if parsed_target.path() != CALLBACK_PATH {
                let _ = write_http_html(&mut stream, "404 Not Found", "Not found.").await;
                continue;
            }

            let params: HashMap<String, String> =
                parsed_target.query_pairs().into_owned().collect();
            match validate_callback_params(&params, &self.state, self.client.instance_url()) {
                Ok(code) => {
                    let _ = write_http_html(
                        &mut stream,
                        "200 OK",
                        "Signed in to Outpost Drive. You may close this browser tab.",
                    )
                    .await;
                    return Ok(code);
                }
                Err(err) => {
                    let _ = write_http_html(
                        &mut stream,
                        "400 Bad Request",
                        "Outpost Drive sign-in could not be completed. Return to your terminal for details.",
                    )
                    .await;
                    return Err(err);
                }
            }
        }
    }

    async fn exchange_code(&self, code: &str) -> Result<OAuthTokenResponse> {
        let mut form = vec![
            ("grant_type".to_string(), "authorization_code".to_string()),
            ("client_id".to_string(), OAUTH_CLIENT_ID.to_string()),
            ("redirect_uri".to_string(), self.redirect_uri.clone()),
            ("code".to_string(), code.to_string()),
            (
                "code_verifier".to_string(),
                self.pkce.verifier().to_string(),
            ),
            (
                PARAM_DRIVE_PROTOCOL.to_string(),
                self.client.protocol_revision().to_string(),
            ),
        ];
        append_device_metadata(&mut form, self.client.device());

        self.client
            .post_oauth_form_json(OAUTH_TOKEN_PATH, &form)
            .await
    }
}

/// Refreshes an Outpost Drive OAuth token pair using a stable `attempt_id` (UUID v4
/// generated when `attempt_id` is `None`) to honor Outpost's 72-hour retry grace window.
pub async fn refresh_tokens(
    client: &DriveHttpClient,
    refresh_token: &str,
    attempt_id: Option<&str>,
) -> Result<OAuthTokenResponse> {
    let attempt = match attempt_id {
        Some(id) if !id.trim().is_empty() => id.to_string(),
        _ => Uuid::new_v4().to_string(),
    };
    let mut form = vec![
        ("grant_type".to_string(), "refresh_token".to_string()),
        ("client_id".to_string(), OAUTH_CLIENT_ID.to_string()),
        ("refresh_token".to_string(), refresh_token.to_string()),
        ("attempt_id".to_string(), attempt),
        (
            PARAM_DRIVE_PROTOCOL.to_string(),
            client.protocol_revision().to_string(),
        ),
    ];
    append_device_metadata(&mut form, client.device());

    client.post_oauth_form_json(OAUTH_TOKEN_PATH, &form).await
}

/// Revokes an Outpost Drive OAuth token family via `POST /api/v1/oauth/revoke`.
pub async fn revoke_token(client: &DriveHttpClient, token: &str) -> Result<()> {
    let form = vec![
        ("client_id".to_string(), OAUTH_CLIENT_ID.to_string()),
        ("token".to_string(), token.to_string()),
    ];
    client.post_oauth_form_empty(OAUTH_REVOKE_PATH, &form).await
}

/// Constructs the Outpost Drive OAuth 2.0 PKCE (`S256`) authorization URL.
pub fn build_authorize_url(
    instance_url: &InstanceUrl,
    redirect_uri: &str,
    state: &str,
    pkce: &PkcePair,
    scopes: &str,
    protocol_revision: u32,
    device: &crate::config::DeviceMetadata,
) -> Result<String> {
    let mut url = Url::parse(&instance_url.endpoint(OAUTH_AUTHORIZE_PATH)).map_err(|e| {
        DriveError::InvalidInstanceUrl(format!("failed to construct authorize URL: {e}"))
    })?;
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("client_id", OAUTH_CLIENT_ID);
        q.append_pair("response_type", "code");
        q.append_pair("redirect_uri", redirect_uri);
        q.append_pair("state", state);
        q.append_pair("code_challenge", pkce.challenge());
        q.append_pair("code_challenge_method", "S256");
        if !scopes.trim().is_empty() {
            q.append_pair("scope", scopes.trim());
        }
        q.append_pair(PARAM_DRIVE_PROTOCOL, &protocol_revision.to_string());
        if !device.device_name.trim().is_empty() {
            q.append_pair("device_name", device.device_name.trim());
        }
        if !device.device_platform.trim().is_empty() {
            q.append_pair("device_platform", device.device_platform.trim());
        }
        if !device.app_version.trim().is_empty() {
            q.append_pair("app_version", device.app_version.trim());
        }
    }
    Ok(url.into())
}

fn append_device_metadata(
    form: &mut Vec<(String, String)>,
    device: &crate::config::DeviceMetadata,
) {
    if !device.device_name.trim().is_empty() {
        form.push((
            "device_name".to_string(),
            device.device_name.trim().to_string(),
        ));
    }
    if !device.device_platform.trim().is_empty() {
        form.push((
            "device_platform".to_string(),
            device.device_platform.trim().to_string(),
        ));
    }
    if !device.app_version.trim().is_empty() {
        form.push((
            "app_version".to_string(),
            device.app_version.trim().to_string(),
        ));
    }
}

fn validate_callback_params(
    params: &HashMap<String, String>,
    expected_state: &str,
    expected_issuer: &InstanceUrl,
) -> Result<String> {
    let received_state = params.get("state").map(String::as_str).unwrap_or("");
    if received_state
        .as_bytes()
        .ct_eq(expected_state.as_bytes())
        .unwrap_u8()
        != 1
    {
        return Err(DriveError::OAuthStateMismatch);
    }

    if let Some(iss) = params.get("iss") {
        let normalized_iss = iss.trim().trim_end_matches('/');
        if normalized_iss != expected_issuer.as_str() {
            return Err(DriveError::OAuthIssuerMismatch {
                expected: expected_issuer.as_str().to_string(),
                actual: iss.clone(),
            });
        }
    }

    if let Some(err_code) = params.get("error") {
        let description = params.get("error_description").cloned().unwrap_or_default();
        if err_code == CODE_APP_TOO_OLD {
            let min_revision = params
                .get("min_drive_protocol_revision")
                .and_then(|s| s.parse::<u32>().ok())
                .unwrap_or(0);
            return Err(DriveError::ProtocolTooOld {
                min_revision,
                message: description,
            });
        }
        if err_code == "access_denied" {
            return Err(DriveError::OAuthDenied);
        }
        return Err(DriveError::OAuthError {
            error: err_code.clone(),
            description,
        });
    }

    let code = params
        .get("code")
        .filter(|c| !c.trim().is_empty())
        .ok_or_else(|| {
            DriveError::OAuthCallback(
                "OAuth callback did not include an authorization code".to_string(),
            )
        })?;
    Ok(code.clone())
}

async fn write_http_html(
    stream: &mut tokio::net::TcpStream,
    status: &str,
    body_text: &str,
) -> std::io::Result<()> {
    let html = format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Outpost Drive</title></head><body><p>{body_text}</p></body></html>"
    );
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{html}",
        html.len()
    );
    stream.write_all(resp.as_bytes()).await?;
    stream.shutdown().await
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use crate::config::DriveClientConfig;
    use std::sync::{Arc, Mutex};

    #[derive(Default)]
    struct RecordingBrowserOpener {
        opened: Arc<Mutex<Vec<String>>>,
    }

    impl BrowserOpener for RecordingBrowserOpener {
        fn open_url(&self, url: &str) -> Result<()> {
            self.opened.lock().unwrap().push(url.to_string());
            Ok(())
        }
    }

    #[test]
    fn pkce_s256_matches_rfc7636_appendix_b_vector() {
        // RFC 7636 Appendix B test vector.
        let pkce = PkcePair::from_verifier("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk");
        assert_eq!(
            pkce.challenge(),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );

        let generated = PkcePair::generate();
        assert_eq!(generated.verifier().len(), 43);
        assert_eq!(generated.challenge().len(), 43);
    }

    #[tokio::test]
    async fn no_browser_mode_prints_url_without_launching_browser_and_includes_protocol_revision() {
        let url = InstanceUrl::parse("https://cloud.example.test").unwrap();
        let client = DriveHttpClient::new(DriveClientConfig::new(url)).unwrap();
        let opener = RecordingBrowserOpener::default();
        let mut output = Vec::new();

        let pending = PendingLogin::start(
            client,
            LoginOptions {
                mode: LoginMode::NoBrowser,
                ..LoginOptions::default()
            },
            &opener,
            &mut output,
        )
        .await
        .unwrap();

        assert!(
            opener.opened.lock().unwrap().is_empty(),
            "--no-browser must not invoke BrowserOpener"
        );
        let printed = String::from_utf8(output).unwrap();
        assert!(printed.contains(pending.authorization_url()));

        let parsed = Url::parse(pending.authorization_url()).unwrap();
        let q: HashMap<String, String> = parsed.query_pairs().into_owned().collect();
        assert_eq!(
            q.get("client_id").map(String::as_str),
            Some("outpost-drive")
        );
        assert_eq!(
            q.get("code_challenge_method").map(String::as_str),
            Some("S256")
        );
        assert_eq!(
            q.get("drive_protocol_revision").map(String::as_str),
            Some("1")
        );
        assert!(q
            .get("redirect_uri")
            .unwrap()
            .starts_with("http://127.0.0.1:"));
        assert!(q.get("redirect_uri").unwrap().ends_with("/oauth/callback"));
    }

    #[tokio::test]
    async fn callback_validates_state_issuer_and_app_too_old() {
        let url = InstanceUrl::parse("https://cloud.example.test").unwrap();
        let client = DriveHttpClient::new(DriveClientConfig::new(url.clone())).unwrap();
        let opener = RecordingBrowserOpener::default();

        // 1. State mismatch rejected cleanly.
        let pending = PendingLogin::start(
            client.clone(),
            LoginOptions {
                mode: LoginMode::NoBrowser,
                ..LoginOptions::default()
            },
            &opener,
            std::io::sink(),
        )
        .await
        .unwrap();
        let err = pending
            .complete_from_callback_url(
                "http://127.0.0.1:12345/oauth/callback?code=abc&state=wrong&iss=https://cloud.example.test",
            )
            .await
            .expect_err("state mismatch must fail");
        assert!(matches!(err, DriveError::OAuthStateMismatch));

        // 2. Issuer mismatch rejected cleanly (RFC 9207).
        let pending = PendingLogin::start(
            client.clone(),
            LoginOptions {
                mode: LoginMode::NoBrowser,
                ..LoginOptions::default()
            },
            &opener,
            std::io::sink(),
        )
        .await
        .unwrap();
        let state = pending.state().to_string();
        let err = pending
            .complete_from_callback_url(&format!(
                "http://127.0.0.1:12345/oauth/callback?code=abc&state={state}&iss=https://evil.example.test"
            ))
            .await
            .expect_err("issuer mismatch must fail");
        assert!(matches!(err, DriveError::OAuthIssuerMismatch { .. }));

        // 3. app_too_old callback maps to DriveError::ProtocolTooOld.
        let pending = PendingLogin::start(
            client,
            LoginOptions {
                mode: LoginMode::NoBrowser,
                ..LoginOptions::default()
            },
            &opener,
            std::io::sink(),
        )
        .await
        .unwrap();
        let state = pending.state().to_string();
        let err = pending
            .complete_from_callback_url(&format!(
                "http://127.0.0.1:12345/oauth/callback?error=app_too_old&min_drive_protocol_revision=4&error_description=please+update&state={state}&iss={}",
                url.as_str()
            ))
            .await
            .expect_err("app_too_old must fail with ProtocolTooOld");
        assert!(matches!(
            err,
            DriveError::ProtocolTooOld {
                min_revision: 4,
                ..
            }
        ));
    }

    #[tokio::test]
    async fn browser_mode_opens_url_and_falls_back_to_printing_on_opener_error() {
        struct FailingBrowserOpener;
        impl BrowserOpener for FailingBrowserOpener {
            fn open_url(&self, _url: &str) -> Result<()> {
                Err(DriveError::OAuthCallback("no display".to_string()))
            }
        }

        let url = InstanceUrl::parse("https://cloud.example.test").unwrap();
        let client = DriveHttpClient::new(DriveClientConfig::new(url)).unwrap();

        let opener = RecordingBrowserOpener::default();
        let mut out = Vec::new();
        let pending = PendingLogin::start(
            client.clone(),
            LoginOptions {
                mode: LoginMode::Browser,
                ..LoginOptions::default()
            },
            &opener,
            &mut out,
        )
        .await
        .unwrap();
        assert_eq!(
            opener.opened.lock().unwrap().as_slice(),
            &[pending.authorization_url().to_string()]
        );

        let mut fallback_out = Vec::new();
        let pending2 = PendingLogin::start(
            client,
            LoginOptions {
                mode: LoginMode::Browser,
                ..LoginOptions::default()
            },
            &FailingBrowserOpener,
            &mut fallback_out,
        )
        .await
        .unwrap();
        let printed = String::from_utf8(fallback_out).unwrap();
        assert!(printed.contains(pending2.authorization_url()));
    }

    #[tokio::test]
    async fn loopback_listener_ignores_favicon_and_accepts_callback() {
        let url = InstanceUrl::parse("https://cloud.example.test").unwrap();
        let client = DriveHttpClient::new(DriveClientConfig::new(url)).unwrap();
        let opener = RecordingBrowserOpener::default();

        let pending = PendingLogin::start(
            client,
            LoginOptions {
                mode: LoginMode::NoBrowser,
                loopback: LoopbackFamily::Ipv4,
                ..LoginOptions::default()
            },
            &opener,
            std::io::sink(),
        )
        .await
        .unwrap();

        let redirect_uri = pending.redirect_uri().to_string();
        let state = pending.state().to_string();
        let base_cb = redirect_uri.trim_end_matches("/oauth/callback").to_string();

        let probe_task = tokio::spawn(async move {
            let http = reqwest::Client::new();
            let fav = http
                .get(format!("{base_cb}/favicon.ico"))
                .send()
                .await
                .unwrap();
            assert_eq!(fav.status(), reqwest::StatusCode::NOT_FOUND);

            let cb = http
                .get(format!("{redirect_uri}?error=access_denied&state={state}"))
                .send()
                .await
                .unwrap();
            assert_eq!(cb.status(), reqwest::StatusCode::BAD_REQUEST);
        });

        let err = pending
            .wait_and_exchange(Duration::from_secs(5))
            .await
            .expect_err("access_denied callback must fail with OAuthDenied");
        probe_task.await.unwrap();
        assert!(matches!(err, DriveError::OAuthDenied));
    }
}

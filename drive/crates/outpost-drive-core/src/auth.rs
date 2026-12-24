//! OAuth 2.0 Authorization Code + PKCE (`S256`) loopback authentication,
//! `--no-browser` URL printing for headless SSH, durable `attempt_id` token refresh
//! (72-hour retry grace window), and token revocation (ADR-0039).

use std::collections::HashMap;
use std::io::Write;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use url::Url;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::config::{AccountKey, InstanceUrl};
use crate::error::{DriveError, Result};
use crate::http::DriveHttpClient;
use crate::keystore::{CredentialStore, SecretString, StoredCredentials};
use crate::protocol::{
    CODE_APP_TOO_OLD, DEFAULT_DRIVE_SCOPES, OAUTH_CLIENT_ID, PARAM_DRIVE_PROTOCOL,
};

const OAUTH_AUTHORIZE_PATH: &str = "/api/v1/oauth/authorize";
const OAUTH_TOKEN_PATH: &str = "/api/v1/oauth/token";
const OAUTH_REVOKE_PATH: &str = "/api/v1/oauth/revoke";
const CALLBACK_PATH: &str = "/oauth/callback";
const MAX_CALLBACK_HTTP_BYTES: usize = 8192;
const PER_CONNECTION_READ_TIMEOUT: Duration = Duration::from_secs(5);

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
    /// Print the sign-in URL and launch the user's desktop browser.
    #[default]
    Browser,
    /// Never launch a browser; print the sign-in URL and SSH instructions.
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

/// Default OS browser launcher (`xdg-open` on Linux, `open` on macOS,
/// `rundll32 url.dll,FileProtocolHandler` on Windows — never via `cmd /C`).
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemBrowserOpener;

impl BrowserOpener for SystemBrowserOpener {
    fn open_url(&self, url: &str) -> Result<()> {
        let mut cmd = if cfg!(target_os = "macos") {
            let mut c = std::process::Command::new("open");
            c.arg(url);
            c
        } else if cfg!(target_os = "windows") {
            let mut c = std::process::Command::new("rundll32");
            c.args(["url.dll,FileProtocolHandler", url]);
            c
        } else {
            let mut c = std::process::Command::new("xdg-open");
            c.arg(url);
            c
        };
        let mut child = cmd
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|e| DriveError::OAuthCallback(format!("failed to launch browser: {e}")))?;

        // Reap the spawned launcher process on a background thread so we neither
        // leak zombie processes nor block when a launcher stays attached to the browser.
        let _ = std::thread::Builder::new()
            .name("outpost-browser-reaper".to_string())
            .spawn(move || {
                let _ = child.wait();
            });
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
            pending_refresh_attempt_id: None,
        }
    }
}

/// Active loopback OAuth 2.0 PKCE login awaiting the browser redirect callback.
pub struct PendingLogin {
    listener: TcpListener,
    local_port: u16,
    redirect_uri: String,
    authorization_url: String,
    state: String,
    pkce: PkcePair,
    client: DriveHttpClient,
}

impl PendingLogin {
    /// Starts the ephemeral loopback listener, constructs the PKCE `S256` authorization
    /// URL (including `drive_protocol_revision`), prints the URL to `output`, and opens
    /// the browser when `options.mode == LoginMode::Browser`.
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
        let local_port = local_addr.port();

        let redirect_uri = match local_addr.ip() {
            IpAddr::V4(ip) => format!("http://{ip}:{local_port}{CALLBACK_PATH}"),
            IpAddr::V6(ip) => format!("http://[{ip}]:{local_port}{CALLBACK_PATH}"),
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
                    "Open this URL in your browser to sign in to Outpost Drive:\n\n  {authorization_url}\n\n\
                     If you are signing in over SSH, either forward the callback port (ssh -L {local_port}:127.0.0.1:{local_port} <host>) \
                     or copy the final redirect URL from your browser and paste it when prompted."
                )
                .map_err(|e| {
                    DriveError::OAuthCallback(format!("failed to write sign-in URL: {e}"))
                })?;
                let _ = output.flush();
            }
            LoginMode::Browser => {
                // Always print the URL before launching the browser so a silent
                // launcher failure (e.g. xdg-open exiting non-zero) never leaves
                // the user staring at an empty terminal.
                writeln!(
                    output,
                    "Opening your browser to sign in to Outpost Drive. If it does not open automatically, visit:\n\n  {authorization_url}\n"
                )
                .map_err(|e| {
                    DriveError::OAuthCallback(format!("failed to write sign-in URL: {e}"))
                })?;
                let _ = output.flush();

                if let Err(err) = browser_opener.open_url(&authorization_url) {
                    writeln!(
                        output,
                        "Could not open browser automatically ({err}); use the URL above to continue."
                    )
                    .map_err(|e| {
                        DriveError::OAuthCallback(format!("failed to write fallback note: {e}"))
                    })?;
                    let _ = output.flush();
                }
            }
        }

        Ok(Self {
            listener,
            local_port,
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

    /// Returns the ephemeral loopback TCP port bound for `/oauth/callback`.
    pub fn loopback_port(&self) -> u16 {
        self.local_port
    }

    /// Returns the expected CSRF `state` token.
    pub fn state(&self) -> &str {
        &self.state
    }

    /// Waits on the bound loopback socket for the browser redirect callback and exchanges
    /// the authorization code for tokens, bounding the entire flow (wait + token exchange)
    /// by `timeout`.
    ///
    /// Borrows `&self` so callers (e.g. a CLI) can race the loopback listener against
    /// manual callback URL paste without consuming the login on a bad paste.
    pub async fn wait_and_exchange(&self, timeout: Duration) -> Result<OAuthTokenResponse> {
        tokio::time::timeout(timeout, async {
            let code = self.accept_callback_code().await?;
            self.exchange_code(&code).await
        })
        .await
        .map_err(|_| {
            DriveError::OAuthCallback(
                "timed out waiting for OAuth callback and token exchange".to_string(),
            )
        })?
    }

    /// Completes login using a callback URL copied from a browser in headless `--no-browser`
    /// sessions without SSH port forwarding, validating `state` and `iss` identically to
    /// the loopback listener.
    pub async fn complete_from_callback_url(
        &self,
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
        let (tx, mut rx) = mpsc::channel::<Result<String>>(4);

        loop {
            tokio::select! {
                Some(result) = rx.recv() => {
                    return result;
                }
                accept_res = self.listener.accept() => {
                    let Ok((stream, _)) = accept_res else {
                        continue;
                    };
                    let expected_state = self.state.clone();
                    let expected_issuer = self.client.instance_url().clone();
                    let tx_conn = tx.clone();
                    // Handle each incoming socket in its own task with a bounded read
                    // timeout so idle browser preconnects, broken sockets, or rogue
                    // local requests with wrong state/issuer can never block or cancel login.
                    tokio::spawn(async move {
                        handle_callback_connection(stream, expected_state, expected_issuer, tx_conn).await;
                    });
                }
            }
        }
    }

    async fn exchange_code(&self, code: &str) -> Result<OAuthTokenResponse> {
        let verifier = Zeroizing::new(self.pkce.verifier().to_string());
        let mut form = vec![
            ("grant_type".to_string(), "authorization_code".to_string()),
            ("client_id".to_string(), OAUTH_CLIENT_ID.to_string()),
            ("redirect_uri".to_string(), self.redirect_uri.clone()),
            ("code".to_string(), code.to_string()),
            ("code_verifier".to_string(), verifier.as_str().to_string()),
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

async fn handle_callback_connection(
    mut stream: TcpStream,
    expected_state: String,
    expected_issuer: InstanceUrl,
    tx: mpsc::Sender<Result<String>>,
) {
    let mut buf = vec![0u8; MAX_CALLBACK_HTTP_BYTES];
    let mut total = 0usize;

    let read_res = tokio::time::timeout(PER_CONNECTION_READ_TIMEOUT, async {
        loop {
            let n = stream.read(&mut buf[total..]).await?;
            if n == 0 {
                break;
            }
            total += n;
            if buf[..total].windows(4).any(|w| w == b"\r\n\r\n") || total >= MAX_CALLBACK_HTTP_BYTES
            {
                break;
            }
        }
        std::io::Result::Ok(())
    })
    .await;

    if read_res.is_err() || matches!(read_res, Ok(Err(_))) || total == 0 {
        return;
    }

    let req_text = String::from_utf8_lossy(&buf[..total]);
    let Some(request_line) = req_text.lines().next() else {
        let _ = write_http_html(
            &mut stream,
            "400 Bad Request",
            "Invalid OAuth callback request.",
        )
        .await;
        return;
    };

    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("");

    if method != "GET" {
        let _ = write_http_html(&mut stream, "405 Method Not Allowed", "Method not allowed.").await;
        return;
    }

    let Ok(parsed_target) = Url::parse(&format!("http://localhost{target}")) else {
        let _ = write_http_html(&mut stream, "400 Bad Request", "Malformed callback URL.").await;
        return;
    };

    if parsed_target.path() != CALLBACK_PATH {
        let _ = write_http_html(&mut stream, "404 Not Found", "Not found.").await;
        return;
    }

    let params: HashMap<String, String> = parsed_target.query_pairs().into_owned().collect();
    match validate_callback_params(&params, &expected_state, &expected_issuer) {
        Ok(code) => {
            let _ = write_http_html(
                &mut stream,
                "200 OK",
                "Authorization received. Return to Outpost Drive to finish signing in. You may close this browser tab.",
            )
            .await;
            let _ = tx.send(Ok(code)).await;
        }
        // A wrong state or issuer could come from a stale tab or another local process:
        // answer 400 and keep the listener open for the legitimate callback.
        Err(DriveError::OAuthStateMismatch | DriveError::OAuthIssuerMismatch { .. }) => {
            let _ = write_http_html(
                &mut stream,
                "400 Bad Request",
                "Invalid sign-in state. Please complete sign-in from the active browser tab.",
            )
            .await;
        }
        Err(err) => {
            let _ = write_http_html(
                &mut stream,
                "400 Bad Request",
                "Outpost Drive sign-in could not be completed. Return to your terminal for details.",
            )
            .await;
            let _ = tx.send(Err(err)).await;
        }
    }
}

/// Refreshes an Outpost Drive OAuth token pair using a caller-supplied `attempt_id`.
///
/// Callers MUST persist `attempt_id` in durable storage *before* invoking this
/// function and reuse the same `attempt_id` on retry so a lost response stays
/// inside Outpost's 72-hour retry grace window without triggering refresh-token
/// reuse revocation (see [`refresh_and_persist`]).
pub async fn refresh_tokens(
    client: &DriveHttpClient,
    refresh_token: &str,
    attempt_id: &str,
) -> Result<OAuthTokenResponse> {
    let trimmed_attempt = attempt_id.trim();
    if trimmed_attempt.is_empty() {
        return Err(DriveError::InvalidConfig(
            "attempt_id must not be empty on refresh grants (ADR-0039)".to_string(),
        ));
    }

    let refresh_copy = Zeroizing::new(refresh_token.to_string());
    let mut form = vec![
        ("grant_type".to_string(), "refresh_token".to_string()),
        ("client_id".to_string(), OAUTH_CLIENT_ID.to_string()),
        (
            "refresh_token".to_string(),
            refresh_copy.as_str().to_string(),
        ),
        ("attempt_id".to_string(), trimmed_attempt.to_string()),
        (
            PARAM_DRIVE_PROTOCOL.to_string(),
            client.protocol_revision().to_string(),
        ),
    ];
    append_device_metadata(&mut form, client.device());

    client.post_oauth_form_json(OAUTH_TOKEN_PATH, &form).await
}

/// Returns the per-account async mutex serializing all refresh grants for `key`
/// within this process so normal token renewal and revocation verification can never
/// race with distinct `attempt_id` values and trigger refresh-token reuse revocation.
pub(crate) fn account_refresh_lock(key: &AccountKey) -> Arc<tokio::sync::Mutex<()>> {
    static LOCKS: OnceLock<StdMutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
        OnceLock::new();
    let map = LOCKS.get_or_init(|| StdMutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    Arc::clone(
        guard
            .entry(key.storage_id())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
    )
}

/// Durably refreshes the stored credentials for `key` (serialized per account):
/// 1. Acquires the per-account refresh lock so concurrent refreshes or revocation
///    checks never send conflicting `attempt_id`s.
/// 2. Reuses `pending_refresh_attempt_id` if a previous attempt was interrupted, or
///    generates a fresh UUID v4 and persists it to `keystore` **before** sending
///    the refresh request.
/// 3. Calls [`refresh_tokens`] with that `attempt_id`.
/// 4. Saves the rotated token pair with `pending_refresh_attempt_id: None`.
///
/// On `426 app_too_old` or transient network errors, the existing credentials and
/// `pending_refresh_attempt_id` remain intact so a retry safely reuses the same ID.
pub async fn refresh_and_persist(
    client: &DriveHttpClient,
    keystore: &dyn CredentialStore,
    key: &AccountKey,
) -> Result<StoredCredentials> {
    let lock = account_refresh_lock(key);
    let _guard = lock.lock().await;
    refresh_and_persist_locked(client, keystore, key).await
}

pub(crate) async fn refresh_and_persist_locked(
    client: &DriveHttpClient,
    keystore: &dyn CredentialStore,
    key: &AccountKey,
) -> Result<StoredCredentials> {
    let mut creds = keystore.load(key)?.ok_or_else(|| {
        DriveError::KeystoreIo(format!("no stored credentials for {}", key.storage_id()))
    })?;
    let refresh_token = creds
        .refresh_token
        .as_ref()
        .filter(|t| !t.is_empty())
        .ok_or_else(|| {
            DriveError::InvalidConfig("stored credentials have no refresh_token".to_string())
        })?
        .expose_secret()
        .to_string();
    let refresh_token = Zeroizing::new(refresh_token);

    let attempt_id = match creds.pending_refresh_attempt_id.clone() {
        Some(existing) if !existing.trim().is_empty() => existing,
        _ => {
            let new_id = Uuid::new_v4().to_string();
            creds.pending_refresh_attempt_id = Some(new_id.clone());
            keystore.save(key, &creds)?;
            new_id
        }
    };

    let response = refresh_tokens(client, refresh_token.as_str(), &attempt_id).await?;
    let mut updated = response.into_stored_credentials(key.instance_url.clone(), &key.user_id);
    if updated.family_id.is_none() {
        updated.family_id = creds.family_id;
    }
    if updated.refresh_token.is_none() {
        updated.refresh_token = creds.refresh_token;
    }
    updated.pending_refresh_attempt_id = None;
    keystore.save(key, &updated)?;
    Ok(updated)
}

/// Revokes an Outpost Drive OAuth token family via `POST /api/v1/oauth/revoke`.
pub async fn revoke_token(client: &DriveHttpClient, token: &str) -> Result<()> {
    let token_copy = Zeroizing::new(token.to_string());
    let form = vec![
        ("client_id".to_string(), OAUTH_CLIENT_ID.to_string()),
        ("token".to_string(), token_copy.as_str().to_string()),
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

fn issuers_match(actual_raw: &str, expected: &InstanceUrl) -> bool {
    let Ok(actual) = Url::parse(actual_raw.trim()) else {
        return false;
    };
    let Ok(exp) = Url::parse(expected.as_str()) else {
        return false;
    };
    actual.scheme().eq_ignore_ascii_case(exp.scheme())
        && actual.host_str().map(str::to_ascii_lowercase)
            == exp.host_str().map(str::to_ascii_lowercase)
        && actual.port_or_known_default() == exp.port_or_known_default()
        && actual.path().trim_end_matches('/') == exp.path().trim_end_matches('/')
        && actual.query().is_none()
        && actual.fragment().is_none()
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

    let iss = params.get("iss").map(String::as_str).unwrap_or("");
    if !iss.is_empty() && !issuers_match(iss, expected_issuer) {
        return Err(DriveError::OAuthIssuerMismatch {
            expected: expected_issuer.as_str().to_string(),
            actual: iss.to_string(),
        });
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

    // RFC 9207: Outpost always includes `iss` on authorization code redirects.
    if iss.is_empty() {
        return Err(DriveError::OAuthIssuerMismatch {
            expected: expected_issuer.as_str().to_string(),
            actual: String::new(),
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
    stream: &mut TcpStream,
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
    use crate::keystore::{passphrase_secret, FileKeySource, FileKeystore};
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
    async fn no_browser_mode_prints_url_and_ssh_guidance_without_launching_browser() {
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
        assert!(printed.contains("ssh -L"));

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
    async fn callback_validates_state_issuer_including_default_port_and_app_too_old() {
        let url = InstanceUrl::parse("https://cloud.example.test").unwrap();
        let client = DriveHttpClient::new(DriveClientConfig::new(url.clone())).unwrap();
        let opener = RecordingBrowserOpener::default();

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

        // Borrowing &self allows multiple validation attempts without consuming PendingLogin.
        let state = pending.state().to_string();

        let err = pending
            .complete_from_callback_url(
                "http://127.0.0.1:12345/oauth/callback?code=abc&state=wrong&iss=https://cloud.example.test",
            )
            .await
            .expect_err("state mismatch must fail");
        assert!(matches!(err, DriveError::OAuthStateMismatch));

        let err = pending
            .complete_from_callback_url(&format!(
                "http://127.0.0.1:12345/oauth/callback?code=abc&state={state}&iss=https://evil.example.test"
            ))
            .await
            .expect_err("issuer mismatch must fail");
        assert!(matches!(err, DriveError::OAuthIssuerMismatch { .. }));

        // Missing `iss` on an authorization code callback is rejected per RFC 9207.
        let err = pending
            .complete_from_callback_url(&format!(
                "http://127.0.0.1:12345/oauth/callback?code=abc&state={state}"
            ))
            .await
            .expect_err("missing iss must fail");
        assert!(matches!(err, DriveError::OAuthIssuerMismatch { .. }));

        // Equivalent origin with explicit default :443 port and uppercase host matches.
        assert!(issuers_match("https://CLOUD.EXAMPLE.TEST:443/", &url));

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
    async fn browser_mode_always_prints_url_even_when_opener_succeeds_or_fails() {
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
        assert!(String::from_utf8(out)
            .unwrap()
            .contains(pending.authorization_url()));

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
    async fn loopback_listener_survives_idle_preconnect_wrong_state_and_favicon() {
        let url = InstanceUrl::parse("https://cloud.example.test").unwrap();
        let client = DriveHttpClient::new(DriveClientConfig::new(url.clone())).unwrap();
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

        let port = pending.loopback_port();
        let redirect_uri = pending.redirect_uri().to_string();
        let state = pending.state().to_string();
        let base_cb = redirect_uri.trim_end_matches("/oauth/callback").to_string();

        let probe_task = tokio::spawn(async move {
            // 1. Open an idle speculative TCP connection that sends nothing and stays open.
            let _idle_preconnect = TcpStream::connect(("127.0.0.1", port)).await.unwrap();

            let http = reqwest::Client::builder().no_proxy().build().unwrap();
            // 2. /favicon.ico returns 404 without terminating login.
            let fav = http
                .get(format!("{base_cb}/favicon.ico"))
                .send()
                .await
                .unwrap();
            assert_eq!(fav.status(), reqwest::StatusCode::NOT_FOUND);

            // 3. A rogue callback with wrong state gets 400 without terminating login.
            let bad_state = http
                .get(format!(
                    "{redirect_uri}?code=evil&state=wrong&iss={}",
                    url.as_str()
                ))
                .send()
                .await
                .unwrap();
            assert_eq!(bad_state.status(), reqwest::StatusCode::BAD_REQUEST);

            // 4. Legitimate callback still completes cleanly even while idle_preconnect is open!
            let cb = http
                .get(format!(
                    "{redirect_uri}?error=access_denied&state={state}&iss={}",
                    url.as_str()
                ))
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

    #[tokio::test]
    async fn refresh_and_persist_saves_attempt_id_before_send_and_reuses_on_retry() {
        // First server fails with 500 (simulating dropped/failed response); second succeeds.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen_attempts = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen_clone = Arc::clone(&seen_attempts);

        let server_task = tokio::spawn(async move {
            for call_idx in 0..2 {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let body = req.split("\r\n\r\n").nth(1).unwrap_or("");
                let attempt = url::form_urlencoded::parse(body.as_bytes())
                    .find_map(|(k, v)| (k == "attempt_id").then(|| v.into_owned()))
                    .unwrap_or_default();
                seen_clone.lock().unwrap().push(attempt);

                let (status, resp_body) = if call_idx == 0 {
                    (
                        "503 Service Unavailable",
                        r#"{"error":"temporarily_unavailable"}"#,
                    )
                } else {
                    (
                        "200 OK",
                        r#"{"access_token":"new-acc","token_type":"Bearer","expires_in":900,"refresh_token":"new-ref","scope":"drive:read drive:write offline_access","family_id":"oaf_1"}"#,
                    )
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                    resp_body.len()
                );
                stream.write_all(resp.as_bytes()).await.unwrap();
                let _ = stream.shutdown().await;
            }
        });

        let url = InstanceUrl::parse(&format!("http://{addr}")).unwrap();
        let client = DriveHttpClient::new(DriveClientConfig::new(url.clone())).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let keystore = FileKeystore::open(
            dir.path().join("creds.enc"),
            FileKeySource::Passphrase(passphrase_secret("retry-test-passphrase")),
        )
        .unwrap();
        let key = AccountKey::new(url.clone(), "usr_1").unwrap();
        let initial = StoredCredentials {
            instance_url: url,
            user_id: "usr_1".to_string(),
            family_id: Some("oaf_1".to_string()),
            access_token: SecretString::new("old-acc"),
            refresh_token: Some(SecretString::new("old-ref")),
            scope: "drive:read drive:write offline_access".to_string(),
            expires_at_unix: 100,
            pending_refresh_attempt_id: None,
        };
        keystore.save(&key, &initial).unwrap();

        // First attempt fails -> pending_refresh_attempt_id MUST remain persisted.
        refresh_and_persist(&client, &keystore, &key)
            .await
            .expect_err("first attempt returns 503");
        let after_fail = keystore.load(&key).unwrap().unwrap();
        let persisted_attempt = after_fail
            .pending_refresh_attempt_id
            .clone()
            .expect("pending_refresh_attempt_id must be saved before network call");

        // Second attempt reuses the exact same attempt_id and clears it on success.
        let rotated = refresh_and_persist(&client, &keystore, &key)
            .await
            .expect("second attempt succeeds");
        server_task.await.unwrap();

        assert_eq!(rotated.access_token.expose_secret(), "new-acc");
        assert_eq!(rotated.pending_refresh_attempt_id, None);
        assert_eq!(
            keystore
                .load(&key)
                .unwrap()
                .unwrap()
                .pending_refresh_attempt_id,
            None
        );

        let recorded = seen_attempts.lock().unwrap();
        assert_eq!(recorded.len(), 2);
        assert_eq!(recorded[0], persisted_attempt);
        assert_eq!(recorded[1], persisted_attempt);
    }
}

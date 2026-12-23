//! End-to-end integration test against a real compiled local `outpost` binary
//! over direct HTTPS with a custom test CA (Ticket #1281 / ADR-0039).
//!
//! Marked `#[ignore]` so `cargo test --workspace` runs fast unit/integration tests
//! without requiring a Go toolchain; `drive/ci/20-live-auth.sh` builds `./cmd/outpost`
//! and runs this test via `-- --ignored --nocapture`.
//!
//! Verifies with zero `sleep` waits (synchronizing on structured `listening with TLS`
//! stdout log events and `/readyz`):
//! - Custom CA TLS rejection when `--ca-cert` is omitted (OS root store only)
//! - Custom CA TLS acceptance with `--ca-cert <pem>`
//! - `GET /api/v1/meta` capability discovery (`drive_oauth`) and `warn_drive_protocol_revision`
//! - Full loopback PKCE (`S256`) sign-in flow (`--no-browser` URL printing, real
//!   Outpost `/api/v1/oauth/authorize` -> `/api/v1/oauth/consent/{id}` -> loopback
//!   callback -> `POST /api/v1/oauth/token` with `X-Outpost-Drive-Protocol` and
//!   `drive_protocol_revision`)
//! - Persistence into the `0600` XChaCha20-Poly1305 file keystore (`--allow-file-keystore`)
//!   using an off-file `systemd-creds` wrapping key via `$CREDENTIALS_DIRECTORY`
//! - Authenticated `drive:read` and `drive:write` calls + deny-by-default non-Drive `403`
//! - Real `426 app_too_old` handling without wiping local credentials or revoking tokens
//! - Durable `refresh_and_persist` (with persisted `attempt_id`) and `POST /api/v1/oauth/revoke`

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::fs;
use std::net::TcpListener as StdTcpListener;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use outpost_drive_core::auth::{
    refresh_and_persist, refresh_tokens, revoke_token, BrowserOpener, LoginMode, LoginOptions,
    PendingLogin,
};
use outpost_drive_core::config::{AccountKey, DeviceMetadata, DriveClientConfig, InstanceUrl};
use outpost_drive_core::http::DriveHttpClient;
use outpost_drive_core::keystore::{open_keystore, FileKeySource, KeystorePolicy};
use outpost_drive_core::tls::build_tls_client_config;
use outpost_drive_core::{DriveError, ProtocolCompatibility};
use rand::rngs::OsRng;
use rand::RngCore;
use rcgen::{BasicConstraints, CertificateParams, DnType, IsCa, KeyPair};
use reqwest::Method;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use url::Url;

const MAX_PORT_BIND_ATTEMPTS: usize = 3;

struct NeverOpenBrowser;

impl BrowserOpener for NeverOpenBrowser {
    fn open_url(&self, _url: &str) -> outpost_drive_core::Result<()> {
        panic!("--no-browser mode must never invoke BrowserOpener");
    }
}

struct LiveOutpostProcess {
    child: Child,
    base_url: String,
    ca_cert_path: PathBuf,
    _temp_dir: tempfile::TempDir,
}

impl Drop for LiveOutpostProcess {
    fn drop(&mut self) {
        let _ = self.child.start_kill();
    }
}

fn find_repo_root() -> PathBuf {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    manifest_dir
        .ancestors()
        .find(|p| p.join("go.mod").is_file())
        .expect("locate Outpost repo root containing go.mod")
        .to_path_buf()
}

/// Resolves the `outpost` server binary strictly from `OUTPOST_BIN` or compiles a
/// fresh binary from `./cmd/outpost` into `temp_dir` (never silently picking up a
/// potentially stale repo-root `./outpost` binary).
fn resolve_outpost_binary(temp_dir: &Path) -> PathBuf {
    if let Ok(from_env) = std::env::var("OUTPOST_BIN") {
        let trimmed = from_env.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            assert!(
                p.is_file(),
                "OUTPOST_BIN points to missing file: {}",
                p.display()
            );
            return p;
        }
    }

    let repo_root = find_repo_root();
    let built = temp_dir.join("outpost-live-auth-bin");
    let status = std::process::Command::new("go")
        .args(["build", "-o"])
        .arg(&built)
        .arg("./cmd/outpost")
        .current_dir(&repo_root)
        .status()
        .expect("invoke go build ./cmd/outpost");
    assert!(status.success(), "go build ./cmd/outpost failed");
    built
}

fn allocate_loopback_port() -> u16 {
    let listener = StdTcpListener::bind("127.0.0.1:0").expect("bind ephemeral loopback port");
    listener.local_addr().expect("local addr").port()
}

fn write_test_pki(dir: &Path) -> (PathBuf, PathBuf, PathBuf) {
    let mut ca_params = CertificateParams::new(Vec::<String>::new()).unwrap();
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    ca_params
        .distinguished_name
        .push(DnType::CommonName, "Outpost Live Auth Test CA");
    let ca_key = KeyPair::generate().unwrap();
    let ca_cert = ca_params.self_signed(&ca_key).unwrap();

    let leaf_params = CertificateParams::new(vec!["127.0.0.1".to_string()]).unwrap();
    let leaf_key = KeyPair::generate().unwrap();
    let leaf_cert = leaf_params.signed_by(&leaf_key, &ca_cert, &ca_key).unwrap();

    let ca_cert_path = dir.join("ca.pem");
    let server_cert_path = dir.join("server.crt");
    let server_key_path = dir.join("server.key");

    fs::write(&ca_cert_path, ca_cert.pem()).unwrap();
    fs::write(&server_cert_path, leaf_cert.pem()).unwrap();
    fs::write(&server_key_path, leaf_key.serialize_pem()).unwrap();

    (ca_cert_path, server_cert_path, server_key_path)
}

async fn try_start_outpost_once(
    binary: &Path,
    data_dir: &Path,
    server_cert_path: &Path,
    server_key_path: &Path,
) -> std::result::Result<(Child, String), String> {
    let port = allocate_loopback_port();
    let listen_addr = format!("127.0.0.1:{port}");
    let public_url = format!("https://{listen_addr}");

    let mut cmd = Command::new(binary);
    cmd.arg("serve")
        .current_dir(data_dir)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    for (k, _) in std::env::vars() {
        if k.starts_with("OUTPOST_") {
            cmd.env_remove(&k);
        }
    }
    cmd.env("OUTPOST_DATA_DIR", data_dir)
        .env("OUTPOST_LISTEN_ADDR", &listen_addr)
        .env("OUTPOST_PUBLIC_URL", &public_url)
        .env("OUTPOST_LOG_FORMAT", "json")
        .env("OUTPOST_TLS_CERT_FILE", server_cert_path)
        .env("OUTPOST_TLS_KEY_FILE", server_key_path)
        .env("OUTPOST_HTTPS_ENFORCEMENT", "enforce");

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to spawn outpost serve: {e}"))?;
    let stdout = child.stdout.take().expect("capture outpost stdout");
    let stderr = child.stderr.take().expect("capture outpost stderr");

    // Continuously drain stderr into a shared buffer so pipes never block.
    let stderr_buf = Arc::new(Mutex::new(String::new()));
    let stderr_buf_task = Arc::clone(&stderr_buf);
    tokio::spawn(async move {
        let mut err_lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = err_lines.next_line().await {
            if let Ok(mut guard) = stderr_buf_task.lock() {
                guard.push_str(&line);
                guard.push('\n');
            }
        }
    });

    let mut lines = BufReader::new(stdout).lines();
    let mut collected_stdout = String::new();

    // Wait strictly on the observable structured "listening with TLS" JSON log line.
    let ready_res = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            tokio::select! {
                line_res = lines.next_line() => {
                    match line_res {
                        Ok(Some(line)) => {
                            collected_stdout.push_str(&line);
                            collected_stdout.push('\n');
                            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                                if v.get("msg").and_then(|m| m.as_str()) == Some("listening with TLS") {
                                    if let Some(addr) = v.get("addr").and_then(|a| a.as_str()) {
                                        return Ok(addr.to_string());
                                    }
                                }
                            }
                        }
                        Ok(None) => {
                            let status = child.wait().await.ok();
                            let err_text = stderr_buf.lock().map(|g| g.clone()).unwrap_or_default();
                            return Err(format!(
                                "outpost exited before listening with TLS ({status:?}):\nstdout:\n{collected_stdout}\nstderr:\n{err_text}"
                            ));
                        }
                        Err(e) => {
                            return Err(format!("read outpost stdout failed: {e}"));
                        }
                    }
                }
                status = child.wait() => {
                    let err_text = stderr_buf.lock().map(|g| g.clone()).unwrap_or_default();
                    return Err(format!(
                        "outpost exited prematurely ({status:?}):\nstdout:\n{collected_stdout}\nstderr:\n{err_text}"
                    ));
                }
            }
        }
    })
    .await;

    match ready_res {
        Ok(Ok(ready_addr)) => {
            // Keep draining stdout in the background so the pipe never fills up.
            tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
            Ok((child, ready_addr))
        }
        Ok(Err(msg)) => {
            let _ = child.start_kill();
            let _ = child.wait().await;
            Err(msg)
        }
        Err(_) => {
            let _ = child.start_kill();
            let _ = child.wait().await;
            let err_text = stderr_buf.lock().map(|g| g.clone()).unwrap_or_default();
            Err(format!(
                "timed out waiting for outpost listening with TLS:\nstdout:\n{collected_stdout}\nstderr:\n{err_text}"
            ))
        }
    }
}

async fn start_live_outpost_https() -> LiveOutpostProcess {
    let temp_dir = tempfile::tempdir().expect("create temp dir");
    let binary = resolve_outpost_binary(temp_dir.path());
    let (ca_cert_path, server_cert_path, server_key_path) = write_test_pki(temp_dir.path());

    let mut last_err = String::new();
    let mut started = None;
    for attempt in 1..=MAX_PORT_BIND_ATTEMPTS {
        let data_dir = temp_dir.path().join(format!("data-{attempt}"));
        fs::create_dir_all(&data_dir).unwrap();
        match try_start_outpost_once(&binary, &data_dir, &server_cert_path, &server_key_path).await
        {
            Ok(pair) => {
                started = Some(pair);
                break;
            }
            Err(err) => {
                last_err = err;
            }
        }
    }

    let (child, ready_addr) = started.unwrap_or_else(|| {
        panic!("failed to start live outpost HTTPS after {MAX_PORT_BIND_ATTEMPTS} attempts:\n{last_err}")
    });
    let base_url = format!("https://{ready_addr}");

    let probe = reqwest::Client::builder()
        .use_preconfigured_tls(build_tls_client_config(Some(&ca_cert_path)).unwrap())
        .build()
        .unwrap();
    let readyz = probe
        .get(format!("{base_url}/readyz"))
        .send()
        .await
        .expect("GET /readyz over custom CA TLS");
    assert!(
        readyz.status().is_success(),
        "/readyz failed with {}",
        readyz.status()
    );

    LiveOutpostProcess {
        child,
        base_url,
        ca_cert_path,
        _temp_dir: temp_dir,
    }
}

fn extract_session_cookie(resp: &reqwest::Response) -> String {
    for value in resp.headers().get_all(reqwest::header::SET_COOKIE) {
        if let Ok(s) = value.to_str() {
            if let Some(first) = s.split(';').next() {
                if first.starts_with("__Host-outpost_session=")
                    || first.starts_with("outpost_session=")
                {
                    return first.to_string();
                }
            }
        }
    }
    panic!("missing outpost session cookie in Set-Cookie headers");
}

#[tokio::test]
#[ignore = "requires compiled outpost binary; run via drive/ci/20-live-auth.sh"]
async fn live_auth_end_to_end_over_https_with_custom_ca() {
    let mut server = start_live_outpost_https().await;
    let instance_url = InstanceUrl::parse(&server.base_url).unwrap();

    // 1. Without --ca-cert, OS root store MUST reject the custom test CA.
    let untrusted_client = DriveHttpClient::new(DriveClientConfig::new(instance_url.clone()))
        .expect("build default OS-root client");
    let tls_err = untrusted_client
        .get_meta()
        .await
        .expect_err("custom CA must be rejected when --ca-cert is not configured");
    assert!(
        matches!(tls_err, DriveError::HttpTransport(_)),
        "expected TLS transport failure, got: {tls_err:?}"
    );

    // 2. With --ca-cert <pem>, GET /api/v1/meta succeeds and advertises drive_oauth.
    let device = DeviceMetadata::current("Live Auth Linux Box", "0.1.0-test");
    let pinned_config = DriveClientConfig::new(instance_url.clone())
        .with_ca_cert(&server.ca_cert_path)
        .with_device(device.clone());
    let drive_client = DriveHttpClient::new(pinned_config).expect("build pinned client");

    let (meta, compat) = drive_client
        .check_compatibility()
        .await
        .expect("GET /api/v1/meta with custom CA pin");
    assert!(meta.has_capability("drive_oauth"));
    assert!(meta.drive_protocol_revision >= 1);
    assert_eq!(compat, ProtocolCompatibility::Compatible);

    // Also verify warn_drive_protocol_revision evaluation directly from live meta shape.
    let warn_eval = ProtocolCompatibility::evaluate(
        drive_client.protocol_revision(),
        meta.min_drive_protocol_revision,
        meta.drive_protocol_revision + 1,
        meta.drive_protocol_revision + 1,
    );
    assert!(warn_eval.should_warn());

    // 3. Bootstrap Admin user via POST /api/v1/auth/setup using a simulated browser client.
    let browser = reqwest::Client::builder()
        .use_preconfigured_tls(build_tls_client_config(Some(&server.ca_cert_path)).unwrap())
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();

    let setup_resp = browser
        .post(format!("{}/api/v1/auth/setup", server.base_url))
        .header("Origin", &server.base_url)
        .json(&serde_json::json!({
            "email": "drive-test@example.test",
            "username": "drivetest",
            "password": "correct horse battery staple"
        }))
        .send()
        .await
        .expect("POST /api/v1/auth/setup");
    assert_eq!(setup_resp.status(), reqwest::StatusCode::CREATED);
    let session_cookie = extract_session_cookie(&setup_resp);
    let setup_body: serde_json::Value = setup_resp.json().await.unwrap();
    let user_id = setup_body["user"]["id"]
        .as_str()
        .or_else(|| setup_body["id"].as_str())
        .filter(|id| !id.trim().is_empty())
        .expect("POST /api/v1/auth/setup response must include user id")
        .to_string();

    // 4. Start loopback PKCE (S256) login in --no-browser mode and drive the real
    //    authorize -> consent -> loopback callback -> token exchange flow.
    let mut printed_buf = Vec::new();
    let pending = PendingLogin::start(
        drive_client.clone(),
        LoginOptions {
            mode: LoginMode::NoBrowser,
            ..LoginOptions::default()
        },
        &NeverOpenBrowser,
        &mut printed_buf,
    )
    .await
    .expect("start loopback PKCE login");

    let authorize_url = pending.authorization_url().to_string();
    let printed = String::from_utf8(printed_buf).unwrap();
    assert!(
        printed.contains(&authorize_url),
        "--no-browser must print authorization URL"
    );

    let base_url_for_browser = server.base_url.clone();
    let cookie_for_browser = session_cookie.clone();
    let browser_task = tokio::spawn(async move {
        let authz_resp = browser
            .get(&authorize_url)
            .header("Cookie", &cookie_for_browser)
            .send()
            .await
            .expect("GET /api/v1/oauth/authorize");
        assert_eq!(authz_resp.status(), reqwest::StatusCode::FOUND);
        let location = authz_resp
            .headers()
            .get(reqwest::header::LOCATION)
            .expect("Location header")
            .to_str()
            .unwrap()
            .to_string();
        let consent_url = Url::parse(&format!("{base_url_for_browser}{location}")).unwrap();
        let approval_id = consent_url
            .query_pairs()
            .find_map(|(k, v)| (k == "approval").then(|| v.into_owned()))
            .expect("approval query parameter");

        let approve_resp = browser
            .post(format!(
                "{base_url_for_browser}/api/v1/oauth/consent/{approval_id}"
            ))
            .header("Cookie", &cookie_for_browser)
            .header("Origin", &base_url_for_browser)
            .json(&serde_json::json!({ "decision": "allow" }))
            .send()
            .await
            .expect("POST /api/v1/oauth/consent/{id}");
        assert_eq!(approve_resp.status(), reqwest::StatusCode::OK);
        let approve_body: serde_json::Value = approve_resp.json().await.unwrap();
        let redirect_to = approve_body["redirect_to"]
            .as_str()
            .expect("redirect_to")
            .to_string();

        let cb_resp = reqwest::Client::builder()
            .no_proxy()
            .build()
            .unwrap()
            .get(&redirect_to)
            .send()
            .await
            .expect("GET loopback /oauth/callback");
        assert_eq!(cb_resp.status(), reqwest::StatusCode::OK);
    });

    let tokens = pending
        .wait_and_exchange(Duration::from_secs(15))
        .await
        .expect("complete PKCE token exchange");
    browser_task.await.expect("browser task succeeded");

    assert!(!tokens.access_token.is_empty());
    assert!(tokens.refresh_token.is_some());
    assert_eq!(tokens.scope, "drive:read drive:write offline_access");

    // 5. Persist tokens in the 0600 XChaCha20-Poly1305 file keystore backed by an
    //    off-file systemd-creds key supplied via $CREDENTIALS_DIRECTORY.
    let ks_dir = tempfile::tempdir().unwrap();
    let creds_dir = tempfile::tempdir().unwrap();
    let cred_path = creds_dir.path().join("drive-key");
    let mut raw_key = [0u8; 32];
    OsRng.fill_bytes(&mut raw_key);
    fs::write(&cred_path, raw_key).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&cred_path, fs::Permissions::from_mode(0o400)).unwrap();
    }
    std::env::set_var("CREDENTIALS_DIRECTORY", creds_dir.path());

    let keystore = open_keystore(KeystorePolicy::AllowFileKeystore {
        path: ks_dir.path().join("tokens.enc"),
        key_source: FileKeySource::systemd_credential("drive-key"),
    })
    .expect("open encrypted file keystore via CREDENTIALS_DIRECTORY");

    let account_key = AccountKey::new(instance_url.clone(), &user_id).unwrap();
    let stored = tokens.into_stored_credentials(instance_url.clone(), &user_id);
    keystore
        .save(&account_key, &stored)
        .expect("save credentials");
    let loaded = keystore
        .load(&account_key)
        .expect("load credentials")
        .expect("credentials present");
    assert_eq!(loaded, stored);

    // 6. Verify authenticated drive:read + drive:write calls and deny-by-default 403.
    let access = loaded.access_token.expose_secret();
    let caps = drive_client
        .get_capabilities(access)
        .await
        .expect("GET /api/v1/me/capabilities with drive:read");
    assert!(caps.capabilities.iter().any(|c| c == "drive_oauth"));

    let created_folder = drive_client
        .create_drive_folder(access, "LiveAuthFolder", None)
        .await
        .expect("POST /api/v1/drive/items/folders with drive:write");
    assert_eq!(created_folder["name"].as_str(), Some("LiveAuthFolder"));

    let items = drive_client
        .list_drive_items(access)
        .await
        .expect("GET /api/v1/drive/items with drive:read");
    assert!(
        items.to_string().contains("LiveAuthFolder"),
        "expected LiveAuthFolder in drive listing: {items}"
    );

    // Non-Drive endpoint MUST be rejected with 403 insufficient_scope.
    let mail_resp = drive_client
        .request(Method::GET, "/api/v1/mail/accounts", Some(access))
        .unwrap()
        .send()
        .await
        .unwrap();
    assert_eq!(mail_resp.status(), reqwest::StatusCode::FORBIDDEN);

    // 7. Real 426 app_too_old against live outpost (protocol revision 0 < min 1):
    //    MUST surface ProtocolTooOld WITHOUT wiping keystore or revoking the token!
    let stale_client = DriveHttpClient::new(
        DriveClientConfig::new(instance_url.clone())
            .with_ca_cert(&server.ca_cert_path)
            .with_protocol_revision(0)
            .with_device(device),
    )
    .unwrap();
    let err_426 = stale_client
        .list_drive_items(access)
        .await
        .expect_err("stale protocol revision 0 must return 426 app_too_old");
    assert!(
        matches!(
            err_426,
            DriveError::ProtocolTooOld {
                min_revision: 1,
                ..
            }
        ),
        "expected ProtocolTooOld(min_revision=1), got {err_426:?}"
    );
    assert_eq!(keystore.load(&account_key).unwrap(), Some(loaded.clone()));
    drive_client
        .list_drive_items(access)
        .await
        .expect("token remains valid after 426 app_too_old");

    // 8. Refresh with stale rev 0 -> 426 app_too_old WITHOUT revoking family,
    //    followed by durable refresh_and_persist (persisting attempt_id before send
    //    and clearing it once rotated tokens are stored).
    let refresh = loaded
        .refresh_token
        .as_ref()
        .expect("refresh token")
        .expose_secret();
    let stale_refresh_err = refresh_tokens(&stale_client, refresh, "live-auth-stale-attempt")
        .await
        .expect_err("stale protocol revision 0 refresh must return 426 app_too_old");
    assert!(
        matches!(
            stale_refresh_err,
            DriveError::ProtocolTooOld {
                min_revision: 1,
                ..
            }
        ),
        "expected ProtocolTooOld(min_revision=1) on stale refresh, got {stale_refresh_err:?}"
    );
    assert_eq!(keystore.load(&account_key).unwrap(), Some(loaded.clone()));

    let refreshed = refresh_and_persist(&drive_client, keystore.as_ref(), &account_key)
        .await
        .expect("durable refresh_and_persist after 426");
    assert!(!refreshed.access_token.is_empty());
    assert_ne!(
        refreshed.access_token.expose_secret(),
        loaded.access_token.expose_secret()
    );
    assert_eq!(refreshed.pending_refresh_attempt_id, None);
    assert_eq!(
        keystore.load(&account_key).unwrap(),
        Some(refreshed.clone())
    );

    // 9. Revoke token family via POST /api/v1/oauth/revoke and confirm access token is invalidated.
    let revoke_target = refreshed
        .refresh_token
        .as_ref()
        .unwrap_or(&refreshed.access_token)
        .expose_secret();
    revoke_token(&drive_client, revoke_target)
        .await
        .expect("revoke OAuth token");

    let post_revoke = drive_client
        .list_drive_items(refreshed.access_token.expose_secret())
        .await
        .expect_err("revoked token must be rejected with 401");
    assert!(
        matches!(post_revoke, DriveError::ApiError { status: 401, .. }),
        "expected 401 after revoke, got {post_revoke:?}"
    );

    let _ = server.child.start_kill();
    let _ = server.child.wait().await;
}

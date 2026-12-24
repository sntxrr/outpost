//! End-to-end live-TLS integration tests against a compiled local `outpost` binary
//! over direct HTTPS with a custom test CA (Ticket #1286 / ADR-0039).
//!
//! Marked `#[ignore]` so `cargo test --workspace` runs fast unit tests without a Go
//! toolchain; `drive/ci/01-core.sh` builds `./cmd/outpost` and runs these tests via
//! `-- --ignored --nocapture`.
//!
//! Synchronizes strictly on observable stdout log events (`"listening with TLS"`),
//! `/readyz`, HTTP responses, recursive page hooks, and SSE stream frames — ZERO
//! `sleep` / fixed wall-clock waits.
//!
//! Covers:
//! 1. Backup-excluded two-tier SQLite storage (`CACHEDIR.TAG`, disposable cache tier,
//!    forward-only durable tier + `offline/` immunity) and decoupled `ContentStore` /
//!    `OsSyncAdapter` seams (including zero-cache `OsManagedContentStore`).
//! 2. Initial recursive mount (`GET /api/v1/drive/items?recursive=true&show_hidden=true`)
//!    under deterministic mid-listing renames, ancestor folder renames, moves, soft-trash,
//!    and new uploads, followed by page-1 `X-Outpost-Latest-Seq` delta catch-up.
//! 3. `410 sync_cursor_expired` recovery against live `outpost` preserving durable
//!    `Available Offline` marks/bytes, `Pending Changes`, and conflicts.
//! 4. Live SSE updates (`GET /api/v1/events?pillars=drive`) applying create, rename,
//!    and soft-trash mutations into the SQLite snapshot in real time.
//! 5. Signed `wipe` vs. `lock` revocation classification against real `outpost` endpoints:
//!    - Online SSE `event: auth.revoked` (`device_revoked`) via `DELETE /api/v1/me/devices/{id}` -> verified `wipe`
//!    - Online SSE `event: auth.revoked` (`bulk_devices_revoked`) via `POST /api/v1/me/devices/sign-out-others` -> verified `lock`
//!    - Offline reconnect after `sign-out-others` + `POST /api/v1/me/devices/{id}/wipe` -> verified `wipe`
//!    - Offline reconnect after pruned >90-day revocation notice -> safe `lock` default.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::BTreeMap;
use std::fs;
use std::net::TcpListener as StdTcpListener;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use outpost_drive_core::adapter::{
    ContentStore, LocalContentStore, NoopOsSyncAdapter, OsManagedContentStore, OsSyncAdapter,
    TreeChangeBatch,
};
use outpost_drive_core::auth::{
    refresh_and_persist, BrowserOpener, LoginMode, LoginOptions, PendingLogin,
};
use outpost_drive_core::config::{AccountKey, DeviceMetadata, DriveClientConfig, InstanceUrl};
use outpost_drive_core::http::DriveHttpClient;
use outpost_drive_core::keystore::{
    passphrase_secret, CredentialStore, FileKeySource, FileKeystore, StoredCredentials,
};
use outpost_drive_core::revocation::{
    RevocationCoordinator, RevocationDecision, RevocationOutcome,
};
use outpost_drive_core::storage::{
    AccountStorage, AvailableOfflineMark, ConflictRecord, PendingChangeRecord, StorageRoots,
    CACHEDIR_TAG_SIGNATURE,
};
use outpost_drive_core::sync::{SseEventOutcome, SyncConfig, SyncEngine, SyncStepResult};
use outpost_drive_core::tls::build_tls_client_config;
use outpost_drive_core::{DriveError, RevocationAction};
use rcgen::{BasicConstraints, CertificateParams, DnType, IsCa, KeyPair};
use reqwest::Method;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use url::Url;

const MAX_PORT_BIND_ATTEMPTS: usize = 3;
const SSE_EVENT_TIMEOUT: Duration = Duration::from_secs(15);

struct NeverOpenBrowser;

impl BrowserOpener for NeverOpenBrowser {
    fn open_url(&self, _url: &str) -> outpost_drive_core::Result<()> {
        panic!("--no-browser mode must never invoke BrowserOpener");
    }
}

#[derive(Default)]
struct RecordingOsAdapter {
    events: Mutex<Vec<String>>,
}

impl RecordingOsAdapter {
    fn events(&self) -> Vec<String> {
        self.events.lock().unwrap().clone()
    }
}

impl OsSyncAdapter for RecordingOsAdapter {
    fn on_tree_reconciled(&self, batch: &TreeChangeBatch) -> outpost_drive_core::Result<()> {
        self.events.lock().unwrap().push(format!(
            "reconciled:full={}:upserted={}:removed={}:seq={}",
            batch.full_snapshot,
            batch.upserted.len(),
            batch.removed.len(),
            batch.cursor_seq
        ));
        Ok(())
    }

    fn on_revocation_started(&self, reason: Option<&str>) -> outpost_drive_core::Result<()> {
        self.events
            .lock()
            .unwrap()
            .push(format!("revocation_started:{}", reason.unwrap_or("")));
        Ok(())
    }

    fn on_account_locked(&self, reason: Option<&str>) -> outpost_drive_core::Result<()> {
        self.events
            .lock()
            .unwrap()
            .push(format!("locked:{}", reason.unwrap_or("")));
        Ok(())
    }

    fn on_account_wiped(&self, reason: Option<&str>) -> outpost_drive_core::Result<()> {
        self.events
            .lock()
            .unwrap()
            .push(format!("wiped:{}", reason.unwrap_or("")));
        Ok(())
    }

    fn on_protocol_too_old(&self, min_revision: u32) -> outpost_drive_core::Result<()> {
        self.events
            .lock()
            .unwrap()
            .push(format!("too_old:{min_revision}"));
        Ok(())
    }
}

struct LiveOutpostServer {
    child: Child,
    base_url: String,
    ca_cert_path: PathBuf,
    data_dir: PathBuf,
    browser: reqwest::Client,
    session_cookie: String,
    user_id: String,
    _temp_dir: tempfile::TempDir,
}

impl Drop for LiveOutpostServer {
    fn drop(&mut self) {
        let _ = self.child.start_kill();
    }
}

impl LiveOutpostServer {
    async fn start_and_setup() -> Self {
        let temp_dir = tempfile::tempdir().expect("create temp dir");
        let binary = resolve_outpost_binary(temp_dir.path());
        let (ca_cert_path, server_cert_path, server_key_path) = write_test_pki(temp_dir.path());

        let mut last_err = String::new();
        let mut started = None;
        for attempt in 1..=MAX_PORT_BIND_ATTEMPTS {
            let data_dir = temp_dir.path().join(format!("data-{attempt}"));
            fs::create_dir_all(&data_dir).unwrap();
            match try_start_outpost_once(&binary, &data_dir, &server_cert_path, &server_key_path)
                .await
            {
                Ok((child, ready_addr)) => {
                    started = Some((child, ready_addr, data_dir));
                    break;
                }
                Err(err) => {
                    last_err = err;
                }
            }
        }

        let (child, ready_addr, data_dir) = started.unwrap_or_else(|| {
            panic!("failed to start live outpost HTTPS after {MAX_PORT_BIND_ATTEMPTS} attempts:\n{last_err}")
        });
        let base_url = format!("https://{ready_addr}");

        let browser = reqwest::Client::builder()
            .use_preconfigured_tls(build_tls_client_config(Some(&ca_cert_path)).unwrap())
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();

        let readyz = browser
            .get(format!("{base_url}/readyz"))
            .send()
            .await
            .expect("GET /readyz over custom CA TLS");
        assert!(readyz.status().is_success());

        let setup_resp = browser
            .post(format!("{base_url}/api/v1/auth/setup"))
            .header("Origin", &base_url)
            .json(&serde_json::json!({
                "email": "drive-sync-test@example.test",
                "username": "drivesync",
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
            .expect("setup response user id")
            .to_string();

        Self {
            child,
            base_url,
            ca_cert_path,
            data_dir,
            browser,
            session_cookie,
            user_id,
            _temp_dir: temp_dir,
        }
    }

    fn outpost_db_path(&self) -> PathBuf {
        self.data_dir.join("outpost.db")
    }

    fn drive_client(&self, device_name: &str) -> DriveHttpClient {
        let instance_url = InstanceUrl::parse(&self.base_url).unwrap();
        let device = DeviceMetadata::current(device_name, "0.1.0-test");
        DriveHttpClient::new(
            DriveClientConfig::new(instance_url)
                .with_ca_cert(&self.ca_cert_path)
                .with_device(device),
        )
        .unwrap()
    }

    async fn login_drive_device(&self, device_name: &str) -> (DriveHttpClient, StoredCredentials) {
        let client = self.drive_client(device_name);
        let mut printed = Vec::new();
        let pending = PendingLogin::start(
            client.clone(),
            LoginOptions {
                mode: LoginMode::NoBrowser,
                ..LoginOptions::default()
            },
            &NeverOpenBrowser,
            &mut printed,
        )
        .await
        .expect("start loopback PKCE login");

        let authorize_url = pending.authorization_url().to_string();
        let browser = self.browser.clone();
        let base_url = self.base_url.clone();
        let cookie = self.session_cookie.clone();
        let browser_task = tokio::spawn(async move {
            let authz_resp = browser
                .get(&authorize_url)
                .header("Cookie", &cookie)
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
            let consent_url = Url::parse(&format!("{base_url}{location}")).unwrap();
            let approval_id = consent_url
                .query_pairs()
                .find_map(|(k, v)| (k == "approval").then(|| v.into_owned()))
                .expect("approval query param");

            let approve_resp = browser
                .post(format!("{base_url}/api/v1/oauth/consent/{approval_id}"))
                .header("Cookie", &cookie)
                .header("Origin", &base_url)
                .json(&serde_json::json!({ "decision": "allow" }))
                .send()
                .await
                .expect("POST /api/v1/oauth/consent");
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
            .expect("complete PKCE exchange");
        browser_task.await.unwrap();
        let instance_url = InstanceUrl::parse(&self.base_url).unwrap();
        let stored = tokens.into_stored_credentials(instance_url, &self.user_id);
        (client, stored)
    }

    async fn trigger_rescan(&self) {
        let resp = self
            .browser
            .post(format!("{}/api/v1/drive/rescan", self.base_url))
            .header("Cookie", &self.session_cookie)
            .header("Origin", &self.base_url)
            .send()
            .await
            .unwrap();
        assert!(
            resp.status().is_success(),
            "POST /api/v1/drive/rescan failed: {}",
            resp.status()
        );
    }

    fn find_notes_dir(&self) -> PathBuf {
        fn walk(dir: &Path) -> Option<PathBuf> {
            for entry in fs::read_dir(dir).ok()?.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    if p.file_name().and_then(|n| n.to_str()) == Some("Notes") {
                        return Some(p);
                    }
                    if let Some(found) = walk(&p) {
                        return Some(found);
                    }
                }
            }
            None
        }
        walk(&self.data_dir).expect("locate Workspace Notes directory under OUTPOST_DATA_DIR")
    }

    async fn create_folder(&self, parent_id: Option<&str>, name: &str) -> String {
        let mut body = serde_json::json!({ "name": name, "reuse_existing": true });
        if let Some(pid) = parent_id {
            body["parent_id"] = serde_json::Value::String(pid.to_string());
        }
        let resp = self
            .browser
            .post(format!("{}/api/v1/drive/items/folders", self.base_url))
            .header("Cookie", &self.session_cookie)
            .header("Origin", &self.base_url)
            .json(&body)
            .send()
            .await
            .unwrap();
        assert!(
            resp.status().is_success(),
            "create folder {name} failed: {}",
            resp.status()
        );
        let v: serde_json::Value = resp.json().await.unwrap();
        v["id"].as_str().unwrap().to_string()
    }

    async fn upload_file(&self, parent_id: Option<&str>, name: &str, bytes: &[u8]) -> String {
        let mut url = Url::parse(&format!("{}/api/v1/drive/items/upload", self.base_url)).unwrap();
        {
            let mut q = url.query_pairs_mut();
            q.append_pair("name", name);
            if let Some(pid) = parent_id {
                q.append_pair("parent_id", pid);
            }
        }
        let resp = self
            .browser
            .post(url)
            .header("Cookie", &self.session_cookie)
            .header("Origin", &self.base_url)
            .header("Content-Type", "application/octet-stream")
            .body(bytes.to_vec())
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            reqwest::StatusCode::CREATED,
            "upload {name} failed"
        );
        let v: serde_json::Value = resp.json().await.unwrap();
        v["id"].as_str().unwrap().to_string()
    }

    async fn rename_item(&self, item_id: &str, new_name: &str) {
        let resp = self
            .browser
            .patch(format!("{}/api/v1/drive/items/{item_id}", self.base_url))
            .header("Cookie", &self.session_cookie)
            .header("Origin", &self.base_url)
            .json(&serde_json::json!({ "name": new_name }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), reqwest::StatusCode::OK, "rename failed");
    }

    async fn move_item(&self, item_id: &str, destination_id: &str) {
        let resp = self
            .browser
            .post(format!("{}/api/v1/drive/items/transfer", self.base_url))
            .header("Cookie", &self.session_cookie)
            .header("Origin", &self.base_url)
            .json(&serde_json::json!({
                "destination_id": destination_id,
                "item_ids": [item_id],
                "operation": "move"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), reqwest::StatusCode::OK, "move failed");
    }

    async fn trash_item(&self, item_id: &str) {
        let resp = self
            .browser
            .post(format!("{}/api/v1/drive/trash", self.base_url))
            .header("Cookie", &self.session_cookie)
            .header("Origin", &self.base_url)
            .json(&serde_json::json!({ "item_ids": [item_id] }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            reqwest::StatusCode::NO_CONTENT,
            "trash failed"
        );
    }

    async fn revoke_device(&self, device_id: &str) {
        let resp = self
            .browser
            .request(
                Method::DELETE,
                format!("{}/api/v1/me/devices/{device_id}", self.base_url),
            )
            .header("Cookie", &self.session_cookie)
            .header("Origin", &self.base_url)
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            reqwest::StatusCode::NO_CONTENT,
            "DELETE /api/v1/me/devices/{device_id} failed"
        );
    }

    async fn sign_out_other_devices(&self) {
        let resp = self
            .browser
            .post(format!(
                "{}/api/v1/me/devices/sign-out-others",
                self.base_url
            ))
            .header("Cookie", &self.session_cookie)
            .header("Origin", &self.base_url)
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            reqwest::StatusCode::NO_CONTENT,
            "POST /api/v1/me/devices/sign-out-others failed"
        );
    }

    async fn wipe_locked_device(&self, device_id: &str) {
        let resp = self
            .browser
            .post(format!(
                "{}/api/v1/me/devices/{device_id}/wipe",
                self.base_url
            ))
            .header("Cookie", &self.session_cookie)
            .header("Origin", &self.base_url)
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            reqwest::StatusCode::NO_CONTENT,
            "POST /api/v1/me/devices/{device_id}/wipe failed"
        );
    }

    async fn list_devices(&self) -> Vec<serde_json::Value> {
        let resp = self
            .browser
            .get(format!("{}/api/v1/me/devices", self.base_url))
            .header("Cookie", &self.session_cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), reqwest::StatusCode::OK);
        let body: serde_json::Value = resp.json().await.unwrap();
        body["items"].as_array().cloned().unwrap_or_default()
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
    let built = temp_dir.join("outpost-live-sync-bin");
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
        .push(DnType::CommonName, "Outpost Live Sync Test CA");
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
                        Err(e) => return Err(format!("read outpost stdout failed: {e}")),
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

fn seed_durable_state(
    storage: &AccountStorage,
    local_content: &LocalContentStore,
    item_id: &str,
) -> (PathBuf, PathBuf, PathBuf) {
    storage
        .set_available_offline_mark(&AvailableOfflineMark {
            item_id: item_id.to_string(),
            marked_at: 100,
            recursive: true,
            synced_write_etag: Some("etag-live-1".to_string()),
            synced_content_sha256: None,
        })
        .unwrap();
    let offline_file = local_content
        .write_offline_bytes(item_id, b"durable-available-offline-bytes")
        .unwrap();
    storage
        .upsert_pending_change(&PendingChangeRecord {
            id: "pch_live_1".to_string(),
            item_id: Some(item_id.to_string()),
            parent_id: None,
            op: "upload".to_string(),
            payload_path: Some("staged/pch_live_1.bin".to_string()),
            expected_write_etag: Some("etag-live-1".to_string()),
            idempotency_key: Some("idem-live-1".to_string()),
            created_at: 101,
            state: "queued".to_string(),
            last_error: None,
            ..Default::default()
        })
        .unwrap();
    let staged_file = storage.paths().staged_dir.join("pch_live_1.bin");
    fs::write(&staged_file, b"unsent-flight-edit").unwrap();
    storage
        .upsert_conflict(&ConflictRecord {
            id: "cnf_live_1".to_string(),
            item_id: item_id.to_string(),
            local_path: "Draft.md".to_string(),
            server_copy_path: Some("conflicts/cnf_live_1.bin".to_string()),
            local_modified_at: Some(102),
            server_modified_at: Some(103),
            server_write_etag: Some("etag-srv-2".to_string()),
            server_content_sha256: None,
            server_device_name: Some("Web".to_string()),
            server_source: Some("web".to_string()),
            reason: "version_conflict".to_string(),
            created_at: 104,
            ..Default::default()
        })
        .unwrap();
    let conflict_file = storage.paths().conflicts_dir.join("cnf_live_1.bin");
    fs::write(&conflict_file, b"server-conflict-copy").unwrap();
    (offline_file, staged_file, conflict_file)
}

#[tokio::test]
#[ignore = "requires compiled outpost binary; run via drive/ci/01-core.sh"]
async fn live_recursive_sync_delta_410_recovery_and_sse_updates() {
    let mut server = LiveOutpostServer::start_and_setup().await;
    let (client, creds) = server.login_drive_device("Linux Sync Box").await;
    let access_token = creds.access_token.expose_secret().to_string();

    // Seed folders + files + a hidden dotfolder (Notes/.obsidian/app.json) on the
    // Storage Backend and trigger rescan to verify show_hidden=true end-to-end.
    let folder_a = server.create_folder(None, "FolderA").await;
    let folder_b = server.create_folder(None, "FolderB").await;
    let notes_dir = server.find_notes_dir();
    fs::create_dir_all(notes_dir.join(".obsidian")).unwrap();
    fs::write(
        notes_dir.join(".obsidian").join("app.json"),
        br#"{"vimMode":true}"#,
    )
    .unwrap();
    server.trigger_rescan().await;

    let mut uploaded_ids = Vec::new();
    for idx in 1..=6 {
        let id = server
            .upload_file(
                Some(&folder_a),
                &format!("file-{idx:02}.txt"),
                format!("payload-{idx}").as_bytes(),
            )
            .await;
        uploaded_ids.push(id);
    }

    let tmp = tempfile::tempdir().unwrap();
    let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
    let account_key = AccountKey::new(
        InstanceUrl::parse(&server.base_url).unwrap(),
        &server.user_id,
    )
    .unwrap();
    let storage = Arc::new(AccountStorage::open(&roots, &account_key).unwrap());
    let local_content = LocalContentStore::new(storage.paths().clone());
    let content_store: Arc<dyn ContentStore> = Arc::new(local_content.clone());
    let os_adapter = Arc::new(RecordingOsAdapter::default());
    let os_adapter_dyn: Arc<dyn OsSyncAdapter> = os_adapter.clone();

    // Verify CACHEDIR.TAG exists ONLY in the disposable cache tier.
    assert!(fs::read_to_string(&storage.paths().cache_tag_path)
        .unwrap()
        .starts_with(CACHEDIR_TAG_SIGNATURE));
    assert!(!storage.paths().data_dir.join("CACHEDIR.TAG").exists());

    // 1. Initial recursive mount with small page limit (2) and deterministic mid-listing
    //    mutations right after FolderA and at least one child have been seen, while later
    //    items remain unpaginated!
    let engine = SyncEngine::with_config(
        client.clone(),
        Arc::clone(&storage),
        Arc::clone(&content_store),
        Arc::clone(&os_adapter_dyn),
        SyncConfig {
            recursive_page_limit: 2,
            delta_page_limit: 50,
            show_hidden: true,
        },
    );

    let mut mutated_mid_listing = false;
    let mut seen_ids = Vec::new();
    let mut later_rename_id = String::new();
    let mut later_move_id = String::new();
    let mut later_trash_id = String::new();
    let added_mid_page_id = Arc::new(Mutex::new(String::new()));

    let initial_batch = engine
        .initial_sync_with_page_hook(&access_token, |page_num, page| {
            for item in &page.items {
                seen_ids.push(item.id.clone());
            }
            let should_mutate = !mutated_mid_listing
                && page.has_more
                && page_num >= 2
                && seen_ids.contains(&folder_a);
            let last_seen = seen_ids.iter().max().cloned().unwrap_or_default();

            let mut target_rename = None;
            let mut target_move = None;
            let mut target_trash = None;
            if should_mutate {
                for id in &uploaded_ids {
                    if id.as_str() <= last_seen.as_str() {
                        continue;
                    }
                    if target_rename.is_none() {
                        target_rename = Some(id.clone());
                    } else if target_move.is_none() {
                        target_move = Some(id.clone());
                    } else if target_trash.is_none() {
                        target_trash = Some(id.clone());
                    }
                }
            }
            let ready = target_rename.is_some() && target_move.is_some() && target_trash.is_some();
            if ready {
                mutated_mid_listing = true;
                later_rename_id = target_rename.clone().unwrap();
                later_move_id = target_move.clone().unwrap();
                later_trash_id = target_trash.clone().unwrap();
            }

            let srv = &server;
            let fa = folder_a.clone();
            let fb = folder_b.clone();
            let added_out = Arc::clone(&added_mid_page_id);
            async move {
                if ready {
                    let r_id = target_rename.unwrap();
                    let m_id = target_move.unwrap();
                    let t_id = target_trash.unwrap();

                    // Rename later-page file to sort lexicographically first.
                    srv.rename_item(&r_id, "000-RenamedFirst.txt").await;
                    // Move another later-page file into FolderB.
                    srv.move_item(&m_id, &fb).await;
                    // Rename FolderA itself after FolderA was already paginated!
                    srv.rename_item(&fa, "FolderARenamed").await;
                    // Soft-trash one later-page file mid-pagination.
                    srv.trash_item(&t_id).await;
                    // Upload a brand-new file mid-pagination.
                    let uploaded_id = srv
                        .upload_file(Some(&fb), "AddedMidPage.txt", b"mid-page-content")
                        .await;
                    *added_out.lock().unwrap() = uploaded_id;
                }
                Ok(())
            }
        })
        .await
        .expect("initial recursive sync + page-1 delta catch-up");
    let added_mid_page_id = added_mid_page_id.lock().unwrap().clone();

    assert!(
        mutated_mid_listing,
        "test must trigger mid-listing mutations"
    );
    assert!(initial_batch.full_snapshot);
    assert!(storage.sync_state().unwrap().snapshot_complete);
    assert!(storage.sync_state().unwrap().cursor_seq > 0);

    // Compare reconciled SQLite snapshot against a fresh full recursive listing from server.
    let mut live_by_id = BTreeMap::new();
    let mut cursor: Option<String> = None;
    loop {
        let p = client
            .list_drive_items_recursive(&access_token, cursor.as_deref(), Some(1000), true)
            .await
            .unwrap();
        for item in p.items {
            live_by_id.insert(item.id.clone(), item);
        }
        if !p.has_more {
            break;
        }
        cursor = p.next_cursor;
    }

    let cached_items = storage.list_remote_items().unwrap();
    assert_eq!(cached_items.len(), live_by_id.len());
    for (id, live) in &live_by_id {
        let got = storage
            .get_remote_item(id)
            .unwrap()
            .unwrap_or_else(|| panic!("missing live item {id} ({}) in cache.sqlite", live.path));
        assert_eq!(got.name, live.name);
        assert_eq!(got.parent_id, live.parent_id);
        assert_eq!(got.path, live.path);
    }

    // Spot-check all five mid-listing mutations + hidden dotfile.
    assert_eq!(
        storage
            .get_remote_item(&later_rename_id)
            .unwrap()
            .unwrap()
            .path,
        "FolderARenamed/000-RenamedFirst.txt"
    );
    assert_eq!(
        storage
            .get_remote_item(&later_move_id)
            .unwrap()
            .unwrap()
            .parent_id,
        folder_b
    );
    assert!(storage.get_remote_item(&later_trash_id).unwrap().is_none());
    assert_eq!(
        storage
            .get_remote_item(&added_mid_page_id)
            .unwrap()
            .unwrap()
            .path,
        "FolderB/AddedMidPage.txt"
    );
    assert!(
        cached_items
            .iter()
            .any(|i| i.path == "Notes/.obsidian/app.json" && i.hidden),
        "expected hidden Notes/.obsidian/app.json in reconciled cache.sqlite: {cached_items:?}"
    );

    // 2. Also prove OsManagedContentStore (Wave 2 macOS / Wave 3 Windows zero-cache seam)
    //    reconciles cleanly against the same live server with zero duplicate byte cache.
    let mac_tmp = tempfile::tempdir().unwrap();
    let mac_roots =
        StorageRoots::from_xdg_dirs(mac_tmp.path().join("cache"), mac_tmp.path().join("data"));
    let mac_storage = Arc::new(AccountStorage::open(&mac_roots, &account_key).unwrap());
    let mac_content: Arc<dyn ContentStore> = Arc::new(OsManagedContentStore);
    let mac_engine = SyncEngine::new(
        client.clone(),
        Arc::clone(&mac_storage),
        mac_content,
        Arc::new(NoopOsSyncAdapter),
    );
    mac_engine.initial_sync(&access_token).await.unwrap();
    assert_eq!(
        mac_storage.list_remote_items().unwrap().len(),
        live_by_id.len()
    );

    // 3. 410 sync_cursor_expired recovery preserving durable state!
    let (offline_file, staged_file, conflict_file) =
        seed_durable_state(&storage, &local_content, &added_mid_page_id);
    let stale_block = storage.paths().blocks_dir.join("stale_item.0.blk");
    fs::write(&stale_block, b"auto-cache-block").unwrap();

    // Create another item on the live server and advance workspace_sync_state.pruned_before_seq
    // strictly above our client's persisted cursor_seq so GET /api/v1/sync/changes returns 410!
    let cursor_before_410 = storage.sync_state().unwrap().cursor_seq;
    let post_prune_file = server
        .upload_file(Some(&folder_b), "AfterPrune.txt", b"after-prune")
        .await;
    {
        let srv_conn = rusqlite::Connection::open(server.outpost_db_path()).unwrap();
        srv_conn
            .busy_timeout(Duration::from_secs(5))
            .expect("set busy_timeout");
        let max_seq: i64 = srv_conn
            .query_row("SELECT MAX(seq) FROM workspace_changes", [], |r| r.get(0))
            .unwrap();
        assert!(max_seq > cursor_before_410);
        let ws_id: String = srv_conn
            .query_row(
                "SELECT workspace_id FROM workspace_changes LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        srv_conn
            .execute(
                "INSERT INTO workspace_sync_state (workspace_id, pruned_before_seq) VALUES (?1, ?2)
                 ON CONFLICT(workspace_id) DO UPDATE SET pruned_before_seq = MAX(pruned_before_seq, excluded.pruned_before_seq)",
                rusqlite::params![ws_id, max_seq],
            )
            .unwrap();
    }

    let recovery = engine
        .sync_delta_or_recover(&access_token)
        .await
        .expect("410 recovery must succeed");
    assert!(
        matches!(recovery, SyncStepResult::RecoveredFromCursorExpired { .. }),
        "expected RecoveredFromCursorExpired, got: {recovery:?}"
    );
    assert!(storage.get_remote_item(&post_prune_file).unwrap().is_some());
    assert!(
        !stale_block.exists(),
        "auto-cache blocks must be cleared on 410 recovery"
    );
    // Durable tier MUST be 100% untouched!
    assert_eq!(
        fs::read(&offline_file).unwrap(),
        b"durable-available-offline-bytes"
    );
    assert_eq!(fs::read(&staged_file).unwrap(), b"unsent-flight-edit");
    assert_eq!(fs::read(&conflict_file).unwrap(), b"server-conflict-copy");
    assert_eq!(storage.list_available_offline_marks().unwrap().len(), 1);
    assert_eq!(storage.list_pending_changes().unwrap().len(), 1);
    assert_eq!(storage.list_conflicts().unwrap().len(), 1);

    // 4. Live SSE updates (`GET /api/v1/events?pillars=drive`): create, rename, and soft-trash.
    let (_step, mut sse_stream) = engine
        .sync_and_open_sse(&access_token)
        .await
        .expect("sync and open live SSE stream");

    let live_file_id = server
        .upload_file(Some(&folder_b), "LiveSSE.txt", b"hello-sse")
        .await;

    // Wait on observable SSE ItemChanged event for live_file_id creation (zero sleep!).
    loop {
        let ev = tokio::time::timeout(SSE_EVENT_TIMEOUT, sse_stream.next_event())
            .await
            .expect("timeout waiting for SSE upload event")
            .expect("SSE read")
            .expect("SSE unexpectedly closed");
        let outcome = engine.apply_sse_event(&access_token, ev).await.unwrap();
        if matches!(outcome, SseEventOutcome::Applied(_))
            && storage.get_remote_item(&live_file_id).unwrap().is_some()
        {
            break;
        }
    }
    assert_eq!(
        storage
            .get_remote_item(&live_file_id)
            .unwrap()
            .unwrap()
            .name,
        "LiveSSE.txt"
    );

    server
        .rename_item(&live_file_id, "LiveSSERenamed.txt")
        .await;
    loop {
        let ev = tokio::time::timeout(SSE_EVENT_TIMEOUT, sse_stream.next_event())
            .await
            .expect("timeout waiting for SSE rename event")
            .expect("SSE read")
            .expect("SSE unexpectedly closed");
        let _ = engine.apply_sse_event(&access_token, ev).await.unwrap();
        if storage
            .get_remote_item(&live_file_id)
            .unwrap()
            .map(|i| i.name == "LiveSSERenamed.txt")
            .unwrap_or(false)
        {
            break;
        }
    }

    server.trash_item(&live_file_id).await;
    loop {
        let ev = tokio::time::timeout(SSE_EVENT_TIMEOUT, sse_stream.next_event())
            .await
            .expect("timeout waiting for SSE delete event")
            .expect("SSE read")
            .expect("SSE unexpectedly closed");
        let _ = engine.apply_sse_event(&access_token, ev).await.unwrap();
        if storage.get_remote_item(&live_file_id).unwrap().is_none() {
            break;
        }
    }

    assert!(
        os_adapter
            .events()
            .iter()
            .any(|e| e.starts_with("reconciled:full=false:")),
        "OsSyncAdapter must observe live SSE tree reconciliations: {:?}",
        os_adapter.events()
    );

    drop(sse_stream);
    let _ = server.child.start_kill();
    let _ = server.child.wait().await;
}

#[tokio::test]
#[ignore = "requires compiled outpost binary; run via drive/ci/01-core.sh"]
async fn live_revocation_wipe_vs_lock_online_sse_and_offline_reconnect() {
    let mut server = LiveOutpostServer::start_and_setup().await;
    let instance_url = InstanceUrl::parse(&server.base_url).unwrap();
    let account_key = AccountKey::new(instance_url.clone(), &server.user_id).unwrap();

    // Helper closure to create an isolated local client environment (keystore + two-tier storage).
    let make_local_env = |creds: &StoredCredentials| {
        let tmp = tempfile::tempdir().unwrap();
        let keystore = FileKeystore::open(
            tmp.path().join("creds.enc"),
            FileKeySource::Passphrase(passphrase_secret("live-revocation-passphrase")),
        )
        .unwrap();
        keystore.save(&account_key, creds).unwrap();
        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let storage = Arc::new(AccountStorage::open(&roots, &account_key).unwrap());
        let local_content = LocalContentStore::new(storage.paths().clone());
        let (offline_file, staged_file, conflict_file) =
            seed_durable_state(&storage, &local_content, "drv_test_1");
        fs::write(storage.paths().blocks_dir.join("drv_test_1.0.blk"), b"blk").unwrap();
        let content_store: Arc<dyn ContentStore> = Arc::new(local_content.clone());
        let os_adapter = Arc::new(RecordingOsAdapter::default());
        let os_adapter_dyn: Arc<dyn OsSyncAdapter> = os_adapter.clone();
        (
            tmp,
            keystore,
            storage,
            local_content,
            content_store,
            os_adapter,
            os_adapter_dyn,
            offline_file,
            staged_file,
            conflict_file,
        )
    };

    // === Case A: Single-device DELETE /api/v1/me/devices/{id} -> online SSE auth.revoked -> verified WIPE ===
    {
        let (client, creds) = server.login_drive_device("Stolen Laptop A").await;
        let family_id = creds.family_id.clone().expect("family_id from exchange");
        let (
            _tmp,
            keystore,
            storage,
            _local_content,
            content_store,
            os_adapter,
            os_adapter_dyn,
            _offline,
            _staged,
            _conflict,
        ) = make_local_env(&creds);

        let engine = SyncEngine::new(
            client.clone(),
            Arc::clone(&storage),
            Arc::clone(&content_store),
            Arc::clone(&os_adapter_dyn),
        );
        let (_step, mut stream) = engine
            .sync_and_open_sse(creds.access_token.expose_secret())
            .await
            .unwrap();

        server.revoke_device(&family_id).await;

        let revoked_reason = loop {
            let ev = tokio::time::timeout(SSE_EVENT_TIMEOUT, stream.next_event())
                .await
                .expect("timeout waiting for SSE auth.revoked")
                .expect("SSE read")
                .expect("SSE closed without auth.revoked");
            if let SseEventOutcome::AuthRevoked { reason } = engine
                .apply_sse_event(creds.access_token.expose_secret(), ev)
                .await
                .unwrap()
            {
                break reason;
            }
        };
        assert_eq!(revoked_reason, "device_revoked");

        let coord = RevocationCoordinator::new(
            &client,
            &keystore,
            &account_key,
            &storage,
            &content_store,
            &os_adapter_dyn,
        );
        let outcome = coord
            .handle_sse_auth_revoked(&revoked_reason)
            .await
            .expect("handle SSE auth.revoked");
        assert_eq!(
            outcome,
            RevocationOutcome::Executed {
                decision: RevocationDecision {
                    action: RevocationAction::Wipe,
                    server_confirmed: true,
                },
                trigger_reason: Some("device_revoked".to_string()),
            }
        );

        assert_eq!(keystore.load(&account_key).unwrap(), None);
        assert!(!storage.paths().cache_dir.exists());
        assert!(!storage.paths().data_dir.exists());
        assert!(os_adapter
            .events()
            .contains(&"wiped:device_revoked".to_string()));
    }

    // === Case B: Bulk POST /api/v1/me/devices/sign-out-others -> online SSE auth.revoked -> verified LOCK ===
    {
        let (client, creds) = server.login_drive_device("Flight Laptop B").await;
        let (
            _tmp,
            keystore,
            storage,
            local_content,
            content_store,
            os_adapter,
            os_adapter_dyn,
            offline_file,
            staged_file,
            conflict_file,
        ) = make_local_env(&creds);

        let engine = SyncEngine::new(
            client.clone(),
            Arc::clone(&storage),
            Arc::clone(&content_store),
            Arc::clone(&os_adapter_dyn),
        );
        let (_step, mut stream) = engine
            .sync_and_open_sse(creds.access_token.expose_secret())
            .await
            .unwrap();

        server.sign_out_other_devices().await;

        let revoked_reason = loop {
            let ev = tokio::time::timeout(SSE_EVENT_TIMEOUT, stream.next_event())
                .await
                .expect("timeout waiting for bulk_devices_revoked SSE")
                .expect("SSE read")
                .expect("SSE closed without auth.revoked");
            if let SseEventOutcome::AuthRevoked { reason } = engine
                .apply_sse_event(creds.access_token.expose_secret(), ev)
                .await
                .unwrap()
            {
                break reason;
            }
        };
        assert_eq!(revoked_reason, "bulk_devices_revoked");

        let coord = RevocationCoordinator::new(
            &client,
            &keystore,
            &account_key,
            &storage,
            &content_store,
            &os_adapter_dyn,
        );
        let outcome = coord
            .handle_sse_auth_revoked(&revoked_reason)
            .await
            .expect("handle bulk sign-out lock");
        assert_eq!(
            outcome,
            RevocationOutcome::Executed {
                decision: RevocationDecision {
                    action: RevocationAction::Lock,
                    server_confirmed: true,
                },
                trigger_reason: Some("bulk_devices_revoked".to_string()),
            }
        );

        // Lock drops creds, disposable cache, and synced offline bytes,
        // while preserving marks, Pending Changes (+ staged), and conflicts (+ server copy)!
        assert_eq!(keystore.load(&account_key).unwrap(), None);
        assert!(!storage.paths().cache_dir.exists());
        assert!(!offline_file.exists());
        assert!(!local_content.has_offline_bytes("drv_test_1").unwrap());
        assert!(storage.lock_status().unwrap().locked);
        assert_eq!(storage.list_available_offline_marks().unwrap().len(), 1);
        assert_eq!(storage.list_pending_changes().unwrap().len(), 1);
        assert_eq!(fs::read(&staged_file).unwrap(), b"unsent-flight-edit");
        assert_eq!(storage.list_conflicts().unwrap().len(), 1);
        assert_eq!(fs::read(&conflict_file).unwrap(), b"server-conflict-copy");
        assert!(os_adapter
            .events()
            .contains(&"locked:bulk_devices_revoked".to_string()));
    }

    // === Case C: Offline laptop locked via sign-out-others then upgraded via POST /api/v1/me/devices/{id}/wipe -> WIPE ===
    {
        let (client, creds) = server.login_drive_device("Offline Stolen Laptop C").await;
        let family_id = creds.family_id.clone().expect("family_id");
        let (
            _tmp,
            keystore,
            storage,
            _local_content,
            content_store,
            os_adapter,
            os_adapter_dyn,
            _offline,
            _staged,
            _conflict,
        ) = make_local_env(&creds);

        // Bulk sign-out locks the offline device; verify it appears as status="locked".
        server.sign_out_other_devices().await;
        let devices = server.list_devices().await;
        assert!(
            devices.iter().any(|d| d["id"].as_str() == Some(&family_id)
                && d["kind"].as_str() == Some("drive")
                && d["status"].as_str() == Some("locked")),
            "expected locked drive device {family_id} in GET /api/v1/me/devices: {devices:?}"
        );

        // Admin/User clicks Remote wipe on the locked device!
        server.wipe_locked_device(&family_id).await;

        // Offline laptop reconnects and attempts refresh_and_persist.
        let refresh_err = refresh_and_persist(&client, &keystore, &account_key)
            .await
            .expect_err("wiped laptop refresh must return 400 invalid_grant");
        let revocation_action = match refresh_err {
            DriveError::OAuthInvalidGrant {
                revocation_action, ..
            } => revocation_action,
            other => panic!("expected OAuthInvalidGrant, got {other:?}"),
        };
        assert_eq!(revocation_action, Some(RevocationAction::Wipe));

        let coord = RevocationCoordinator::new(
            &client,
            &keystore,
            &account_key,
            &storage,
            &content_store,
            &os_adapter_dyn,
        );
        let outcome = coord
            .handle_refresh_invalid_grant(revocation_action, Some("remote_wipe"))
            .unwrap();
        assert_eq!(
            outcome,
            RevocationOutcome::Executed {
                decision: RevocationDecision {
                    action: RevocationAction::Wipe,
                    server_confirmed: true,
                },
                trigger_reason: Some("remote_wipe".to_string()),
            }
        );
        assert_eq!(keystore.load(&account_key).unwrap(), None);
        assert!(!storage.paths().cache_dir.exists());
        assert!(!storage.paths().data_dir.exists());
        assert!(os_adapter
            .events()
            .contains(&"wiped:remote_wipe".to_string()));
    }

    // === Case D: Offline laptop reconnecting after >90-day notice pruning -> defaults safely to LOCK ===
    {
        let (client, creds) = server.login_drive_device("Ancient Offline Laptop D").await;
        let family_id = creds.family_id.clone().expect("family_id");
        let (
            _tmp,
            keystore,
            storage,
            _local_content,
            content_store,
            os_adapter,
            os_adapter_dyn,
            offline_file,
            staged_file,
            conflict_file,
        ) = make_local_env(&creds);

        server.revoke_device(&family_id).await;
        // Simulate 90-day maintenance pruning of oauth_drive_revocations for this family.
        {
            let srv_conn = rusqlite::Connection::open(server.outpost_db_path()).unwrap();
            srv_conn
                .busy_timeout(Duration::from_secs(5))
                .expect("set busy_timeout");
            srv_conn
                .execute(
                    "DELETE FROM oauth_drive_revocation_tokens WHERE family_id = ?1",
                    rusqlite::params![&family_id],
                )
                .unwrap();
            srv_conn
                .execute(
                    "DELETE FROM oauth_drive_revocations WHERE family_id = ?1",
                    rusqlite::params![&family_id],
                )
                .unwrap();
        }

        let refresh_err = refresh_and_persist(&client, &keystore, &account_key)
            .await
            .expect_err("pruned dead refresh must still return 400 invalid_grant");
        let revocation_action = match refresh_err {
            DriveError::OAuthInvalidGrant {
                revocation_action, ..
            } => revocation_action,
            other => panic!("expected OAuthInvalidGrant, got {other:?}"),
        };
        assert_eq!(revocation_action, None);

        let coord = RevocationCoordinator::new(
            &client,
            &keystore,
            &account_key,
            &storage,
            &content_store,
            &os_adapter_dyn,
        );
        let outcome = coord
            .handle_refresh_invalid_grant(revocation_action, None)
            .unwrap();
        assert_eq!(
            outcome,
            RevocationOutcome::Executed {
                decision: RevocationDecision {
                    action: RevocationAction::Lock,
                    server_confirmed: false,
                },
                trigger_reason: None,
            }
        );

        assert_eq!(keystore.load(&account_key).unwrap(), None);
        assert!(!storage.paths().cache_dir.exists());
        assert!(!offline_file.exists());
        assert!(storage.lock_status().unwrap().locked);
        assert_eq!(storage.list_available_offline_marks().unwrap().len(), 1);
        assert_eq!(fs::read(&staged_file).unwrap(), b"unsent-flight-edit");
        assert_eq!(fs::read(&conflict_file).unwrap(), b"server-conflict-copy");
        assert!(os_adapter.events().contains(&"locked:".to_string()));
    }

    let _ = server.child.start_kill();
    let _ = server.child.wait().await;
}

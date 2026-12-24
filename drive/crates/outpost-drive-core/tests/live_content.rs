//! End-to-end live-TLS integration tests for `ContentCache` against a compiled
//! local `outpost` binary over direct HTTPS with a custom test CA (Ticket #1288 / ADR-0039).
//!
//! Marked `#[ignore]` so `cargo test --workspace` runs fast unit tests without a Go
//! toolchain; `drive/ci/01-core.sh` builds `./cmd/outpost` once and runs these tests via
//! `-- --ignored --nocapture`.
//!
//! Synchronizes strictly on observable stdout log events (`"listening with TLS"`),
//! `/readyz`, HTTP responses, and injectable `FilesystemStats` / `Clock` — ZERO
//! `sleep` / fixed wall-clock waits.
//!
//! Covers:
//! 1. 256 KiB HTTP `Range` sparse block caching (partial header read leaves `online_only`
//!    in `OnlineOnly`; full read transitions to `Cached`; 0-byte files handled cleanly).
//! 2. Dynamic 20% cap + 1 GiB free-disk floor + 15-minute recalculation + pure LRU
//!    eviction strictly from auto-cache (never counting or evicting `Available Offline`
//!    or staged `Pending Changes`).
//! 3. Online freshness verification on open (`content_sha256` / `write_etag`) invalidating
//!    stale blocks transparently vs. offline fallback serving the last cached version.
//! 4. Durable `Available Offline` bytes in `$XDG_DATA_HOME/.../offline/` surviving complete
//!    `$XDG_CACHE_HOME` wipes, recursive folder marks syncing existing + newly added
//!    remote children + `.obsidian/` while skipping built-in ignored junk/swap/`.git/`,
//!    proactive refresh on remote edits, post-`410` stale offline file deletion, and
//!    prioritized `sync now [path]`.
//! 5. Unified `Free Up Space`: global clears auto-cache only and preserves `Available Offline`;
//!    per-item/folder refuses when unsent `Pending Changes` exist, otherwise unmarks
//!    recursively and evicts back to `OnlineOnly`.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::fs;
use std::net::TcpListener as StdTcpListener;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use outpost_drive_core::adapter::{ContentStore, NoopOsSyncAdapter, OsSyncAdapter};
use outpost_drive_core::auth::{BrowserOpener, LoginMode, LoginOptions, PendingLogin};
use outpost_drive_core::config::{AccountKey, DeviceMetadata, DriveClientConfig, InstanceUrl};
use outpost_drive_core::content::{
    AutoCacheCap, CacheConfig, Clock, ContentCache, FilesystemStats, ItemHydrationState, ReadMode,
    CACHE_BLOCK_SIZE, DEFAULT_CAP_RECALC_INTERVAL, FREE_DISK_FLOOR_BYTES,
};
use outpost_drive_core::http::DriveHttpClient;
use outpost_drive_core::ignore::is_ignored_path;
use outpost_drive_core::keystore::StoredCredentials;
use outpost_drive_core::storage::{AccountStorage, PendingChangeRecord, StorageRoots};
use outpost_drive_core::sync::{SyncEngine, SyncStepResult};
use outpost_drive_core::tls::build_tls_client_config;
use outpost_drive_core::DriveError;
use rcgen::{BasicConstraints, CertificateParams, DnType, IsCa, KeyPair};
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

struct ControlledFsStats {
    free_bytes: AtomicU64,
}

impl ControlledFsStats {
    fn new(free_bytes: u64) -> Self {
        Self {
            free_bytes: AtomicU64::new(free_bytes),
        }
    }

    fn set(&self, free_bytes: u64) {
        self.free_bytes.store(free_bytes, Ordering::SeqCst);
    }
}

impl FilesystemStats for ControlledFsStats {
    fn available_bytes(&self, _path: &Path) -> outpost_drive_core::Result<u64> {
        Ok(self.free_bytes.load(Ordering::SeqCst))
    }
}

struct ControlledClock {
    now: AtomicI64,
}

impl ControlledClock {
    fn new(now: i64) -> Self {
        Self {
            now: AtomicI64::new(now),
        }
    }

    fn advance(&self, secs: i64) {
        self.now.fetch_add(secs, Ordering::SeqCst);
    }
}

impl Clock for ControlledClock {
    fn now_unix_secs(&self) -> i64 {
        self.now.load(Ordering::SeqCst)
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
                "email": "drive-content-test@example.test",
                "username": "drivecontent",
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

    async fn upload_file(
        &self,
        parent_id: Option<&str>,
        name: &str,
        bytes: &[u8],
        if_match_replace: Option<&str>,
    ) -> (String, String) {
        let mut url = Url::parse(&format!("{}/api/v1/drive/items/upload", self.base_url)).unwrap();
        {
            let mut q = url.query_pairs_mut();
            q.append_pair("name", name);
            if let Some(pid) = parent_id {
                q.append_pair("parent_id", pid);
            }
            if if_match_replace.is_some() {
                q.append_pair("collision", "replace");
            }
        }
        let mut req = self
            .browser
            .post(url)
            .header("Cookie", &self.session_cookie)
            .header("Origin", &self.base_url)
            .header("Content-Type", "application/octet-stream");
        if let Some(etag) = if_match_replace {
            req = req.header("If-Match", etag);
        }
        let resp = req.body(bytes.to_vec()).send().await.unwrap();
        assert!(
            resp.status() == reqwest::StatusCode::CREATED
                || resp.status() == reqwest::StatusCode::OK,
            "upload {name} failed: {}",
            resp.status()
        );
        let v: serde_json::Value = resp.json().await.unwrap();
        let id = v["id"].as_str().unwrap().to_string();
        let write_etag = v["write_etag"]
            .as_str()
            .or_else(|| v["etag"].as_str())
            .unwrap_or_default()
            .to_string();
        (id, write_etag)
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
    let built = temp_dir.join("outpost-live-content-bin");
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
        .push(DnType::CommonName, "Outpost Live Content Test CA");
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

fn patterned_bytes(len: usize, seed: u8) -> Vec<u8> {
    (0..len)
        .map(|i| seed.wrapping_add((i % 251) as u8))
        .collect()
}

#[tokio::test]
#[ignore = "requires compiled outpost binary; run via drive/ci/01-core.sh"]
async fn live_range_block_cache_lru_freshness_available_offline_free_up_space_and_ignore() {
    let mut server = LiveOutpostServer::start_and_setup().await;
    let (client, creds) = server.login_drive_device("Linux Content Cache Box").await;
    let access_token = creds.access_token.expose_secret().to_string();

    // Seed Drive tree on live Outpost server.
    let projects_id = server.create_folder(None, "Projects").await;
    let urgent_id = server.create_folder(None, "Urgent").await;

    let big_bytes = patterned_bytes((CACHE_BLOCK_SIZE as usize) * 2 + 4096, 17);
    let (big_id, _) = server
        .upload_file(None, "large-media.bin", &big_bytes, None)
        .await;
    let (empty_id, _) = server.upload_file(None, "empty.txt", &[], None).await;

    let fresh_v1 = b"freshness-check-version-1".to_vec();
    let fresh_v2 = b"freshness-check-version-2-updated-on-server".to_vec();
    let (fresh_id, fresh_v1_etag) = server.upload_file(None, "Fresh.txt", &fresh_v1, None).await;

    let lru_a_bytes = patterned_bytes(CACHE_BLOCK_SIZE as usize, 31);
    let lru_b_bytes = patterned_bytes(CACHE_BLOCK_SIZE as usize, 41);
    let lru_c_bytes = patterned_bytes(CACHE_BLOCK_SIZE as usize, 51);
    let (lru_a_id, _) = server
        .upload_file(None, "lru-a.bin", &lru_a_bytes, None)
        .await;
    let (lru_b_id, _) = server
        .upload_file(None, "lru-b.bin", &lru_b_bytes, None)
        .await;
    let (lru_c_id, _) = server
        .upload_file(None, "lru-c.bin", &lru_c_bytes, None)
        .await;

    let proj_doc1_v1 = b"project-doc-1-v1".to_vec();
    let (proj_doc1_id, proj_doc1_v1_etag) = server
        .upload_file(Some(&projects_id), "doc1.md", &proj_doc1_v1, None)
        .await;
    let urgent_doc_bytes = b"urgent-priority-file".to_vec();
    let (urgent_doc_id, _) = server
        .upload_file(Some(&urgent_id), "priority.md", &urgent_doc_bytes, None)
        .await;

    // Seed .obsidian/ dotfiles (MUST sync) + built-in ignored junk/.git/swap files on disk
    // under Notes/ and trigger a rescan so the live server indexes them.
    let notes_dir = server.find_notes_dir();
    fs::create_dir_all(notes_dir.join(".obsidian")).unwrap();
    fs::write(
        notes_dir.join(".obsidian").join("app.json"),
        br#"{"vimMode":true}"#,
    )
    .unwrap();
    fs::write(
        notes_dir.join(".obsidian").join(".nested-dot"),
        b"obsidian-hidden",
    )
    .unwrap();
    fs::create_dir_all(notes_dir.join(".git")).unwrap();
    fs::write(
        notes_dir.join(".git").join("HEAD"),
        b"ref: refs/heads/main\n",
    )
    .unwrap();
    fs::write(notes_dir.join(".DS_Store"), b"mac-junk").unwrap();
    fs::write(notes_dir.join("notes.md.swp"), b"vim-swap").unwrap();
    fs::write(notes_dir.join(".~lock.sheet.ods#"), b"lo-lock").unwrap();
    fs::write(notes_dir.join("#autosave.md#"), b"emacs-autosave").unwrap();
    fs::write(notes_dir.join("backup.md~"), b"tilde-backup").unwrap();
    server.trigger_rescan().await;

    let tmp = tempfile::tempdir().unwrap();
    let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
    let account_key = AccountKey::new(
        InstanceUrl::parse(&server.base_url).unwrap(),
        &server.user_id,
    )
    .unwrap();
    let storage = Arc::new(AccountStorage::open(&roots, &account_key).unwrap());

    // Start with plenty of mocked free disk (20 GiB) and default 20% cap.
    let fs_stats = Arc::new(ControlledFsStats::new(20 * FREE_DISK_FLOOR_BYTES));
    let clock = Arc::new(ControlledClock::new(10_000));
    let cache = Arc::new(
        ContentCache::with_providers(
            client.clone(),
            Arc::clone(&storage),
            CacheConfig::default(),
            fs_stats.clone(),
            clock.clone(),
        )
        .unwrap(),
    );
    let content_store: Arc<dyn ContentStore> = cache.clone();
    let os_adapter: Arc<dyn OsSyncAdapter> = Arc::new(NoopOsSyncAdapter);
    let engine = SyncEngine::new(
        client.clone(),
        Arc::clone(&storage),
        content_store,
        os_adapter,
    );
    engine.initial_sync(&access_token).await.unwrap();

    // 1. 256 KiB Range sparse block caching + 0-byte file:
    let hdr = cache
        .read_range(
            &big_id,
            0,
            128,
            ReadMode::Online {
                access_token: &access_token,
            },
        )
        .await
        .unwrap();
    assert_eq!(hdr, big_bytes[..128]);
    assert_eq!(cache.cached_block_indices(&big_id).unwrap(), vec![0]);
    assert_eq!(
        cache.item_state(&big_id).unwrap(),
        ItemHydrationState::OnlineOnly,
        "partial header read MUST leave file in OnlineOnly state"
    );

    let tail = cache
        .read_range(
            &big_id,
            CACHE_BLOCK_SIZE,
            big_bytes.len() - (CACHE_BLOCK_SIZE as usize),
            ReadMode::Online {
                access_token: &access_token,
            },
        )
        .await
        .unwrap();
    assert_eq!(tail, big_bytes[CACHE_BLOCK_SIZE as usize..]);
    assert_eq!(cache.cached_block_indices(&big_id).unwrap(), vec![0, 1, 2]);
    assert_eq!(
        cache.item_state(&big_id).unwrap(),
        ItemHydrationState::Cached
    );

    // 0-byte file works cleanly online & offline.
    assert!(cache
        .read_range(
            &empty_id,
            0,
            64,
            ReadMode::Online {
                access_token: &access_token,
            },
        )
        .await
        .unwrap()
        .is_empty());
    assert!(cache
        .read_range(&empty_id, 0, 64, ReadMode::Offline)
        .await
        .unwrap()
        .is_empty());

    // 2. Online freshness invalidation vs. offline serving:
    assert_eq!(
        cache
            .read_range(
                &fresh_id,
                0,
                1024,
                ReadMode::Online {
                    access_token: &access_token,
                },
            )
            .await
            .unwrap(),
        fresh_v1
    );
    // Replace Fresh.txt remotely on live Outpost!
    server
        .upload_file(None, "Fresh.txt", &fresh_v2, Some(&fresh_v1_etag))
        .await;
    // Offline MUST still serve v1 cleanly!
    assert_eq!(
        cache
            .read_range(&fresh_id, 0, 1024, ReadMode::Offline)
            .await
            .unwrap(),
        fresh_v1
    );
    // Online open MUST verify server metadata, invalidate cached blocks, and serve v2!
    assert_eq!(
        cache
            .read_range(
                &fresh_id,
                0,
                1024,
                ReadMode::Online {
                    access_token: &access_token,
                },
            )
            .await
            .unwrap(),
        fresh_v2
    );

    // 3. Durable Available Offline, recursive folder marks, prioritized `sync now [path]`,
    //    and built-in ignore list (.obsidian synced; .git/junk/swap skipped):
    cache.mark_available_offline_by_path("Projects").unwrap();
    cache.mark_available_offline_by_path("Urgent").unwrap();
    cache.mark_available_offline_by_path("Notes").unwrap();

    let sync_rep = cache.sync_now(&access_token, Some("Urgent")).await.unwrap();
    assert_eq!(
        sync_rep.downloaded_ids.first().map(String::as_str),
        Some(urgent_doc_id.as_str()),
        "sync now Urgent must prioritize Urgent/ items first: {:?}",
        sync_rep.downloaded_ids
    );
    assert!(cache.has_offline_bytes(&proj_doc1_id).unwrap());

    let obs_app = storage
        .get_remote_item_by_path("Notes/.obsidian/app.json")
        .unwrap()
        .expect("Notes/.obsidian/app.json indexed");
    let obs_nested = storage
        .get_remote_item_by_path("Notes/.obsidian/.nested-dot")
        .unwrap()
        .expect("Notes/.obsidian/.nested-dot indexed");
    assert!(!is_ignored_path(&obs_app.path));
    assert!(!is_ignored_path(&obs_nested.path));
    assert!(cache.has_offline_bytes(&obs_app.id).unwrap());
    assert!(cache.has_offline_bytes(&obs_nested.id).unwrap());

    for ignored_rel in [
        "Notes/.git/HEAD",
        "Notes/.DS_Store",
        "Notes/notes.md.swp",
        "Notes/.~lock.sheet.ods#",
        "Notes/#autosave.md#",
        "Notes/backup.md~",
    ] {
        assert!(is_ignored_path(ignored_rel));
        if let Some(item) = storage.get_remote_item_by_path(ignored_rel).unwrap() {
            assert!(
                !cache.has_offline_bytes(&item.id).unwrap(),
                "ignored path {ignored_rel} must NOT be synced Available Offline"
            );
        }
    }

    // 4. Remote folder update: new child + edited file in Projects/ proactively sync!
    let proj_doc2_bytes = b"newly-added-remote-child".to_vec();
    let (proj_doc2_id, _) = server
        .upload_file(Some(&projects_id), "doc2.md", &proj_doc2_bytes, None)
        .await;
    let proj_doc1_v2 = b"project-doc-1-v2-refreshed".to_vec();
    server
        .upload_file(
            Some(&projects_id),
            "doc1.md",
            &proj_doc1_v2,
            Some(&proj_doc1_v1_etag),
        )
        .await;

    let delta_step = engine.sync_delta_or_recover(&access_token).await.unwrap();
    let delta_batch = match delta_step {
        SyncStepResult::Delta(b) => b,
        other => panic!("expected incremental delta, got {other:?}"),
    };
    let refresh_rep = cache
        .reconcile_after_tree_sync(&access_token, &delta_batch)
        .await
        .unwrap();
    assert!(refresh_rep.downloaded_ids.contains(&proj_doc2_id));
    assert!(refresh_rep.downloaded_ids.contains(&proj_doc1_id));
    assert_eq!(
        cache
            .read_range(&proj_doc1_id, 0, 1024, ReadMode::Offline)
            .await
            .unwrap(),
        proj_doc1_v2
    );
    assert_eq!(
        cache
            .read_range(&proj_doc2_id, 0, 1024, ReadMode::Offline)
            .await
            .unwrap(),
        proj_doc2_bytes
    );

    // 5. Dynamic 20% cap + 1 GiB disk-floor LRU eviction (using a 2-block cap cache on the
    //    same live server, proving Available Offline & staged Pending Changes are NEVER evicted):
    let staged_payload = storage.paths().staged_dir.join("pch_live.bin");
    fs::write(&staged_payload, b"staged-unsent-edit").unwrap();
    let tight_fs = Arc::new(ControlledFsStats::new(10 * FREE_DISK_FLOOR_BYTES));
    let tight_clock = Arc::new(ControlledClock::new(20_000));
    let tight_cache = ContentCache::with_providers(
        client.clone(),
        Arc::clone(&storage),
        CacheConfig {
            cap: AutoCacheCap::FixedBytes(CACHE_BLOCK_SIZE * 2),
            free_disk_floor_bytes: FREE_DISK_FLOOR_BYTES,
            cap_recalc_interval: DEFAULT_CAP_RECALC_INTERVAL,
            show_hidden: true,
        },
        tight_fs.clone(),
        tight_clock.clone(),
    )
    .unwrap();
    tight_cache.free_up_space_global().unwrap();

    tight_cache
        .read_range(
            &lru_a_id,
            0,
            CACHE_BLOCK_SIZE as usize,
            ReadMode::Online {
                access_token: &access_token,
            },
        )
        .await
        .unwrap();
    tight_clock.advance(1);
    tight_cache
        .read_range(
            &lru_b_id,
            0,
            CACHE_BLOCK_SIZE as usize,
            ReadMode::Online {
                access_token: &access_token,
            },
        )
        .await
        .unwrap();
    // Touch lru_a so lru_b is evicted when lru_c arrives.
    tight_clock.advance(1);
    tight_cache
        .read_range(&lru_a_id, 0, 16, ReadMode::Offline)
        .await
        .unwrap();
    tight_clock.advance(1);
    tight_cache
        .read_range(
            &lru_c_id,
            0,
            CACHE_BLOCK_SIZE as usize,
            ReadMode::Online {
                access_token: &access_token,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        tight_cache.auto_cache_bytes().unwrap(),
        CACHE_BLOCK_SIZE * 2
    );
    assert!(tight_cache
        .cached_block_indices(&lru_b_id)
        .unwrap()
        .is_empty());
    assert_eq!(
        tight_cache.cached_block_indices(&lru_a_id).unwrap(),
        vec![0]
    );
    assert_eq!(
        tight_cache.cached_block_indices(&lru_c_id).unwrap(),
        vec![0]
    );
    assert!(tight_cache.has_offline_bytes(&proj_doc1_id).unwrap());
    assert!(staged_payload.is_file());

    // Drop free disk below 1 GiB floor -> advance 15 min -> eviction clears auto-cache,
    // Available Offline and staged Pending Changes stay intact!
    tight_fs.set(512 * 1024 * 1024);
    tight_clock.advance(15 * 60);
    let ev = tight_cache.evict_auto_cache().unwrap();
    assert!(ev.cap_snapshot.auto_cache_paused);
    assert_eq!(ev.remaining_auto_cache_bytes, 0);
    assert!(tight_cache.has_offline_bytes(&proj_doc1_id).unwrap());
    assert!(staged_payload.is_file());

    // 6. Complete $XDG_CACHE_HOME wipe: Available Offline bytes MUST survive and read offline!
    drop(engine);
    drop(cache);
    drop(tight_cache);
    drop(storage);
    fs::remove_dir_all(&roots.cache_root).unwrap();

    let storage2 = Arc::new(AccountStorage::open(&roots, &account_key).unwrap());
    let cache2 = Arc::new(
        ContentCache::with_providers(
            client.clone(),
            Arc::clone(&storage2),
            CacheConfig::default(),
            Arc::new(ControlledFsStats::new(20 * FREE_DISK_FLOOR_BYTES)),
            Arc::new(ControlledClock::new(30_000)),
        )
        .unwrap(),
    );
    assert_eq!(
        cache2
            .read_range(&proj_doc1_id, 0, 1024, ReadMode::Offline)
            .await
            .unwrap(),
        proj_doc1_v2
    );
    assert_eq!(
        cache2
            .read_range(&urgent_doc_id, 0, 1024, ReadMode::Offline)
            .await
            .unwrap(),
        urgent_doc_bytes
    );

    // 7. Post-410 stale offline file reconciliation: trash Urgent/priority.md on live server,
    //    force 410 sync_cursor_expired, recover, and reconcile -> stale offline file deleted!
    let engine2 = SyncEngine::new(
        client.clone(),
        Arc::clone(&storage2),
        cache2.clone(),
        Arc::new(NoopOsSyncAdapter),
    );
    engine2.initial_sync(&access_token).await.unwrap();
    server.trash_item(&urgent_doc_id).await;
    {
        let srv_conn = rusqlite::Connection::open(server.outpost_db_path()).unwrap();
        srv_conn
            .busy_timeout(Duration::from_secs(5))
            .expect("busy_timeout");
        let max_seq: i64 = srv_conn
            .query_row("SELECT MAX(seq) FROM workspace_changes", [], |r| r.get(0))
            .unwrap();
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
    let rec_step = engine2.sync_delta_or_recover(&access_token).await.unwrap();
    let rec_batch = match rec_step {
        SyncStepResult::RecoveredFromCursorExpired { batch, .. } => batch,
        other => panic!("expected 410 recovery, got {other:?}"),
    };
    let post_410_rep = cache2
        .reconcile_after_tree_sync(&access_token, &rec_batch)
        .await
        .unwrap();
    assert!(post_410_rep.pruned_ids.contains(&urgent_doc_id));
    assert!(!cache2.has_offline_bytes(&urgent_doc_id).unwrap());
    assert!(cache2.has_offline_bytes(&proj_doc1_id).unwrap());

    // 8. Unified Free Up Space: global preserves Available Offline; per-folder refuses when
    //    Pending Changes exist and otherwise evicts back to OnlineOnly!
    cache2
        .read_range(
            &fresh_id,
            0,
            1024,
            ReadMode::Online {
                access_token: &access_token,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        cache2.item_state(&fresh_id).unwrap(),
        ItemHydrationState::Cached
    );
    let global_rep = cache2.free_up_space_global().unwrap();
    assert!(global_rep.freed_auto_cache_bytes > 0);
    assert_eq!(global_rep.freed_offline_bytes, 0);
    assert_eq!(
        cache2.item_state(&fresh_id).unwrap(),
        ItemHydrationState::OnlineOnly
    );
    assert!(cache2.has_offline_bytes(&proj_doc1_id).unwrap());

    storage2
        .upsert_pending_change(&PendingChangeRecord {
            id: "pch_block_projects".to_string(),
            item_id: Some(proj_doc1_id.clone()),
            parent_id: Some(projects_id.clone()),
            op: "upload".to_string(),
            payload_path: Some("staged/pch_live.bin".to_string()),
            expected_write_etag: None,
            idempotency_key: Some("idem-live".to_string()),
            created_at: 30_001,
            state: "queued".to_string(),
            last_error: None,
            ..Default::default()
        })
        .unwrap();
    let blocked = cache2
        .free_up_space_path("Projects")
        .expect_err("Pending Changes under Projects must block Free Up Space");
    assert!(matches!(
        blocked,
        DriveError::FreeUpSpaceBlocked {
            pending_changes: 1,
            conflicts: 0,
            ..
        }
    ));
    assert!(cache2.has_offline_bytes(&proj_doc1_id).unwrap());

    // Notes/ has no Pending Changes -> per-folder Free Up Space unmarks & evicts cleanly!
    let notes_freed = cache2.free_up_space_path("Notes").unwrap();
    assert!(notes_freed.unmarked_items >= 1);
    assert!(notes_freed.freed_offline_bytes > 0);
    assert!(!cache2.has_offline_bytes(&obs_app.id).unwrap());
    assert_eq!(
        cache2.item_state(&obs_app.id).unwrap(),
        ItemHydrationState::OnlineOnly
    );

    let _ = server.child.start_kill();
    let _ = server.child.wait().await;
}

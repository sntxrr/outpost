//! End-to-end live-TLS integration tests for Ticket #1291 against a compiled local
//! `outpost` binary over direct HTTPS with a custom test CA on BOTH:
//!   1. **Local Disk** Storage Backend
//!   2. **fake-S3** (`cmd/outpost-fakes3`) Storage Backend (exercising async S3 `202 Accepted` jobs)
//!
//! Marked `#[ignore]` so `cargo test --workspace` runs fast unit tests without a Go
//! toolchain; `drive/ci/01-core.sh` builds `./cmd/outpost` and `./cmd/outpost-fakes3`
//! and runs these tests via `-- --ignored --nocapture`.
//!
//! Synchronizes strictly on observable stdout JSON events (`"listening"`, `"listening with TLS"`),
//! `/readyz`, HTTP responses, and SSE frames (`job.updated`, `auth.revoked`) — ZERO `sleep`
//! or fixed wall-clock waits.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::fs;
use std::net::TcpListener as StdTcpListener;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use outpost_drive_core::adapter::{ContentStore, LocalContentStore, NoopOsSyncAdapter};
use outpost_drive_core::auth::{BrowserOpener, LoginMode, LoginOptions, PendingLogin};
use outpost_drive_core::config::{AccountKey, DeviceMetadata, DriveClientConfig, InstanceUrl};
use outpost_drive_core::content::{CacheConfig, Clock, ContentCache, ReadMode};
use outpost_drive_core::http::DriveHttpClient;
use outpost_drive_core::keystore::{
    passphrase_secret, CredentialStore, FileKeySource, FileKeystore, StoredCredentials,
};
use outpost_drive_core::offline::{
    ConflictResolution, ConflictResolutionOutcome, OfflineWriteEngine, ReplayConfig,
    ReplayStepOutcome, TrashImpactResolution, CONFLICT_REASON_EDIT_VS_REMOTE_DELETE,
    CONFLICT_REASON_TRASH_SHARE_LINK_IMPACT, CONFLICT_REASON_VERSION, OP_EDIT,
};
use outpost_drive_core::revocation::{
    reconcile_accounts_on_sign_in, RevocationCoordinator, RevocationOutcome,
};
use outpost_drive_core::sse::SseEvent;
use outpost_drive_core::storage::{AccountStorage, StorageRoots};
use outpost_drive_core::sync::SyncEngine;
use outpost_drive_core::tls::build_tls_client_config;
use outpost_drive_core::RevocationAction;
use rcgen::{BasicConstraints, CertificateParams, DnType, IsCa, KeyPair};
use reqwest::Method;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use url::Url;

const MAX_PORT_BIND_ATTEMPTS: usize = 3;
const SSE_EVENT_TIMEOUT: Duration = Duration::from_secs(20);
// Fixed UTC date 2026-12-23T12:00:00Z for deterministic Keep Both conflict filenames.
const FIXED_TEST_TIMESTAMP: i64 = 1_798_027_200;

struct FixedTestClock(i64);
impl Clock for FixedTestClock {
    fn now_unix_secs(&self) -> i64 {
        self.0
    }
}

struct NeverOpenBrowser;
impl BrowserOpener for NeverOpenBrowser {
    fn open_url(&self, _url: &str) -> outpost_drive_core::Result<()> {
        panic!("--no-browser mode must never invoke BrowserOpener");
    }
}

struct FakeS3Process {
    child: Child,
    url: String,
    region: String,
    access_key: String,
    secret_key: String,
    bucket: String,
}

impl Drop for FakeS3Process {
    fn drop(&mut self) {
        let _ = self.child.start_kill();
    }
}

impl FakeS3Process {
    async fn start(temp_dir: &Path, bucket: &str) -> Self {
        let bin = resolve_fakes3_binary(temp_dir);
        let mut child = Command::new(&bin)
            .args(["-buckets", bucket])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .expect("spawn outpost-fakes3");
        let stdout = child.stdout.take().expect("capture outpost-fakes3 stdout");
        let mut lines = BufReader::new(stdout).lines();
        let line = tokio::time::timeout(Duration::from_secs(15), lines.next_line())
            .await
            .expect("timed out waiting for outpost-fakes3 listening event")
            .expect("read outpost-fakes3 stdout")
            .expect("outpost-fakes3 exited before listening");
        let ev: serde_json::Value =
            serde_json::from_str(&line).expect("parse outpost-fakes3 JSON event");
        assert_eq!(ev["msg"].as_str(), Some("listening"));
        let url = ev["url"].as_str().unwrap().to_string();
        let region = ev["region"].as_str().unwrap().to_string();
        let access_key = ev["access_key_id"].as_str().unwrap().to_string();
        let secret_key = ev["secret_access_key"].as_str().unwrap().to_string();
        tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
        Self {
            child,
            url,
            region,
            access_key,
            secret_key,
            bucket: bucket.to_string(),
        }
    }
}

struct LiveOutpostServer {
    child: Child,
    _fake_s3: Option<FakeS3Process>,
    base_url: String,
    ca_cert_path: PathBuf,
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
    async fn start_local() -> Self {
        Self::start_with_backend(false).await
    }

    async fn start_fake_s3() -> Self {
        Self::start_with_backend(true).await
    }

    async fn start_with_backend(use_s3: bool) -> Self {
        let temp_dir = tempfile::tempdir().expect("create temp dir");
        let binary = resolve_outpost_binary(temp_dir.path());
        let (ca_cert_path, server_cert_path, server_key_path) = write_test_pki(temp_dir.path());

        let fake_s3 = if use_s3 {
            Some(FakeS3Process::start(temp_dir.path(), "outpost-drive-s3").await)
        } else {
            None
        };

        let mut last_err = String::new();
        let mut started = None;
        for attempt in 1..=MAX_PORT_BIND_ATTEMPTS {
            let data_dir = temp_dir.path().join(format!("data-{attempt}"));
            fs::create_dir_all(&data_dir).unwrap();
            match try_start_outpost_once(
                &binary,
                &data_dir,
                &server_cert_path,
                &server_key_path,
                fake_s3.as_ref(),
            )
            .await
            {
                Ok((child, ready_addr)) => {
                    started = Some((child, ready_addr));
                    break;
                }
                Err(err) => {
                    last_err = err;
                }
            }
        }

        let (child, ready_addr) = started.unwrap_or_else(|| {
            panic!(
                "failed to start live outpost HTTPS after {MAX_PORT_BIND_ATTEMPTS} attempts:\n{last_err}"
            )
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
            .expect("GET /readyz");
        assert!(readyz.status().is_success());

        let setup_resp = browser
            .post(format!("{base_url}/api/v1/auth/setup"))
            .header("Origin", &base_url)
            .json(&serde_json::json!({
                "email": "alice-offline@example.test",
                "username": "alice",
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
            .expect("setup user id")
            .to_string();

        Self {
            child,
            _fake_s3: fake_s3,
            base_url,
            ca_cert_path,
            browser,
            session_cookie,
            user_id,
            _temp_dir: temp_dir,
        }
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

    async fn login_drive_device_with_cookie(
        &self,
        device_name: &str,
        user_id: &str,
        cookie: &str,
    ) -> (DriveHttpClient, StoredCredentials) {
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
        .expect("start PKCE login");

        let authorize_url = pending.authorization_url().to_string();
        let browser = self.browser.clone();
        let base_url = self.base_url.clone();
        let cookie_owned = cookie.to_string();
        let browser_task = tokio::spawn(async move {
            let authz_resp = browser
                .get(&authorize_url)
                .header("Cookie", &cookie_owned)
                .send()
                .await
                .expect("GET /api/v1/oauth/authorize");
            assert_eq!(authz_resp.status(), reqwest::StatusCode::FOUND);
            let location = authz_resp
                .headers()
                .get(reqwest::header::LOCATION)
                .expect("Location")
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
                .header("Cookie", &cookie_owned)
                .header("Origin", &base_url)
                .json(&serde_json::json!({ "decision": "allow" }))
                .send()
                .await
                .expect("POST consent");
            assert_eq!(approve_resp.status(), reqwest::StatusCode::OK);
            let approve_body: serde_json::Value = approve_resp.json().await.unwrap();
            let redirect_to = approve_body["redirect_to"].as_str().unwrap().to_string();

            let cb_resp = reqwest::Client::builder()
                .no_proxy()
                .build()
                .unwrap()
                .get(&redirect_to)
                .send()
                .await
                .expect("GET loopback callback");
            assert_eq!(cb_resp.status(), reqwest::StatusCode::OK);
        });

        let tokens = pending
            .wait_and_exchange(Duration::from_secs(15))
            .await
            .expect("exchange PKCE code");
        browser_task.await.unwrap();
        let instance_url = InstanceUrl::parse(&self.base_url).unwrap();
        (
            client,
            tokens.into_stored_credentials(instance_url, user_id),
        )
    }

    async fn login_drive_device(&self, device_name: &str) -> (DriveHttpClient, StoredCredentials) {
        self.login_drive_device_with_cookie(device_name, &self.user_id, &self.session_cookie)
            .await
    }

    async fn create_second_user_and_login(&self, username: &str) -> (String, String) {
        let email = format!("{username}@example.test");
        let invite_resp = self
            .browser
            .post(format!("{}/api/v1/admin/invites", self.base_url))
            .header("Cookie", &self.session_cookie)
            .header("Origin", &self.base_url)
            .json(&serde_json::json!({ "email": email }))
            .send()
            .await
            .expect("POST /api/v1/admin/invites");
        assert_eq!(invite_resp.status(), reqwest::StatusCode::CREATED);
        let invite_body: serde_json::Value = invite_resp.json().await.unwrap();
        let invite_url = invite_body["url"].as_str().expect("invite url");
        let parsed = Url::parse(invite_url).unwrap();
        let token = parsed
            .fragment()
            .and_then(|f| f.strip_prefix("token="))
            .map(str::to_string)
            .or_else(|| {
                parsed
                    .query_pairs()
                    .find_map(|(k, v)| (k == "token").then(|| v.into_owned()))
            })
            .expect("extract invite token from fragment or query");

        let reg_resp = self
            .browser
            .post(format!("{}/api/v1/auth/register", self.base_url))
            .header("Origin", &self.base_url)
            .json(&serde_json::json!({
                "email": email,
                "username": username,
                "display_name": username,
                "password": "second user battery staple",
                "invite_token": token
            }))
            .send()
            .await
            .expect("POST /api/v1/auth/register");
        assert_eq!(reg_resp.status(), reqwest::StatusCode::CREATED);
        let reg_body: serde_json::Value = reg_resp.json().await.unwrap();
        let user_id = reg_body["id"].as_str().expect("second user id").to_string();

        let login_resp = self
            .browser
            .post(format!("{}/api/v1/auth/login", self.base_url))
            .header("Origin", &self.base_url)
            .json(&serde_json::json!({
                "identifier": email,
                "password": "second user battery staple"
            }))
            .send()
            .await
            .expect("POST /api/v1/auth/login");
        assert_eq!(login_resp.status(), reqwest::StatusCode::OK);
        let cookie = extract_session_cookie(&login_resp);
        (user_id, cookie)
    }

    async fn web_upload_file(
        &self,
        parent_id: Option<&str>,
        name: &str,
        bytes: &[u8],
        if_match: Option<&str>,
    ) -> serde_json::Value {
        let mut url = Url::parse(&format!("{}/api/v1/drive/items/upload", self.base_url)).unwrap();
        {
            let mut q = url.query_pairs_mut();
            q.append_pair("name", name);
            if let Some(pid) = parent_id {
                q.append_pair("parent_id", pid);
            }
            if if_match.is_some() {
                q.append_pair("collision", "replace");
            }
        }
        let mut req = self
            .browser
            .post(url)
            .header("Cookie", &self.session_cookie)
            .header("Origin", &self.base_url)
            .header("Content-Type", "application/octet-stream");
        if let Some(etag) = if_match {
            req = req.header("If-Match", etag);
        }
        let resp = req.body(bytes.to_vec()).send().await.unwrap();
        assert!(
            resp.status().is_success(),
            "web upload {name} failed: {}",
            resp.status()
        );
        resp.json().await.unwrap()
    }

    async fn web_create_share_link(&self, item_id: &str) -> String {
        let resp = self
            .browser
            .post(format!("{}/api/v1/shares", self.base_url))
            .header("Cookie", &self.session_cookie)
            .header("Origin", &self.base_url)
            .json(&serde_json::json!({ "item_id": item_id, "label": "Test link" }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), reqwest::StatusCode::CREATED);
        let body: serde_json::Value = resp.json().await.unwrap();
        body["id"].as_str().unwrap().to_string()
    }

    async fn web_list_active_shares(&self, item_id: &str) -> Vec<serde_json::Value> {
        let resp = self
            .browser
            .get(format!(
                "{}/api/v1/shares?item_id={item_id}&lifecycle=current",
                self.base_url
            ))
            .header("Cookie", &self.session_cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), reqwest::StatusCode::OK);
        let body: serde_json::Value = resp.json().await.unwrap();
        body["items"].as_array().cloned().unwrap_or_default()
    }

    async fn web_list_trash(&self) -> Vec<serde_json::Value> {
        let resp = self
            .browser
            .get(format!("{}/api/v1/drive/trash", self.base_url))
            .header("Cookie", &self.session_cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), reqwest::StatusCode::OK);
        let body: serde_json::Value = resp.json().await.unwrap();
        body["items"].as_array().cloned().unwrap_or_default()
    }

    async fn web_trash_item(&self, item_id: &str) -> Option<String> {
        let resp = self
            .browser
            .post(format!("{}/api/v1/drive/trash", self.base_url))
            .header("Cookie", &self.session_cookie)
            .header("Origin", &self.base_url)
            .json(&serde_json::json!({ "item_ids": [item_id] }))
            .send()
            .await
            .unwrap();
        let status = resp.status();
        assert!(
            status == reqwest::StatusCode::NO_CONTENT || status == reqwest::StatusCode::ACCEPTED,
            "web trash failed: {status}"
        );
        if status == reqwest::StatusCode::ACCEPTED {
            let v: serde_json::Value = resp.json().await.unwrap();
            v["job_id"].as_str().map(str::to_string)
        } else {
            None
        }
    }

    async fn sign_out_other_devices_with_cookie(&self, cookie: &str) {
        let resp = self
            .browser
            .post(format!(
                "{}/api/v1/me/devices/sign-out-others",
                self.base_url
            ))
            .header("Cookie", cookie)
            .header("Origin", &self.base_url)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), reqwest::StatusCode::NO_CONTENT);
    }

    async fn revoke_device_with_cookie(&self, cookie: &str, device_id: &str) {
        let resp = self
            .browser
            .request(
                Method::DELETE,
                format!("{}/api/v1/me/devices/{device_id}", self.base_url),
            )
            .header("Cookie", cookie)
            .header("Origin", &self.base_url)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), reqwest::StatusCode::NO_CONTENT);
    }
}

async fn wait_for_any_s3_seed_jobs(
    engine: &OfflineWriteEngine,
    client: &DriveHttpClient,
    tok: &str,
) {
    let jobs = client.list_drive_jobs(tok).await.unwrap();
    for j in jobs {
        if j.status == "queued" || j.status == "running" {
            let done = engine.wait_for_drive_job(tok, &j.id).await.unwrap();
            assert!(done.is_succeeded(), "starter S3 job failed: {done:?}");
        }
    }
}

async fn wait_for_auth_revoked_sse(stream: &mut outpost_drive_core::sse::SseStream) -> String {
    tokio::time::timeout(SSE_EVENT_TIMEOUT, async {
        while let Some(ev) = stream.next_event().await.unwrap() {
            if let SseEvent::AuthRevoked(rev) = ev {
                return rev.reason;
            }
        }
        panic!("SSE stream closed before delivering auth.revoked");
    })
    .await
    .expect("timed out waiting for auth.revoked SSE event")
}

/// Runs the shared full lock-vs-wipe + same-user unlock + different-user wipe proof
/// against a live `outpost` server (called on BOTH Local Disk and fake-S3!).
async fn prove_lock_vs_wipe_end_to_end(server: &LiveOutpostServer, is_s3: bool) {
    let (client_u1, creds_u1) = server.login_drive_device("ThinkPad-LockProof").await;
    let tok_u1 = creds_u1.access_token.expose_secret().to_string();

    let tmp = tempfile::tempdir().unwrap();
    let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
    let keystore = FileKeystore::open(
        tmp.path().join("keystore.enc"),
        FileKeySource::Passphrase(passphrase_secret("lock-vs-wipe-passphrase")),
    )
    .unwrap();
    let instance_url = InstanceUrl::parse(&server.base_url).unwrap();
    let key_u1 = AccountKey::new(instance_url.clone(), &server.user_id).unwrap();
    keystore.save(&key_u1, &creds_u1).unwrap();

    let storage_u1 = Arc::new(AccountStorage::open(&roots, &key_u1).unwrap());
    let content_cache_u1 = Arc::new(
        ContentCache::new(
            client_u1.clone(),
            Arc::clone(&storage_u1),
            CacheConfig::default(),
        )
        .unwrap(),
    );
    let content_store_u1: Arc<dyn ContentStore> = content_cache_u1.clone();
    let os_adapter: Arc<dyn outpost_drive_core::adapter::OsSyncAdapter> =
        Arc::new(NoopOsSyncAdapter);
    let sync_u1 = SyncEngine::new(
        client_u1.clone(),
        Arc::clone(&storage_u1),
        Arc::clone(&content_store_u1),
        Arc::clone(&os_adapter),
    );
    let engine_u1 = OfflineWriteEngine::with_clock(
        client_u1.clone(),
        Arc::clone(&storage_u1),
        Arc::clone(&content_store_u1),
        ReplayConfig::default(),
        Arc::new(FixedTestClock(FIXED_TEST_TIMESTAMP)),
    );

    if is_s3 {
        wait_for_any_s3_seed_jobs(&engine_u1, &client_u1, &tok_u1).await;
    }

    // Seed 3 files on server:
    //  - auto_cached.txt: read via Range block cache (auto-cache block!)
    //  - pinned_offline.txt: marked Available Offline and downloaded into durable offline/!
    //  - lock_conflict.txt: will hold an unresolved conflict (0444 server copy in conflicts/)!
    let auto_item = server
        .web_upload_file(None, "auto_cached.txt", b"auto-cached-block-content", None)
        .await;
    let auto_id = auto_item["id"].as_str().unwrap().to_string();
    let pinned_item = server
        .web_upload_file(None, "pinned_offline.txt", b"synced-offline-bytes", None)
        .await;
    let pinned_id = pinned_item["id"].as_str().unwrap().to_string();
    let cnf_item = server
        .web_upload_file(None, "lock_conflict.txt", b"v1-base", None)
        .await;
    let cnf_id = cnf_item["id"].as_str().unwrap().to_string();
    let cnf_etag_v1 = cnf_item["etag"].as_str().unwrap().to_string();

    sync_u1.initial_sync(&tok_u1).await.unwrap();

    // 1. Populate auto-cache block!
    let got = content_cache_u1
        .read_range(
            &auto_id,
            0,
            25,
            ReadMode::Online {
                access_token: &tok_u1,
            },
        )
        .await
        .unwrap();
    assert_eq!(got, b"auto-cached-block-content");
    assert!(content_cache_u1.auto_cache_bytes().unwrap() > 0);

    // 2. Mark and download Available Offline bytes!
    content_cache_u1.mark_available_offline(&pinned_id).unwrap();
    content_cache_u1
        .reconcile_available_offline(&tok_u1)
        .await
        .unwrap();
    assert!(content_cache_u1.has_offline_bytes(&pinned_id).unwrap());

    // 3. Create an unresolved conflict (with read-only 0444 server copy in conflicts/)!
    server
        .web_upload_file(
            None,
            "lock_conflict.txt",
            b"v2-server-diverged",
            Some(&cnf_etag_v1),
        )
        .await;
    engine_u1
        .queue_edit_file(&cnf_id, b"v2-local-unsent-conflict")
        .unwrap();
    let cnf_step = engine_u1.replay_next(&tok_u1).await.unwrap();
    assert!(matches!(cnf_step, ReplayStepOutcome::HeldConflict { .. }));

    // 4. Queue an unsent Pending Change in staged/!
    let unsent_op = engine_u1
        .queue_create_file(None, "unsent_during_lock.txt", b"flight-work-survives-lock")
        .unwrap();
    let unsent_staged_abs = storage_u1
        .paths()
        .resolve_durable_relative_path(unsent_op.payload_path.as_deref().unwrap())
        .unwrap();
    assert!(unsent_staged_abs.is_file());

    // 5. Trigger LOCK via POST /api/v1/me/devices/sign-out-others + live SSE auth.revoked!
    let (_step, mut sse) = sync_u1.sync_and_open_sse(&tok_u1).await.unwrap();
    server
        .sign_out_other_devices_with_cookie(&server.session_cookie)
        .await;
    let reason = wait_for_auth_revoked_sse(&mut sse).await;
    assert_eq!(reason, "bulk_devices_revoked");

    let coord = RevocationCoordinator::new(
        &client_u1,
        &keystore,
        &key_u1,
        &storage_u1,
        &content_store_u1,
        &os_adapter,
    );
    let outcome = coord.handle_sse_auth_revoked(&reason).await.unwrap();
    assert!(matches!(
        outcome,
        RevocationOutcome::Executed {
            decision,
            ..
        } if decision.action == RevocationAction::Lock && decision.server_confirmed
    ));

    // Verify LOCK invariants:
    // - Credentials deleted
    // - Disposable cache tier (tree cache + auto-cache blocks) deleted
    // - Already-synced Available Offline bytes deleted
    // - Available Offline marks PRESERVED
    // - Unsent Pending Changes + staged/ payload PRESERVED
    // - Unresolved conflicts + conflicts/ read-only copy PRESERVED
    assert_eq!(keystore.load(&key_u1).unwrap(), None);
    assert!(!storage_u1.paths().cache_dir.exists());
    assert!(!storage_u1
        .paths()
        .offline_file_path(&pinned_id)
        .unwrap()
        .exists());
    assert!(storage_u1.lock_status().unwrap().locked);
    assert_eq!(storage_u1.list_available_offline_marks().unwrap().len(), 1);
    assert!(storage_u1
        .list_pending_changes()
        .unwrap()
        .iter()
        .any(|p| p.id == unsent_op.id));
    assert_eq!(
        fs::read(&unsent_staged_abs).unwrap(),
        b"flight-work-survives-lock"
    );
    let conflicts_after_lock = storage_u1.list_conflicts().unwrap();
    assert_eq!(conflicts_after_lock.len(), 1);
    let locked_cnf_rel = conflicts_after_lock[0]
        .server_copy_path
        .as_deref()
        .expect("server conflict copy path must persist across lock");
    let locked_cnf_abs = storage_u1
        .paths()
        .resolve_durable_relative_path(locked_cnf_rel)
        .unwrap();
    assert_eq!(
        fs::read(&locked_cnf_abs).unwrap(),
        b"v2-server-diverged",
        "read-only server conflict copy file on disk MUST survive lock"
    );

    // 6. SAME User signs back in -> unlocks, replays preserved Pending Change, re-syncs Available Offline!
    drop(engine_u1);
    drop(sync_u1);
    drop(content_store_u1);
    drop(content_cache_u1);
    drop(storage_u1);

    let (client_u1_re, creds_u1_re) = server.login_drive_device("ThinkPad-LockProof").await;
    let tok_u1_re = creds_u1_re.access_token.expose_secret().to_string();
    let recon_same = reconcile_accounts_on_sign_in(&roots, &keystore, &key_u1).unwrap();
    assert!(recon_same.unlocked_same_user);
    assert!(recon_same.wiped_other_accounts.is_empty());
    keystore.save(&key_u1, &creds_u1_re).unwrap();

    let storage_u1_re = Arc::new(AccountStorage::open(&roots, &key_u1).unwrap());
    assert!(!storage_u1_re.lock_status().unwrap().locked);
    assert_eq!(
        storage_u1_re.list_available_offline_marks().unwrap().len(),
        1
    );
    assert_eq!(storage_u1_re.list_conflicts().unwrap().len(), 1);

    let cache_u1_re = Arc::new(
        ContentCache::new(
            client_u1_re.clone(),
            Arc::clone(&storage_u1_re),
            CacheConfig::default(),
        )
        .unwrap(),
    );
    let store_u1_re: Arc<dyn ContentStore> = cache_u1_re.clone();
    let sync_u1_re = SyncEngine::new(
        client_u1_re.clone(),
        Arc::clone(&storage_u1_re),
        Arc::clone(&store_u1_re),
        Arc::clone(&os_adapter),
    );
    sync_u1_re.initial_sync(&tok_u1_re).await.unwrap();
    cache_u1_re
        .reconcile_available_offline(&tok_u1_re)
        .await
        .unwrap();
    assert!(
        cache_u1_re.has_offline_bytes(&pinned_id).unwrap(),
        "Available Offline bytes must re-sync after same-User unlock"
    );

    let engine_u1_re = OfflineWriteEngine::new(
        client_u1_re.clone(),
        Arc::clone(&storage_u1_re),
        Arc::clone(&store_u1_re),
        ReplayConfig::default(),
    );
    let replay_after_unlock = engine_u1_re.replay_all(&tok_u1_re).await.unwrap();
    assert_eq!(replay_after_unlock.completed.len(), 1);
    let synced_unsent = storage_u1_re
        .get_remote_item_by_path("unsent_during_lock.txt")
        .unwrap()
        .expect("preserved Pending Change must replay after same-User unlock");
    let dl = client_u1_re
        .download_item_full(&tok_u1_re, &synced_unsent.id, None, true)
        .await
        .unwrap();
    assert_eq!(dl.bytes, b"flight-work-survives-lock");

    // 7. Lock User 1 again with a fresh unsent Pending Change, then DIFFERENT User signs in -> WIPES User 1!
    engine_u1_re
        .queue_create_file(None, "u1_secret_unsent.txt", b"must-be-wiped-for-user-2")
        .unwrap();
    let (_step2, mut sse2) = sync_u1_re.sync_and_open_sse(&tok_u1_re).await.unwrap();
    server
        .sign_out_other_devices_with_cookie(&server.session_cookie)
        .await;
    let reason2 = wait_for_auth_revoked_sse(&mut sse2).await;
    let coord2 = RevocationCoordinator::new(
        &client_u1_re,
        &keystore,
        &key_u1,
        &storage_u1_re,
        &store_u1_re,
        &os_adapter,
    );
    coord2.handle_sse_auth_revoked(&reason2).await.unwrap();
    let u1_data_dir = storage_u1_re.paths().data_dir.clone();
    assert!(u1_data_dir.exists());
    drop(engine_u1_re);
    drop(sync_u1_re);
    drop(store_u1_re);
    drop(cache_u1_re);
    drop(storage_u1_re);

    let (u2_id, u2_cookie) = server.create_second_user_and_login("bob").await;
    let key_u2 = AccountKey::new(instance_url.clone(), &u2_id).unwrap();
    let (client_u2, creds_u2) = server
        .login_drive_device_with_cookie("ThinkPad-Bob", &u2_id, &u2_cookie)
        .await;
    let tok_u2 = creds_u2.access_token.expose_secret().to_string();
    let u2_family_id = creds_u2.family_id.clone().expect("bob family_id");

    let recon_diff = reconcile_accounts_on_sign_in(&roots, &keystore, &key_u2).unwrap();
    assert!(!recon_diff.unlocked_same_user);
    assert_eq!(recon_diff.wiped_other_accounts, vec![key_u1.clone()]);
    assert!(
        !u1_data_dir.exists(),
        "different User signing in MUST wipe previous locked User's durable Pending Changes & conflicts"
    );

    // 8. Terminal WIPE via DELETE /api/v1/me/devices/{id} erases EVERYTHING including unsent Pending Changes!
    keystore.save(&key_u2, &creds_u2).unwrap();
    let storage_u2 = Arc::new(AccountStorage::open(&roots, &key_u2).unwrap());
    let cache_u2 = Arc::new(
        ContentCache::new(
            client_u2.clone(),
            Arc::clone(&storage_u2),
            CacheConfig::default(),
        )
        .unwrap(),
    );
    let store_u2: Arc<dyn ContentStore> = cache_u2.clone();
    let sync_u2 = SyncEngine::new(
        client_u2.clone(),
        Arc::clone(&storage_u2),
        Arc::clone(&store_u2),
        Arc::clone(&os_adapter),
    );
    let engine_u2 = OfflineWriteEngine::new(
        client_u2.clone(),
        Arc::clone(&storage_u2),
        Arc::clone(&store_u2),
        ReplayConfig::default(),
    );
    if is_s3 {
        wait_for_any_s3_seed_jobs(&engine_u2, &client_u2, &tok_u2).await;
    }
    sync_u2.initial_sync(&tok_u2).await.unwrap();
    engine_u2
        .queue_create_file(None, "bob_unsent_wiped.txt", b"erased-by-wipe")
        .unwrap();
    assert_eq!(storage_u2.list_pending_changes().unwrap().len(), 1);

    let (_step3, mut sse3) = sync_u2.sync_and_open_sse(&tok_u2).await.unwrap();
    server
        .revoke_device_with_cookie(&u2_cookie, &u2_family_id)
        .await;
    let wipe_reason = wait_for_auth_revoked_sse(&mut sse3).await;
    assert_eq!(wipe_reason, "device_revoked");

    let coord_u2 = RevocationCoordinator::new(
        &client_u2,
        &keystore,
        &key_u2,
        &storage_u2,
        &store_u2,
        &os_adapter,
    );
    let wipe_outcome = coord_u2
        .handle_sse_auth_revoked(&wipe_reason)
        .await
        .unwrap();
    assert!(matches!(
        wipe_outcome,
        RevocationOutcome::Executed {
            decision,
            ..
        } if decision.action == RevocationAction::Wipe && decision.server_confirmed
    ));
    assert_eq!(keystore.load(&key_u2).unwrap(), None);
    assert!(!storage_u2.paths().cache_dir.exists());
    assert!(!storage_u2.paths().data_dir.exists());
}

#[tokio::test]
#[ignore = "requires compiled outpost binary; run via drive/ci/01-core.sh"]
async fn live_local_disk_causal_replay_tus_share_link_hold_conflicts_and_lock_wipe() {
    let server = LiveOutpostServer::start_local().await;
    let (client, creds) = server.login_drive_device("ThinkPad-Live").await;
    let tok = creds.access_token.expose_secret().to_string();

    let tmp = tempfile::tempdir().unwrap();
    let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
    let key = AccountKey::new(
        InstanceUrl::parse(&server.base_url).unwrap(),
        &server.user_id,
    )
    .unwrap();
    let storage = Arc::new(AccountStorage::open(&roots, &key).unwrap());
    let content_cache = Arc::new(
        ContentCache::new(client.clone(), Arc::clone(&storage), CacheConfig::default()).unwrap(),
    );
    let content_store: Arc<dyn ContentStore> = content_cache.clone();
    let os_adapter: Arc<dyn outpost_drive_core::adapter::OsSyncAdapter> =
        Arc::new(NoopOsSyncAdapter);
    let sync_engine = SyncEngine::new(
        client.clone(),
        Arc::clone(&storage),
        Arc::clone(&content_store),
        Arc::clone(&os_adapter),
    );

    // Seed an existing shared file + active Share Link.
    let shared_up = server
        .web_upload_file(None, "shared.md", b"initial shared body", None)
        .await;
    let shared_id = shared_up["id"].as_str().unwrap().to_string();
    let _share_id = server.web_create_share_link(&shared_id).await;
    assert_eq!(server.web_list_active_shares(&shared_id).await.len(), 1);

    sync_engine.initial_sync(&tok).await.unwrap();

    let mut engine = OfflineWriteEngine::with_clock(
        client.clone(),
        Arc::clone(&storage),
        Arc::clone(&content_store),
        ReplayConfig {
            simple_upload_max_bytes: 64 * 1024,
            tus_chunk_bytes: 40 * 1024,
            ..ReplayConfig::default()
        },
        Arc::new(FixedTestClock(FIXED_TEST_TIMESTAMP)),
    );

    // 1. Causal replay: folder create -> file create -> rename -> edit (verifying write_etag chaining)
    //    + atomic temp-write + rename coalescing preserving shared.md item_id & Share Link!
    let fld_op = engine.queue_create_folder(None, "Projects").unwrap();
    let local_fld_id = fld_op.item_id.clone().unwrap();
    let file_op = engine
        .queue_create_file(Some(&local_fld_id), "draft.md", b"draft-v1")
        .unwrap();
    let local_file_id = file_op.item_id.clone().unwrap();
    let _rename_op = engine.queue_rename(&local_file_id, "final.md").unwrap();
    let _edit_op = engine
        .queue_edit_file(&local_file_id, b"final-v2-chained-etag")
        .unwrap();

    // Atomic temp-write + rename save over `shared.md`.
    let temp_op = engine
        .queue_create_file(None, ".shared.md.tmp.1234", b"atomically saved shared body")
        .unwrap();
    let coalesced = engine
        .queue_rename(temp_op.item_id.as_deref().unwrap(), "shared.md")
        .unwrap();
    assert_eq!(coalesced.op, OP_EDIT);
    assert_eq!(coalesced.item_id.as_deref(), Some(shared_id.as_str()));

    let rep = engine.replay_all(&tok).await.unwrap();
    assert!(
        rep.failed.is_empty(),
        "unexpected replay failures: {:?}",
        rep.failed
    );
    assert_eq!(rep.completed.len(), 5);

    let final_item = storage
        .get_remote_item_by_path("Projects/final.md")
        .unwrap()
        .expect("Projects/final.md must exist after causal replay");
    let final_bytes = client
        .download_item_full(&tok, &final_item.id, None, true)
        .await
        .unwrap()
        .bytes;
    assert_eq!(final_bytes, b"final-v2-chained-etag");

    // Atomic save preserved stable item_id AND active Share Link!
    let shared_bytes = client
        .download_item_full(&tok, &shared_id, None, true)
        .await
        .unwrap()
        .bytes;
    assert_eq!(shared_bytes, b"atomically saved shared body");
    assert_eq!(
        server.web_list_active_shares(&shared_id).await.len(),
        1,
        "atomic temp-write + rename coalescing MUST preserve active Share Links"
    );

    // 2. tus v1.0 resumable upload: interrupt after chunk 1, reopen from durable.sqlite, resume via HEAD!
    let tus_payload: Vec<u8> = (0..(100 * 1024usize))
        .map(|i| ((i * 31 + 7) % 251) as u8)
        .collect();
    engine.set_config(ReplayConfig {
        simple_upload_max_bytes: 64 * 1024,
        tus_chunk_bytes: 40 * 1024,
        max_tus_chunks_per_step: Some(1),
        ..ReplayConfig::default()
    });
    let tus_op = engine
        .queue_create_file(None, "large_tus.bin", &tus_payload)
        .unwrap();
    let partial = engine.replay_next(&tok).await.unwrap();
    let persisted_upload_id = match partial {
        ReplayStepOutcome::PartialUpload {
            tus_upload_id,
            offset,
            total_bytes,
            ..
        } => {
            assert_eq!(offset, 40 * 1024);
            assert_eq!(total_bytes, 100 * 1024);
            tus_upload_id
        }
        other => panic!("expected PartialUpload, got {other:?}"),
    };
    let stored_tus = storage.get_pending_change(&tus_op.id).unwrap().unwrap();
    assert_eq!(
        stored_tus.tus_upload_id.as_deref(),
        Some(persisted_upload_id.as_str())
    );
    assert_eq!(stored_tus.tus_offset, 40 * 1024);

    // Resume in a fresh engine instance (proving durable offset + HEAD recovery).
    let engine_resumed = OfflineWriteEngine::with_clock(
        client.clone(),
        Arc::clone(&storage),
        Arc::clone(&content_store),
        ReplayConfig {
            simple_upload_max_bytes: 64 * 1024,
            tus_chunk_bytes: 40 * 1024,
            max_tus_chunks_per_step: None,
            ..ReplayConfig::default()
        },
        Arc::new(FixedTestClock(FIXED_TEST_TIMESTAMP)),
    );
    let tus_done = engine_resumed.replay_next(&tok).await.unwrap();
    let tus_item_id = match tus_done {
        ReplayStepOutcome::Completed {
            item_id: Some(id),
            used_tus: true,
            ..
        } => id,
        other => panic!("expected tus Completed, got {other:?}"),
    };
    let downloaded_tus = client
        .download_item_full(&tok, &tus_item_id, None, true)
        .await
        .unwrap()
        .bytes;
    assert_eq!(downloaded_tus, tus_payload);

    // 3. Active Share-Link Trash-impact hold + non-blocking independent item + Keep file vs Confirm Trash!
    let _trash_op = engine_resumed.queue_trash(&shared_id).unwrap().unwrap();
    let _indep_op = engine_resumed
        .queue_create_file(None, "independent_during_hold.txt", b"not blocked")
        .unwrap();
    let hold_rep = engine_resumed.replay_all(&tok).await.unwrap();
    assert_eq!(hold_rep.trash_impact_held.len(), 1);
    assert_eq!(
        hold_rep.trash_impact_held[0].reason,
        CONFLICT_REASON_TRASH_SHARE_LINK_IMPACT
    );
    assert_eq!(hold_rep.trash_impact_held[0].active_share_count, 1);
    assert_eq!(hold_rep.completed.len(), 1);
    assert!(storage
        .get_remote_item_by_path("independent_during_hold.txt")
        .unwrap()
        .is_some());
    assert!(client
        .get_drive_item(&tok, &shared_id, true)
        .await
        .unwrap()
        .is_some());

    // Keep file -> cancels trash, keeps item & Share Link!
    let keep_res = engine_resumed
        .resolve_trash_impact(
            &tok,
            &hold_rep.trash_impact_held[0].id,
            TrashImpactResolution::KeepFile,
        )
        .await
        .unwrap();
    assert!(matches!(keep_res, ReplayStepOutcome::SelfHealed { .. }));
    assert!(engine_resumed.list_conflicts().unwrap().is_empty());
    assert_eq!(server.web_list_active_shares(&shared_id).await.len(), 1);

    // Re-queue Trash -> held again -> confirm Move to Trash & revoke Share Links!
    let _trash_op2 = engine_resumed.queue_trash(&shared_id).unwrap().unwrap();
    let hold2 = engine_resumed.replay_next(&tok).await.unwrap();
    let hold2_id = match hold2 {
        ReplayStepOutcome::HeldTrashImpact { conflict, .. } => conflict.id,
        other => panic!("expected HeldTrashImpact, got {other:?}"),
    };
    let confirm_res = engine_resumed
        .resolve_trash_impact(
            &tok,
            &hold2_id,
            TrashImpactResolution::TrashAndRevokeShareLinks,
        )
        .await
        .unwrap();
    assert!(matches!(confirm_res, ReplayStepOutcome::Completed { .. }));
    assert!(client
        .get_drive_item(&tok, &shared_id, true)
        .await
        .unwrap()
        .is_none());
    assert!(
        server
            .web_list_trash()
            .await
            .iter()
            .any(|t| t["id"].as_str() == Some(shared_id.as_str())),
        "Trash-only delete MUST land in Workspace Trash, never permanent purge"
    );
    assert!(server.web_list_active_shares(&shared_id).await.is_empty());

    // 4. Conflicts: identical-SHA self-heal + read-only 0444 server copy + attribution
    //    + Keep mine / Keep server's / Keep both (single & bulk) + edit-vs-remote-delete!
    let sh_up = server
        .web_upload_file(None, "selfheal.md", b"v1", None)
        .await;
    let sh_id = sh_up["id"].as_str().unwrap().to_string();
    let sh_etag = sh_up["etag"].as_str().unwrap().to_string();

    let km_up = server
        .web_upload_file(None, "keep_mine.md", b"v1", None)
        .await;
    let km_id = km_up["id"].as_str().unwrap().to_string();
    let km_etag = km_up["etag"].as_str().unwrap().to_string();

    let ks_up = server
        .web_upload_file(None, "keep_server.md", b"v1", None)
        .await;
    let ks_id = ks_up["id"].as_str().unwrap().to_string();
    let ks_etag = ks_up["etag"].as_str().unwrap().to_string();

    let kb_up = server
        .web_upload_file(None, "keep_both.md", b"v1", None)
        .await;
    let kb_id = kb_up["id"].as_str().unwrap().to_string();
    let kb_etag = kb_up["etag"].as_str().unwrap().to_string();

    let b1_up = server
        .web_upload_file(None, "bulk_one.txt", b"v1", None)
        .await;
    let b1_id = b1_up["id"].as_str().unwrap().to_string();
    let b1_etag = b1_up["etag"].as_str().unwrap().to_string();

    let b2_up = server
        .web_upload_file(None, "bulk_two.txt", b"v1", None)
        .await;
    let b2_id = b2_up["id"].as_str().unwrap().to_string();
    let b2_etag = b2_up["etag"].as_str().unwrap().to_string();

    let rd_up = server
        .web_upload_file(None, "remote_del.md", b"v1", None)
        .await;
    let rd_id = rd_up["id"].as_str().unwrap().to_string();

    sync_engine.initial_sync(&tok).await.unwrap();
    content_cache.mark_available_offline(&ks_id).unwrap();
    content_cache.mark_available_offline(&kb_id).unwrap();
    content_cache
        .reconcile_available_offline(&tok)
        .await
        .unwrap();

    // Remote browser edits create divergence (with web attribution!) and one identical edit + one remote delete.
    server
        .web_upload_file(None, "selfheal.md", b"identical-v2", Some(&sh_etag))
        .await;
    server
        .web_upload_file(None, "keep_mine.md", b"server-km-v2", Some(&km_etag))
        .await;
    server
        .web_upload_file(None, "keep_server.md", b"server-ks-v2", Some(&ks_etag))
        .await;
    server
        .web_upload_file(None, "keep_both.md", b"server-kb-v2", Some(&kb_etag))
        .await;
    server
        .web_upload_file(None, "bulk_one.txt", b"server-b1-v2", Some(&b1_etag))
        .await;
    server
        .web_upload_file(None, "bulk_two.txt", b"server-b2-v2", Some(&b2_etag))
        .await;
    server.web_trash_item(&rd_id).await;

    // Queue local edits offline.
    engine_resumed
        .queue_edit_file(&sh_id, b"identical-v2")
        .unwrap();
    engine_resumed
        .queue_edit_file(&km_id, b"local-km-v2")
        .unwrap();
    engine_resumed
        .queue_edit_file(&ks_id, b"local-ks-v2")
        .unwrap();
    engine_resumed
        .queue_edit_file(&kb_id, b"local-kb-v2")
        .unwrap();
    engine_resumed
        .queue_edit_file(&b1_id, b"local-b1-v2")
        .unwrap();
    engine_resumed
        .queue_edit_file(&b2_id, b"local-b2-v2")
        .unwrap();
    engine_resumed
        .queue_edit_file(&rd_id, b"local-rescued-after-remote-delete")
        .unwrap();
    engine_resumed
        .queue_create_file(None, "unblocked_sibling.txt", b"synced despite 6 conflicts")
        .unwrap();

    let c_rep = engine_resumed.replay_all(&tok).await.unwrap();
    assert!(c_rep.failed.is_empty(), "failures: {:?}", c_rep.failed);
    assert_eq!(c_rep.self_healed.len(), 1);
    assert_eq!(c_rep.completed.len(), 1); // unblocked_sibling.txt!
    assert_eq!(c_rep.conflicts_held.len(), 6);

    // Inspect read-only 0444 conflict file + timestamps + web device attribution.
    let km_cnf = storage.get_conflict_by_item_id(&km_id).unwrap().unwrap();
    assert_eq!(km_cnf.reason, CONFLICT_REASON_VERSION);
    assert!(km_cnf.local_modified_at.is_some());
    assert!(km_cnf.server_modified_at.is_some());
    assert_eq!(km_cnf.server_source.as_deref(), Some("web"));
    assert_eq!(
        engine_resumed
            .read_conflict_server_bytes(&km_cnf.id)
            .unwrap()
            .as_deref(),
        Some(&b"server-km-v2"[..])
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let abs = storage
            .paths()
            .resolve_durable_relative_path(km_cnf.server_copy_path.as_deref().unwrap())
            .unwrap();
        let mode = fs::metadata(&abs).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o444, "server conflict copy must be read-only (0444)");
    }

    // Verify ZERO sibling clutter files exist on server before User resolves conflicts!
    let pre_resolve_items = client
        .list_drive_items_recursive(&tok, None, Some(500), true)
        .await
        .unwrap()
        .items;
    assert!(
        !pre_resolve_items
            .iter()
            .any(|i| i.name.contains("(Conflict from ")),
        "no silent sibling clutter files may be created before User chooses Keep both"
    );

    // Resolve Keep mine
    let km_res = engine_resumed
        .resolve_conflict(&tok, &km_cnf.id, ConflictResolution::KeepMine)
        .await
        .unwrap();
    assert!(matches!(
        km_res,
        ConflictResolutionOutcome::ResolvedKeepMine { .. }
    ));
    assert_eq!(
        client
            .download_item_full(&tok, &km_id, None, true)
            .await
            .unwrap()
            .bytes,
        b"local-km-v2"
    );

    // Resolve Keep server's (updates local Available Offline copy to server's bytes!)
    let ks_cnf = storage.get_conflict_by_item_id(&ks_id).unwrap().unwrap();
    let ks_res = engine_resumed
        .resolve_conflict(&tok, &ks_cnf.id, ConflictResolution::KeepServer)
        .await
        .unwrap();
    assert!(matches!(
        ks_res,
        ConflictResolutionOutcome::ResolvedKeepServer { .. }
    ));
    let local_store = LocalContentStore::new(storage.paths().clone());
    assert_eq!(
        local_store.read_offline_bytes(&ks_id).unwrap().as_deref(),
        Some(&b"server-ks-v2"[..])
    );

    // Resolve Keep both (single)
    let kb_cnf = storage.get_conflict_by_item_id(&kb_id).unwrap().unwrap();
    let kb_res = engine_resumed
        .resolve_conflict(&tok, &kb_cnf.id, ConflictResolution::KeepBoth)
        .await
        .unwrap();
    match kb_res {
        ConflictResolutionOutcome::ResolvedKeepBoth { conflict_copy, .. } => {
            assert_eq!(
                conflict_copy.name,
                "keep_both (Conflict from ThinkPad-Live 2026-12-23).md"
            );
            assert_eq!(
                client
                    .download_item_full(&tok, &conflict_copy.id, None, true)
                    .await
                    .unwrap()
                    .bytes,
                b"local-kb-v2"
            );
            assert_eq!(
                local_store.read_offline_bytes(&kb_id).unwrap().as_deref(),
                Some(&b"server-kb-v2"[..])
            );
        }
        other => panic!("expected ResolvedKeepBoth, got {other:?}"),
    }

    // Resolve Keep both (BULK across 2 files!)
    let b1_cnf = storage.get_conflict_by_item_id(&b1_id).unwrap().unwrap();
    let b2_cnf = storage.get_conflict_by_item_id(&b2_id).unwrap().unwrap();
    let bulk = engine_resumed
        .resolve_conflicts_bulk(&tok, &[b1_cnf.id, b2_cnf.id], ConflictResolution::KeepBoth)
        .await
        .unwrap();
    assert!(bulk.failed.is_empty());
    assert_eq!(bulk.resolved.len(), 2);

    // Resolve edit-vs-remote-delete with Keep mine!
    let rd_cnf = storage.get_conflict_by_item_id(&rd_id).unwrap().unwrap();
    assert_eq!(rd_cnf.reason, CONFLICT_REASON_EDIT_VS_REMOTE_DELETE);
    let rd_res = engine_resumed
        .resolve_conflict(&tok, &rd_cnf.id, ConflictResolution::KeepMine)
        .await
        .unwrap();
    match rd_res {
        ConflictResolutionOutcome::ResolvedKeepMine {
            item: Some(recreated),
        } => {
            assert_eq!(recreated.name, "remote_del.md");
            assert_eq!(
                client
                    .download_item_full(&tok, &recreated.id, None, true)
                    .await
                    .unwrap()
                    .bytes,
                b"local-rescued-after-remote-delete"
            );
        }
        other => panic!("expected ResolvedKeepMine recreating file, got {other:?}"),
    }
    assert!(engine_resumed.list_conflicts().unwrap().is_empty());

    // 4b. Post-conflict edits + folder-create/rename collisions + bulk KeepMine/KeepServer + transient 401 recovery!
    let pc_km_up = server
        .web_upload_file(None, "post_cnf_km.md", b"v1", None)
        .await;
    let pc_km_id = pc_km_up["id"].as_str().unwrap().to_string();
    let pc_km_etag = pc_km_up["etag"].as_str().unwrap().to_string();

    let pc_ks_up = server
        .web_upload_file(None, "post_cnf_ks.md", b"v1", None)
        .await;
    let pc_ks_id = pc_ks_up["id"].as_str().unwrap().to_string();
    let pc_ks_etag = pc_ks_up["etag"].as_str().unwrap().to_string();

    let pc_kb_up = server
        .web_upload_file(None, "post_cnf_kb.md", b"v1", None)
        .await;
    let pc_kb_id = pc_kb_up["id"].as_str().unwrap().to_string();
    let pc_kb_etag = pc_kb_up["etag"].as_str().unwrap().to_string();

    // Server file occupying folder name "CollidingDir" + two files for rename collision.
    let _dir_blocker = server
        .web_upload_file(None, "CollidingDir", b"server-file-not-folder", None)
        .await;
    let ren_src = server
        .web_upload_file(None, "ren_src.txt", b"src", None)
        .await;
    let ren_src_id = ren_src["id"].as_str().unwrap().to_string();
    let _ren_dst = server
        .web_upload_file(None, "ren_dst.txt", b"dst-server", None)
        .await;

    sync_engine.initial_sync(&tok).await.unwrap();

    // Remote edits trigger 412 conflicts.
    server
        .web_upload_file(None, "post_cnf_km.md", b"srv-km", Some(&pc_km_etag))
        .await;
    server
        .web_upload_file(None, "post_cnf_ks.md", b"srv-ks", Some(&pc_ks_etag))
        .await;
    server
        .web_upload_file(None, "post_cnf_kb.md", b"srv-kb", Some(&pc_kb_etag))
        .await;

    engine_resumed
        .queue_edit_file(&pc_km_id, b"local-km-first")
        .unwrap();
    engine_resumed
        .queue_edit_file(&pc_ks_id, b"local-ks-first")
        .unwrap();
    engine_resumed
        .queue_edit_file(&pc_kb_id, b"local-kb-first")
        .unwrap();
    let fld_col = engine_resumed
        .queue_create_folder(None, "CollidingDir")
        .unwrap();
    let _fld_col_child = engine_resumed
        .queue_create_file(fld_col.item_id.as_deref(), "inside.txt", b"child-survives")
        .unwrap();
    engine_resumed
        .queue_rename(&ren_src_id, "ren_dst.txt")
        .unwrap();

    // First try replaying with a bad/expired token -> transient 401 MUST leave queue `queued`!
    let bad_tok_rep = engine_resumed
        .replay_all("expired-invalid-token")
        .await
        .unwrap();
    assert!(bad_tok_rep.stopped_transient_error.is_some());
    assert!(bad_tok_rep.failed.is_empty());

    // Now replay with valid token -> holds the 5 conflicts cleanly!
    let rep_4b = engine_resumed.replay_all(&tok).await.unwrap();
    assert!(
        rep_4b.failed.is_empty(),
        "unexpected 4b failures: {:?}",
        rep_4b.failed
    );
    assert_eq!(rep_4b.conflicts_held.len(), 5);

    // User saves AGAIN after conflicts appeared!
    engine_resumed
        .queue_edit_file(&pc_km_id, b"local-km-newest")
        .unwrap();
    engine_resumed
        .queue_edit_file(&pc_ks_id, b"local-ks-must-be-discarded")
        .unwrap();
    engine_resumed
        .queue_edit_file(&pc_kb_id, b"local-kb-newest")
        .unwrap();

    let pc_km_cnf = storage.get_conflict_by_item_id(&pc_km_id).unwrap().unwrap();
    let pc_ks_cnf = storage.get_conflict_by_item_id(&pc_ks_id).unwrap().unwrap();
    let pc_kb_cnf = storage.get_conflict_by_item_id(&pc_kb_id).unwrap().unwrap();

    // Bulk KeepMine on pc_km -> uploads newest edit with zero self-412!
    let bulk_km = engine_resumed
        .resolve_conflicts_bulk(&tok, &[pc_km_cnf.id], ConflictResolution::KeepMine)
        .await
        .unwrap();
    assert!(bulk_km.failed.is_empty());
    assert_eq!(
        client
            .download_item_full(&tok, &pc_km_id, None, true)
            .await
            .unwrap()
            .bytes,
        b"local-km-newest"
    );

    // Bulk KeepServer on pc_ks -> discards post-conflict edit so replay_all does NOT overwrite server!
    let bulk_ks = engine_resumed
        .resolve_conflicts_bulk(&tok, &[pc_ks_cnf.id], ConflictResolution::KeepServer)
        .await
        .unwrap();
    assert!(bulk_ks.failed.is_empty());

    // KeepBoth on pc_kb -> folds newest post-conflict edit into the conflict copy!
    match engine_resumed
        .resolve_conflict(&tok, &pc_kb_cnf.id, ConflictResolution::KeepBoth)
        .await
        .unwrap()
    {
        ConflictResolutionOutcome::ResolvedKeepBoth { conflict_copy, .. } => {
            assert_eq!(
                client
                    .download_item_full(&tok, &conflict_copy.id, None, true)
                    .await
                    .unwrap()
                    .bytes,
                b"local-kb-newest"
            );
        }
        other => panic!("expected ResolvedKeepBoth, got {other:?}"),
    }

    // KeepBoth on CollidingDir folder collision -> creates conflict folder & remaps inside.txt!
    let fld_cnf = storage
        .get_conflict_by_item_id(fld_col.item_id.as_deref().unwrap())
        .unwrap()
        .unwrap();
    match engine_resumed
        .resolve_conflict(&tok, &fld_cnf.id, ConflictResolution::KeepBoth)
        .await
        .unwrap()
    {
        ConflictResolutionOutcome::ResolvedKeepBoth { conflict_copy, .. } => {
            assert_eq!(conflict_copy.kind, "folder");
            assert_eq!(
                conflict_copy.name,
                "CollidingDir (Conflict from ThinkPad-Live 2026-12-23)"
            );
        }
        other => panic!("expected folder ResolvedKeepBoth, got {other:?}"),
    }

    // KeepBoth on rename collision -> renames ren_src.txt to conflict-style name!
    let ren_cnf = storage
        .get_conflict_by_item_id(&ren_src_id)
        .unwrap()
        .unwrap();
    match engine_resumed
        .resolve_conflict(&tok, &ren_cnf.id, ConflictResolution::KeepBoth)
        .await
        .unwrap()
    {
        ConflictResolutionOutcome::ResolvedKeepBoth { conflict_copy, .. } => {
            assert_eq!(
                conflict_copy.name,
                "ren_dst (Conflict from ThinkPad-Live 2026-12-23).txt"
            );
        }
        other => panic!("expected rename ResolvedKeepBoth, got {other:?}"),
    }

    // Drain remaining queue: inside.txt uploads cleanly into the conflict folder, and pc_ks stays srv-ks!
    let drain = engine_resumed.replay_all(&tok).await.unwrap();
    assert!(drain.failed.is_empty());
    assert!(drain.stopped_transient_error.is_none());
    assert!(storage
        .get_remote_item_by_path("CollidingDir (Conflict from ThinkPad-Live 2026-12-23)/inside.txt")
        .unwrap()
        .is_some());
    assert_eq!(
        client
            .download_item_full(&tok, &pc_ks_id, None, true)
            .await
            .unwrap()
            .bytes,
        b"srv-ks",
        "post-conflict edit MUST NOT overwrite server after KeepServer"
    );

    // 5. Full lock-vs-wipe + same-User unlock + different-User wipe proof on Local Disk!
    prove_lock_vs_wipe_end_to_end(&server, false).await;
}

#[tokio::test]
#[ignore = "requires compiled outpost and outpost-fakes3 binaries; run via drive/ci/01-core.sh"]
async fn live_fake_s3_async_202_causal_replay_conflicts_and_lock_wipe() {
    let server = LiveOutpostServer::start_fake_s3().await;
    let (client, creds) = server.login_drive_device("ThinkPad-S3").await;
    let tok = creds.access_token.expose_secret().to_string();

    let tmp = tempfile::tempdir().unwrap();
    let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
    let key = AccountKey::new(
        InstanceUrl::parse(&server.base_url).unwrap(),
        &server.user_id,
    )
    .unwrap();
    let storage = Arc::new(AccountStorage::open(&roots, &key).unwrap());
    let content_cache = Arc::new(
        ContentCache::new(client.clone(), Arc::clone(&storage), CacheConfig::default()).unwrap(),
    );
    let content_store: Arc<dyn ContentStore> = content_cache.clone();
    let os_adapter: Arc<dyn outpost_drive_core::adapter::OsSyncAdapter> =
        Arc::new(NoopOsSyncAdapter);
    let sync_engine = SyncEngine::new(
        client.clone(),
        Arc::clone(&storage),
        Arc::clone(&content_store),
        Arc::clone(&os_adapter),
    );
    let engine = OfflineWriteEngine::with_clock(
        client.clone(),
        Arc::clone(&storage),
        Arc::clone(&content_store),
        ReplayConfig {
            simple_upload_max_bytes: 32 * 1024,
            tus_chunk_bytes: 20 * 1024,
            ..ReplayConfig::default()
        },
        Arc::new(FixedTestClock(FIXED_TEST_TIMESTAMP)),
    );

    // Wait for starter S3 seed job (zero sleeps — pure SSE job.updated + GET /api/v1/jobs/{id}!).
    wait_for_any_s3_seed_jobs(&engine, &client, &tok).await;
    sync_engine.initial_sync(&tok).await.unwrap();

    // 1. Causal replay across S3 202 Accepted jobs:
    //    create_folder(S3Reports) -> create_folder(S3Archive) -> create_file(draft.md)
    //    -> S3 202 rename(final.md) -> S3 202 move(S3Archive) -> edit(chained post-job write_etag)!
    let f1 = engine.queue_create_folder(None, "S3Reports").unwrap();
    let f2 = engine.queue_create_folder(None, "S3Archive").unwrap();
    let file_op = engine
        .queue_create_file(f1.item_id.as_deref(), "draft.md", b"s3-v1")
        .unwrap();
    let local_fid = file_op.item_id.clone().unwrap();
    let _ren = engine.queue_rename(&local_fid, "final.md").unwrap();
    let _mov = engine
        .queue_move(&local_fid, f2.item_id.as_deref())
        .unwrap();
    let _ed = engine
        .queue_edit_file(&local_fid, b"s3-v2-after-202-rename-and-move")
        .unwrap();

    let rep = engine.replay_all(&tok).await.unwrap();
    assert!(
        rep.failed.is_empty(),
        "S3 replay failures: {:?}",
        rep.failed
    );
    assert_eq!(rep.completed.len(), 6);

    // Confirm BOTH rename and move waited on real S3 202 Accepted async job_ids!
    let mut rename_waited = false;
    let mut move_waited = false;
    for step in &rep.completed {
        if let ReplayStepOutcome::Completed {
            op,
            waited_job_id: Some(_),
            ..
        } = step
        {
            if op == "rename" {
                rename_waited = true;
            } else if op == "move" {
                move_waited = true;
            }
        }
    }
    assert!(rename_waited, "S3 rename MUST wait on 202 Accepted job_id");
    assert!(move_waited, "S3 move MUST wait on 202 Accepted job_id");

    let moved_item = storage
        .get_remote_item_by_path("S3Archive/final.md")
        .unwrap()
        .expect("S3Archive/final.md must exist after async S3 replay");
    assert_eq!(
        client
            .download_item_full(&tok, &moved_item.id, None, true)
            .await
            .unwrap()
            .bytes,
        b"s3-v2-after-202-rename-and-move"
    );

    // 2. Active Share-Link Trash-impact hold + S3 202 Accepted Trash job!
    let _share_id = server.web_create_share_link(&moved_item.id).await;
    let _tr = engine.queue_trash(&moved_item.id).unwrap().unwrap();
    let held = engine.replay_next(&tok).await.unwrap();
    let hold_id = match held {
        ReplayStepOutcome::HeldTrashImpact { conflict, .. } => {
            assert_eq!(conflict.active_share_count, 1);
            conflict.id
        }
        other => panic!("expected HeldTrashImpact on S3, got {other:?}"),
    };
    let trashed = engine
        .resolve_trash_impact(
            &tok,
            &hold_id,
            TrashImpactResolution::TrashAndRevokeShareLinks,
        )
        .await
        .unwrap();
    assert!(
        matches!(
            trashed,
            ReplayStepOutcome::Completed {
                waited_job_id: Some(_),
                ..
            }
        ),
        "S3 Trash confirmation MUST wait on 202 Accepted job_id, got {trashed:?}"
    );
    assert!(server
        .web_list_active_shares(&moved_item.id)
        .await
        .is_empty());

    // 3. tus resumable upload on S3!
    let s3_tus_bytes = vec![0x5Au8; 50 * 1024];
    let _tus_op = engine
        .queue_create_file(None, "s3_tus.bin", &s3_tus_bytes)
        .unwrap();
    let s3_tus_res = engine.replay_next(&tok).await.unwrap();
    assert!(matches!(
        s3_tus_res,
        ReplayStepOutcome::Completed { used_tus: true, .. }
    ));

    // 4. 412 version_conflict + Keep both on S3!
    let cnf_up = server
        .web_upload_file(None, "s3_conflict.md", b"s3-base", None)
        .await;
    let cnf_id = cnf_up["id"].as_str().unwrap().to_string();
    let cnf_etag = cnf_up["etag"].as_str().unwrap().to_string();
    sync_engine.initial_sync(&tok).await.unwrap();
    server
        .web_upload_file(None, "s3_conflict.md", b"s3-server-edit", Some(&cnf_etag))
        .await;
    engine.queue_edit_file(&cnf_id, b"s3-local-edit").unwrap();
    let held_cnf = engine.replay_next(&tok).await.unwrap();
    let cid = match held_cnf {
        ReplayStepOutcome::HeldConflict { conflict, .. } => conflict.id,
        other => panic!("expected HeldConflict on S3, got {other:?}"),
    };
    let kb = engine
        .resolve_conflict(&tok, &cid, ConflictResolution::KeepBoth)
        .await
        .unwrap();
    assert!(matches!(
        kb,
        ConflictResolutionOutcome::ResolvedKeepBoth { ref conflict_copy, .. }
        if conflict_copy.name == "s3_conflict (Conflict from ThinkPad-S3 2026-12-23).md"
    ));

    // 5. Full lock-vs-wipe + same-User unlock + different-User wipe proof on fake-S3!
    prove_lock_vs_wipe_end_to_end(&server, true).await;
}

fn find_repo_root() -> PathBuf {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    manifest_dir
        .ancestors()
        .find(|p| p.join("go.mod").is_file())
        .expect("locate repo root")
        .to_path_buf()
}

fn resolve_outpost_binary(temp_dir: &Path) -> PathBuf {
    if let Ok(from_env) = std::env::var("OUTPOST_BIN") {
        let trimmed = from_env.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            assert!(p.is_file(), "OUTPOST_BIN missing: {}", p.display());
            return p;
        }
    }
    let repo_root = find_repo_root();
    let built = temp_dir.join("outpost-live-offline-bin");
    let status = std::process::Command::new("go")
        .args(["build", "-o"])
        .arg(&built)
        .arg("./cmd/outpost")
        .current_dir(&repo_root)
        .status()
        .expect("go build ./cmd/outpost");
    assert!(status.success(), "go build ./cmd/outpost failed");
    built
}

fn resolve_fakes3_binary(temp_dir: &Path) -> PathBuf {
    if let Ok(from_env) = std::env::var("OUTPOST_FAKES3_BIN") {
        let trimmed = from_env.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            assert!(p.is_file(), "OUTPOST_FAKES3_BIN missing: {}", p.display());
            return p;
        }
    }
    let repo_root = find_repo_root();
    let built = temp_dir.join("outpost-fakes3-bin");
    let status = std::process::Command::new("go")
        .args(["build", "-o"])
        .arg(&built)
        .arg("./cmd/outpost-fakes3")
        .current_dir(&repo_root)
        .status()
        .expect("go build ./cmd/outpost-fakes3");
    assert!(status.success(), "go build ./cmd/outpost-fakes3 failed");
    built
}

fn allocate_loopback_port() -> u16 {
    let listener = StdTcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
    listener.local_addr().expect("local addr").port()
}

fn write_test_pki(dir: &Path) -> (PathBuf, PathBuf, PathBuf) {
    let mut ca_params = CertificateParams::new(Vec::<String>::new()).unwrap();
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    ca_params
        .distinguished_name
        .push(DnType::CommonName, "Outpost Live Offline Test CA");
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
    fake_s3: Option<&FakeS3Process>,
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

    if let Some(s3) = fake_s3 {
        cmd.env("OUTPOST_STORAGE_BACKEND", "s3")
            .env("OUTPOST_STORAGE_S3_ENDPOINT", &s3.url)
            .env("OUTPOST_STORAGE_S3_REGION", &s3.region)
            .env("OUTPOST_STORAGE_S3_BUCKET", &s3.bucket)
            .env("OUTPOST_STORAGE_S3_PATH_STYLE", "true")
            .env("OUTPOST_STORAGE_S3_ACCESS_KEY_ID", &s3.access_key)
            .env("OUTPOST_STORAGE_S3_SECRET_ACCESS_KEY", &s3.secret_key);
    }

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

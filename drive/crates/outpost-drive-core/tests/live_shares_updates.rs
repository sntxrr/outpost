//! End-to-end live-TLS integration tests for Drive `Share Link` management and
//! `GET /api/v1/me/capabilities` outside-calls update-check gating against a
//! compiled local `outpost` binary over direct HTTPS with a custom test CA
//! (Ticket #1292 / ADR-0039).
//!
//! Marked `#[ignore]` so `cargo test --workspace` stays fast without a Go
//! toolchain; `drive/ci/01-core.sh` compiles `./cmd/outpost` and executes this
//! suite via `-- --ignored --nocapture`.
//!
//! Synchronizes strictly on observable stdout log events (`"listening with TLS"`),
//! `/readyz`, HTTP responses, and atomic request counters — ZERO `sleep` waits.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::fs;
use std::net::TcpListener as StdTcpListener;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use outpost_drive_core::auth::{BrowserOpener, LoginMode, LoginOptions, PendingLogin};
use outpost_drive_core::config::{DeviceMetadata, DriveClientConfig, InstanceUrl, UpdatesConfig};
use outpost_drive_core::http::{DriveHttpClient, UploadCollisionPolicy};
use outpost_drive_core::keystore::StoredCredentials;
use outpost_drive_core::tls::build_tls_client_config;
use outpost_drive_core::{
    CompatibilityState, CompatibilityStatus, CreateShareLinkRequest, DriveError, DriveVersion,
    FileUpdateStateStore, ListShareLinksOptions, NoticeSeverity, ShareLinkLifecycle,
    ShareLinkStatus, ShareLinksClient, UpdateAndCompatibilityStatus, UpdateCheckContext,
    UpdateChecker, UpdateCheckerConfig, UpdateClock, UpdateShareLinkRequest, UpdateStatusKind,
    DRIVE_PROTOCOL_REVISION,
};
use rcgen::{BasicConstraints, CertificateParams, DnType, IsCa, KeyPair};
use reqwest::{Method, StatusCode};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::process::{Child, Command};
use url::Url;

const MAX_PORT_BIND_ATTEMPTS: usize = 3;
const ADMIN_PASSWORD: &str = "correct horse battery staple";

struct NeverOpenBrowser;

impl BrowserOpener for NeverOpenBrowser {
    fn open_url(&self, _url: &str) -> outpost_drive_core::Result<()> {
        panic!("--no-browser mode must never invoke BrowserOpener");
    }
}

struct ManualClock {
    now: AtomicI64,
}

impl ManualClock {
    fn new(initial: i64) -> Arc<Self> {
        Arc::new(Self {
            now: AtomicI64::new(initial),
        })
    }

    fn advance(&self, secs: i64) {
        self.now.fetch_add(secs, Ordering::SeqCst);
    }
}

impl UpdateClock for ManualClock {
    fn now_unix_secs(&self) -> i64 {
        self.now.load(Ordering::SeqCst)
    }
}

struct LiveOutpostServer {
    child: Child,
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
                    started = Some((child, ready_addr));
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
                "email": "drive-shares-test@example.test",
                "username": "driveshares",
                "password": ADMIN_PASSWORD
            }))
            .send()
            .await
            .expect("POST /api/v1/auth/setup");
        assert_eq!(setup_resp.status(), StatusCode::CREATED);
        let session_cookie = extract_cookie(&setup_resp, "outpost_session");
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
            browser,
            session_cookie,
            user_id,
            _temp_dir: temp_dir,
        }
    }

    fn drive_client(&self, device_name: &str) -> DriveHttpClient {
        let instance_url = InstanceUrl::parse(&self.base_url).unwrap();
        let device = DeviceMetadata::current(device_name, "0.1.0");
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
            assert_eq!(authz_resp.status(), StatusCode::FOUND);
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
            assert_eq!(approve_resp.status(), StatusCode::OK);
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
            assert_eq!(cb_resp.status(), StatusCode::OK);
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

    async fn step_up_admin(&self) {
        let resp = self
            .browser
            .post(format!("{}/api/v1/auth/step-up", self.base_url))
            .header("Cookie", &self.session_cookie)
            .header("Origin", &self.base_url)
            .json(&serde_json::json!({ "password": ADMIN_PASSWORD }))
            .send()
            .await
            .expect("POST /api/v1/auth/step-up");
        assert_eq!(resp.status(), StatusCode::OK);
    }

    async fn patch_admin_settings(&self, patch: serde_json::Value) {
        let resp = self
            .browser
            .patch(format!("{}/api/v1/admin/settings", self.base_url))
            .header("Cookie", &self.session_cookie)
            .header("Origin", &self.base_url)
            .json(&patch)
            .send()
            .await
            .expect("PATCH /api/v1/admin/settings");
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        assert_eq!(
            status,
            StatusCode::OK,
            "PATCH /api/v1/admin/settings failed ({status}): {body}"
        );
    }
}

struct MockGitHubServer {
    addr: std::net::SocketAddr,
    hits: Arc<AtomicUsize>,
    requests: Arc<Mutex<Vec<String>>>,
    handle: tokio::task::JoinHandle<()>,
}

impl Drop for MockGitHubServer {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

async fn spawn_mock_github_releases(body: String) -> MockGitHubServer {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let hits = Arc::new(AtomicUsize::new(0));
    let requests = Arc::new(Mutex::new(Vec::new()));
    let hits_clone = Arc::clone(&hits);
    let reqs_clone = Arc::clone(&requests);

    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let mut buf = vec![0u8; 8192];
            let n = stream.read(&mut buf).await.unwrap_or(0);
            hits_clone.fetch_add(1, Ordering::SeqCst);
            reqs_clone
                .lock()
                .unwrap()
                .push(String::from_utf8_lossy(&buf[..n]).to_string());

            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nETag: \"gh-live-1\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes()).await;
            let _ = stream.shutdown().await;
        }
    });

    MockGitHubServer {
        addr,
        hits,
        requests,
        handle,
    }
}

fn extract_share_token(copyable_url: &str) -> String {
    let parsed = Url::parse(copyable_url).expect("parse copyable share URL");
    let path = parsed.path();
    path.strip_prefix("/s/")
        .filter(|t| !t.is_empty() && !t.contains('/'))
        .expect("copyable share URL must end in /s/<token>")
        .to_string()
}

#[tokio::test]
#[ignore = "requires compiled ./cmd/outpost binary; executed via drive/ci/01-core.sh"]
async fn live_tls_drive_share_links_and_capabilities_update_gating() {
    let mut server = LiveOutpostServer::start_and_setup().await;
    let (client, creds) = server.login_drive_device("ThinkPad X1 Carbon").await;
    let access = creds.access_token.expose_secret();
    let shares = ShareLinksClient::new(client.clone());

    // 1. Upload a Drive file using Drive OAuth credentials.
    let file_bytes = b"Outpost Drive Share Link live-TLS payload\nLine 2\n".to_vec();
    let uploaded = client
        .upload_drive_file_simple(
            access,
            None,
            "quarterly-report.txt",
            file_bytes.clone(),
            UploadCollisionPolicy::FailIfExists,
            None,
            Some("550e8400-e29b-41d4-a716-446655440201"),
        )
        .await
        .expect("upload Drive file");
    let item_id = uploaded.item.id.clone();

    let now_unix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;

    // 2. Create public Share Link with label, future expiry, and Idempotency-Key.
    let create_req = CreateShareLinkRequest::new(&item_id)
        .with_label("Board packet")
        .with_expires_in_secs(now_unix, 7 * 86_400)
        .with_idempotency_key("550e8400-e29b-41d4-a716-446655440202");
    let public_link = shares
        .create_share_link(access, &create_req)
        .await
        .expect("create public Share Link");
    assert_eq!(public_link.item_id, item_id);
    assert_eq!(public_link.label, "Board packet");
    assert_eq!(public_link.status, ShareLinkStatus::Active);
    assert!(public_link.can_copy);
    assert!(!public_link.password_protected);
    assert!(public_link.expires_at.is_some());

    // Idempotency-Key replay returns the exact same Share Link.
    let replay_link = shares
        .create_share_link(access, &create_req)
        .await
        .expect("idempotent replay of Share Link create");
    assert_eq!(replay_link.id, public_link.id);
    assert_eq!(replay_link.url, public_link.url);

    // 3. Verify copyable URL works end-to-end against the live TLS server.
    let copy_url = shares
        .copyable_url_for(&public_link)
        .expect("copyable URL present on created link");
    assert!(copy_url.starts_with(&format!("{}/s/", server.base_url)));
    assert_eq!(
        shares
            .get_copyable_url(access, &public_link.id)
            .await
            .expect("get_copyable_url"),
        Some(copy_url.clone())
    );

    let anon = reqwest::Client::builder()
        .use_preconfigured_tls(build_tls_client_config(Some(&server.ca_cert_path)).unwrap())
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();

    let page_resp = anon.get(&copy_url).send().await.expect("GET /s/<token>");
    assert_eq!(page_resp.status(), StatusCode::OK);
    assert_eq!(
        page_resp
            .headers()
            .get("referrer-policy")
            .and_then(|v| v.to_str().ok()),
        Some("no-referrer")
    );

    let public_token = extract_share_token(&copy_url);
    let pub_meta_resp = anon
        .get(format!(
            "{}/api/v1/public/shares/{public_token}",
            server.base_url
        ))
        .send()
        .await
        .expect("GET /api/v1/public/shares/{token}");
    assert_eq!(pub_meta_resp.status(), StatusCode::OK);
    let pub_meta: serde_json::Value = pub_meta_resp.json().await.unwrap();
    assert_eq!(pub_meta["name"].as_str(), Some("quarterly-report.txt"));
    assert_eq!(pub_meta["kind"].as_str(), Some("file"));
    assert!(
        pub_meta.get("content_sha256").is_none(),
        "public share metadata must omit content_sha256: {pub_meta}"
    );
    assert!(
        pub_meta.get("last_modified_device_name").is_none()
            && pub_meta.get("last_modified_source").is_none(),
        "public share metadata must omit device attribution: {pub_meta}"
    );

    let pub_dl_resp = anon
        .get(format!(
            "{}/api/v1/public/shares/{public_token}/download",
            server.base_url
        ))
        .send()
        .await
        .expect("GET public share download");
    assert_eq!(pub_dl_resp.status(), StatusCode::OK);
    assert_eq!(
        pub_dl_resp.bytes().await.unwrap().as_ref(),
        file_bytes.as_slice()
    );

    // 4. Create a password-protected Share Link with label + expiry and verify unlock flow.
    let secret_link = shares
        .create_share_link(
            access,
            &CreateShareLinkRequest::new(&item_id)
                .with_label("Protected review")
                .with_password("tricky-share-pass-2026")
                .with_expires_in_secs(now_unix, 2 * 86_400),
        )
        .await
        .expect("create password-protected Share Link");
    assert!(secret_link.password_protected);
    let secret_url = shares
        .copyable_url_for(&secret_link)
        .expect("copyable URL for protected link");
    let secret_token = extract_share_token(&secret_url);

    let locked_resp = anon
        .get(format!(
            "{}/api/v1/public/shares/{secret_token}",
            server.base_url
        ))
        .send()
        .await
        .expect("GET locked public share");
    assert_eq!(locked_resp.status(), StatusCode::UNAUTHORIZED);

    let unlock_resp = anon
        .post(format!(
            "{}/api/v1/public/shares/{secret_token}/unlock",
            server.base_url
        ))
        .header("Origin", &server.base_url)
        .json(&serde_json::json!({ "password": "tricky-share-pass-2026" }))
        .send()
        .await
        .expect("POST unlock public share");
    assert_eq!(unlock_resp.status(), StatusCode::NO_CONTENT);
    let unlock_cookie = extract_cookie(&unlock_resp, "outpost_share_unlock");

    let unlocked_dl = anon
        .get(format!(
            "{}/api/v1/public/shares/{secret_token}/download",
            server.base_url
        ))
        .header("Cookie", &unlock_cookie)
        .send()
        .await
        .expect("GET unlocked public share download");
    assert_eq!(unlocked_dl.status(), StatusCode::OK);
    assert_eq!(
        unlocked_dl.bytes().await.unwrap().as_ref(),
        file_bytes.as_slice()
    );

    // Drive OAuth tokens MUST NOT have access to POST /api/v1/shares/{id}/password/reveal (ADR-0039).
    let reveal_resp = client
        .request(
            Method::POST,
            &format!("/api/v1/shares/{}/password/reveal", secret_link.id),
            Some(access),
        )
        .unwrap()
        .send()
        .await
        .expect("POST password reveal");
    assert_eq!(reveal_resp.status(), StatusCode::FORBIDDEN);

    // 5. Update label in place (URL preserved) and verify active listing + cursor pagination.
    let updated = shares
        .update_share_link(
            access,
            &public_link.id,
            &UpdateShareLinkRequest {
                label: Some("Board packet v2".to_string()),
                ..Default::default()
            },
        )
        .await
        .expect("PATCH Share Link label");
    assert_eq!(updated.label, "Board packet v2");
    assert_eq!(updated.url, public_link.url);

    let active_for_item = shares
        .list_active_share_links(access, Some(&item_id))
        .await
        .expect("list active Share Links for item");
    assert_eq!(active_for_item.len(), 2);

    let page1 = shares
        .list_share_links_page(
            access,
            &ListShareLinksOptions {
                item_id: Some(item_id.clone()),
                lifecycle: Some(ShareLinkLifecycle::Current),
                limit: Some(1),
                ..Default::default()
            },
        )
        .await
        .expect("list page 1 with limit=1");
    assert_eq!(page1.items.len(), 1);
    assert!(page1.has_more);
    let page2 = shares
        .list_share_links_page(
            access,
            &ListShareLinksOptions {
                item_id: Some(item_id.clone()),
                lifecycle: Some(ShareLinkLifecycle::Current),
                cursor: page1.next_cursor.clone(),
                limit: Some(1),
                ..Default::default()
            },
        )
        .await
        .expect("list page 2");
    assert_eq!(page2.items.len(), 1);
    assert!(!page2.has_more);
    assert_ne!(page1.items[0].id, page2.items[0].id);

    // 6. Revoke public_link -> verify active list drops it, copyable URL is None, and public URL is 404.
    shares
        .revoke_share_link(access, &public_link.id)
        .await
        .expect("DELETE Share Link");

    let active_after_revoke = shares
        .list_active_share_links(access, Some(&item_id))
        .await
        .expect("list active Share Links after revoke");
    assert_eq!(active_after_revoke.len(), 1);
    assert_eq!(active_after_revoke[0].id, secret_link.id);

    let revoked_view = shares
        .get_share_link(access, &public_link.id)
        .await
        .expect("GET revoked Share Link");
    assert_eq!(revoked_view.status, ShareLinkStatus::Revoked);
    assert!(!revoked_view.can_copy);
    assert_eq!(shares.copyable_url_for(&revoked_view), None);
    assert_eq!(
        shares
            .get_copyable_url(access, &public_link.id)
            .await
            .expect("get_copyable_url on revoked link"),
        None
    );

    let revoked_public = anon
        .get(format!(
            "{}/api/v1/public/shares/{public_token}",
            server.base_url
        ))
        .send()
        .await
        .expect("GET revoked public share");
    assert_eq!(revoked_public.status(), StatusCode::NOT_FOUND);

    shares
        .revoke_share_link(access, &secret_link.id)
        .await
        .expect("revoke second Share Link");

    // 7. Admin pauses sharing -> live create_share_link surfaces SharingPaused, then re-enable.
    server.step_up_admin().await;
    server
        .patch_admin_settings(serde_json::json!({ "shares_enabled": false }))
        .await;
    let paused_caps = client
        .get_capabilities(access)
        .await
        .expect("GET capabilities while sharing paused");
    assert!(!paused_caps.share_links_enabled());
    let paused_err = shares
        .create_share_link(access, &CreateShareLinkRequest::new(&item_id))
        .await
        .expect_err("create Share Link must fail when sharing is paused");
    assert!(matches!(paused_err, DriveError::SharingPaused { .. }));

    server
        .patch_admin_settings(serde_json::json!({ "shares_enabled": true }))
        .await;

    // 8. Live capabilities outside-calls gating + structured UpdateAndCompatibilityStatus.
    let gh_releases = serde_json::json!([
        {
            "tag_name": "v1.5.0",
            "draft": false,
            "prerelease": false,
            "html_url": "https://github.com/tumbleweedlabs/outpost/releases/tag/v1.5.0"
        },
        {
            "tag_name": "mobile-v1.0.0",
            "draft": false,
            "prerelease": false,
            "html_url": "https://github.com/tumbleweedlabs/outpost/releases/tag/mobile-v1.0.0"
        },
        {
            "tag_name": "drive-v0.2.0-rc.1",
            "draft": false,
            "prerelease": true,
            "html_url": "https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.2.0-rc.1"
        },
        {
            "tag_name": "drive-v0.2.0",
            "draft": false,
            "prerelease": false,
            "html_url": "https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.2.0",
            "published_at": "2026-12-23T00:00:00Z"
        }
    ])
    .to_string();
    let mock_gh = spawn_mock_github_releases(gh_releases).await;

    let state_dir = tempfile::tempdir().unwrap();
    let state_store = Arc::new(FileUpdateStateStore::new(
        state_dir.path().join("update_check.json"),
    ));
    let clock = ManualClock::new(1_800_000_000);
    let checker = UpdateChecker::new(
        UpdateCheckerConfig {
            releases_url: format!(
                "http://{}/repos/tumbleweedlabs/outpost/releases",
                mock_gh.addr
            ),
            current_version: DriveVersion::parse_app_version("0.1.0").unwrap(),
            ..Default::default()
        },
        clock.clone() as Arc<dyn UpdateClock>,
        state_store,
    )
    .unwrap();
    let local_cfg = UpdatesConfig::default();

    // Signed out and unknown-capabilities checks make ZERO requests.
    let signed_out_status = checker
        .check_if_due(&UpdateCheckContext {
            signed_in: false,
            capabilities: None,
            local_config: &local_cfg,
        })
        .await;
    assert_eq!(signed_out_status.state, UpdateStatusKind::SkippedSignedOut);

    let unknown_caps_status = checker
        .check_if_due(&UpdateCheckContext {
            signed_in: true,
            capabilities: None,
            local_config: &local_cfg,
        })
        .await;
    assert_eq!(
        unknown_caps_status.state,
        UpdateStatusKind::SkippedCapabilitiesUnknown
    );
    assert_eq!(mock_gh.hits.load(Ordering::SeqCst), 0);

    // Fetch live /api/v1/meta and /api/v1/me/capabilities (default external_lookups = true).
    let meta = client.get_meta().await.expect("GET /api/v1/meta");
    let live_caps = client
        .get_capabilities(access)
        .await
        .expect("GET /api/v1/me/capabilities");
    assert!(live_caps.allows_external_lookups());
    assert!(live_caps.share_links_enabled());

    let update_status = checker
        .check_if_due(&UpdateCheckContext {
            signed_in: true,
            capabilities: Some(&live_caps),
            local_config: &local_cfg,
        })
        .await;
    assert_eq!(update_status.state, UpdateStatusKind::UpdateAvailable);
    assert_eq!(update_status.latest_version.as_deref(), Some("0.2.0"));
    assert_eq!(update_status.release_tag.as_deref(), Some("drive-v0.2.0"));
    assert_eq!(mock_gh.hits.load(Ordering::SeqCst), 1);

    let compat_status = CompatibilityStatus::from_meta(&meta, DRIVE_PROTOCOL_REVISION);
    assert_eq!(compat_status.state, CompatibilityState::Compatible);
    assert!(!compat_status.sync_paused);
    assert!(
        compat_status.missing_capabilities.is_empty(),
        "live server should advertise all Wave 1 Drive capabilities: {:?}",
        compat_status.missing_capabilities
    );

    let combined = UpdateAndCompatibilityStatus::from_parts(compat_status, update_status);
    assert_eq!(combined.severity, NoticeSeverity::Info);
    assert_eq!(
        combined.banner_headline.as_deref(),
        Some("Update Outpost Drive")
    );
    assert_eq!(
        combined.action_url.as_deref(),
        Some("https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.2.0")
    );

    // Admin turns OFF external_lookups_enabled -> live /api/v1/me/capabilities flips false ->
    // even after advancing clock >24h, UpdateChecker makes ZERO HTTP calls!
    server
        .patch_admin_settings(serde_json::json!({ "external_lookups_enabled": false }))
        .await;
    let disabled_caps = client
        .get_capabilities(access)
        .await
        .expect("GET /api/v1/me/capabilities after external_lookups_enabled=false");
    assert!(!disabled_caps.allows_external_lookups());

    clock.advance(86_401);
    let suppressed = checker
        .check_if_due(&UpdateCheckContext {
            signed_in: true,
            capabilities: Some(&disabled_caps),
            local_config: &local_cfg,
        })
        .await;
    assert_eq!(suppressed.state, UpdateStatusKind::DisabledByInstance);
    assert_eq!(suppressed.allowed_by_instance, Some(false));
    assert_eq!(
        mock_gh.hits.load(Ordering::SeqCst),
        1,
        "external_lookups=false on live Instance must suppress GitHub update check"
    );

    // Verify one-click disable_optional_external_calls also keeps external lookups disabled.
    server
        .patch_admin_settings(serde_json::json!({ "external_lookups_enabled": true }))
        .await;
    server
        .patch_admin_settings(serde_json::json!({ "disable_optional_external_calls": true }))
        .await;
    let one_click_caps = client
        .get_capabilities(access)
        .await
        .expect("GET capabilities after one-click disable");
    assert!(!one_click_caps.allows_external_lookups());
    let suppressed_one_click = checker
        .check_if_due(&UpdateCheckContext {
            signed_in: true,
            capabilities: Some(&one_click_caps),
            local_config: &local_cfg,
        })
        .await;
    assert_eq!(
        suppressed_one_click.state,
        UpdateStatusKind::DisabledByInstance
    );
    assert_eq!(mock_gh.hits.load(Ordering::SeqCst), 1);

    // Re-enabling external_lookups_enabled restores the daily check cleanly.
    server
        .patch_admin_settings(serde_json::json!({ "external_lookups_enabled": true }))
        .await;
    let reenabled_caps = client
        .get_capabilities(access)
        .await
        .expect("GET capabilities after re-enable");
    assert!(reenabled_caps.allows_external_lookups());
    let resumed = checker
        .check_if_due(&UpdateCheckContext {
            signed_in: true,
            capabilities: Some(&reenabled_caps),
            local_config: &local_cfg,
        })
        .await;
    assert_eq!(resumed.state, UpdateStatusKind::UpdateAvailable);
    assert_eq!(mock_gh.hits.load(Ordering::SeqCst), 2);

    // Verify captured GitHub requests carried ZERO telemetry headers.
    for req in mock_gh.requests.lock().unwrap().iter() {
        let lower = req.to_ascii_lowercase();
        assert!(lower.contains("user-agent: outpostdrive\r\n"));
        assert!(!lower.contains("authorization:"));
        assert!(!lower.contains("x-outpost-drive-protocol:"));
    }

    let _ = server.child.start_kill();
    let _ = server.child.wait().await;
}

fn allocate_loopback_port() -> u16 {
    let listener = StdTcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
    listener.local_addr().unwrap().port()
}

fn extract_cookie(resp: &reqwest::Response, name: &str) -> String {
    let prefix = format!("{name}=");
    let host_prefix = format!("__Host-{name}=");
    for val in resp.headers().get_all(reqwest::header::SET_COOKIE) {
        if let Ok(s) = val.to_str() {
            if let Some(pair) = s.split(';').next() {
                if pair.starts_with(&host_prefix) || pair.starts_with(&prefix) {
                    return pair.to_string();
                }
            }
        }
    }
    panic!("missing {name} Set-Cookie header");
}

fn resolve_outpost_binary(temp_dir: &Path) -> PathBuf {
    if let Ok(bin) = std::env::var("OUTPOST_BIN") {
        let p = PathBuf::from(bin);
        if p.is_file() {
            return p;
        }
    }
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        .expect("resolve repo root");
    let out = temp_dir.join("outpost");
    let status = std::process::Command::new("go")
        .current_dir(repo_root)
        .env("CGO_ENABLED", "0")
        .args(["build", "-o", out.to_str().unwrap(), "./cmd/outpost"])
        .status()
        .expect("invoke go build ./cmd/outpost");
    assert!(status.success(), "go build ./cmd/outpost failed");
    out
}

fn write_test_pki(dir: &Path) -> (PathBuf, PathBuf, PathBuf) {
    let mut ca_params = CertificateParams::default();
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    ca_params
        .distinguished_name
        .push(DnType::CommonName, "Outpost Drive Shares Test CA");
    let ca_key = KeyPair::generate().unwrap();
    let ca_cert = ca_params.self_signed(&ca_key).unwrap();

    let server_params =
        CertificateParams::new(vec!["127.0.0.1".to_string(), "localhost".to_string()]).unwrap();
    let server_key = KeyPair::generate().unwrap();
    let server_cert = server_params
        .signed_by(&server_key, &ca_cert, &ca_key)
        .unwrap();

    let ca_path = dir.join("ca.pem");
    let cert_path = dir.join("server.pem");
    let key_path = dir.join("server-key.pem");
    fs::write(&ca_path, ca_cert.pem()).unwrap();
    fs::write(&cert_path, server_cert.pem()).unwrap();
    fs::write(&key_path, server_key.serialize_pem()).unwrap();
    (ca_path, cert_path, key_path)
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
            match lines.next_line().await {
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
                        "outpost exited before listening (status={status:?})\nstdout:\n{collected_stdout}\nstderr:\n{err_text}"
                    ));
                }
                Err(e) => return Err(format!("read outpost stdout: {e}")),
            }
        }
    })
    .await;

    match ready_res {
        Ok(Ok(addr)) => {
            // Drain stdout so the child never blocks on a full pipe.
            tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
            Ok((child, addr))
        }
        Ok(Err(e)) => {
            let _ = child.start_kill();
            let _ = child.wait().await;
            Err(e)
        }
        Err(_) => {
            let _ = child.start_kill();
            let _ = child.wait().await;
            let err_text = stderr_buf.lock().map(|g| g.clone()).unwrap_or_default();
            Err(format!(
                "timed out waiting for outpost TLS startup\nstdout:\n{collected_stdout}\nstderr:\n{err_text}"
            ))
        }
    }
}

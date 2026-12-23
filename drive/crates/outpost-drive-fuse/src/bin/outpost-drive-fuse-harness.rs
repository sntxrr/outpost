//! Dedicated real-`/dev/fuse` integration test harness for `outpost-drive-fuse`
//! against a live compiled `outpost` HTTPS server (Ticket #1293 / ADR-0039).
//!
//! Invoked by `drive/ci/02-fuse.sh`. Also supports `--stale-mount-victim <mountpoint>`
//! as a child process mode to create a genuine kernel `ENOTCONN` stale FUSE mount
//! (killed with `SIGKILL` without `AutoUnmount`) so stale-mount recovery is proved
//! end-to-end against the real Linux kernel.
//!
//! Synchronizes strictly on observable events (`"listening with TLS"`, `/proc/self/mountinfo`,
//! `dbus-daemon --print-address=1`, and tokio channels) — ZERO `sleep` or fixed wall-clock waits.

#![allow(clippy::unwrap_used, clippy::expect_used)]

#[cfg(not(target_os = "linux"))]
fn main() {
    eprintln!("outpost-drive-fuse-harness is only supported on Linux");
    std::process::exit(1);
}

#[cfg(target_os = "linux")]
#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() == 3 && args[1] == "--stale-mount-victim" {
        linux_harness::run_stale_mount_victim(&args[2]);
        return;
    }
    linux_harness::run_all_scenarios().await;
}

#[cfg(target_os = "linux")]
mod linux_harness {
    use std::fs;
    use std::future::Future;
    use std::io::Write;
    use std::net::TcpListener as StdTcpListener;
    use std::os::unix::fs::{FileExt, MetadataExt, PermissionsExt};
    use std::path::{Path, PathBuf};
    use std::pin::Pin;
    use std::process::Stdio;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use fuser::asynchronous::{AsyncAdapter, AsyncFilesystem, AttrResponse, RequestContext};
    use fuser::{
        Config, Errno, FileAttr, FileHandle, FileType, INodeNo, MountOption, Session, SessionACL,
    };
    use outpost_drive_core::adapter::LocalContentStore;
    use outpost_drive_core::auth::{BrowserOpener, LoginMode, LoginOptions, PendingLogin};
    use outpost_drive_core::config::{AccountKey, DeviceMetadata, DriveClientConfig, InstanceUrl};
    use outpost_drive_core::content::{CacheConfig, ContentCache, CACHE_BLOCK_SIZE};
    use outpost_drive_core::http::{DriveHttpClient, ThumbnailFetchResponse};
    use outpost_drive_core::keystore::StoredCredentials;
    use outpost_drive_core::offline::{OfflineWriteEngine, ReplayConfig};
    use outpost_drive_core::storage::{AccountStorage, StorageRoots};
    use outpost_drive_core::sync::SyncEngine;
    use outpost_drive_core::tls::build_tls_client_config;
    use outpost_drive_fuse::{
        baloofilerc_contains_excluded_folder, cleanup_stale_mount, encode_rgba_png,
        ensure_baloo_excluded_in, file_uri_for_path, find_mountinfo_entry, is_mountpoint_enotconn,
        mount_drive, parse_png_summary, read_proc_mountinfo, run_prepare_for_sleep_loop,
        wait_for_mount_in_mountinfo, BalooCommandRunner, BalooCommandStatus, BalooExclusionOutcome,
        FuseFsOptions, FuseMountConfig, HttpThumbnailFetcher, ManualGuardClock, OutpostFuseFs,
        ProcessCmdlineReader, ReadGuard, ReadGuardContext, ReadGuardDecision, SleepGuard,
        StaleMountCleanup, StaticAccessProvider, ThumbnailFetcher, ThumbnailGuardConfig,
        ThumbnailJobState, ThumbnailMetadata, ThumbnailReadGuard,
        TrackerIgnoreVirtualEntryProvider, FUSE_FSNAME, FUSE_SUBTYPE, LOGIN1_INTERFACE,
        LOGIN1_PATH, PREPARE_FOR_SLEEP_SIGNAL, THUMB_TEXT_MTIME, THUMB_TEXT_SIZE, THUMB_TEXT_URI,
    };
    use rcgen::{BasicConstraints, CertificateParams, DnType, IsCa, KeyPair};
    use tokio::io::{AsyncBufReadExt, BufReader};
    use tokio::process::{Child, Command};
    use tokio::sync::{mpsc, oneshot};
    use tokio_util::sync::CancellationToken;
    use url::Url;

    const MAX_PORT_BIND_ATTEMPTS: usize = 3;

    struct NeverOpenBrowser;
    impl BrowserOpener for NeverOpenBrowser {
        fn open_url(&self, _url: &str) -> outpost_drive_core::Result<()> {
            panic!("--no-browser mode must never invoke BrowserOpener");
        }
    }

    struct LiveOutpostServer {
        child: Child,
        data_dir: PathBuf,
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
        async fn start() -> Self {
            let temp_dir = tempfile::tempdir().expect("create temp dir");
            let binary = resolve_outpost_binary(temp_dir.path());
            let (ca_cert_path, server_cert_path, server_key_path) = write_test_pki(temp_dir.path());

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
                )
                .await
                {
                    Ok((child, ready_addr)) => {
                        started = Some((child, ready_addr, data_dir));
                        break;
                    }
                    Err(err) => last_err = err,
                }
            }

            let (child, ready_addr, data_dir) = started
                .unwrap_or_else(|| panic!("failed to start live outpost HTTPS:\n{last_err}"));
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
                    "email": "alice-fuse@example.test",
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
                data_dir,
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
            let device = DeviceMetadata::current(device_name, "0.1.0-fuse-test");
            DriveHttpClient::new(
                DriveClientConfig::new(instance_url)
                    .with_ca_cert(&self.ca_cert_path)
                    .with_device(device),
            )
            .unwrap()
        }

        async fn login_drive_device(
            &self,
            device_name: &str,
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
                    .header("Cookie", &cookie)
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
                tokens.into_stored_credentials(instance_url, &self.user_id),
            )
        }

        async fn web_upload_file(
            &self,
            parent_id: Option<&str>,
            name: &str,
            bytes: &[u8],
        ) -> serde_json::Value {
            let mut url =
                Url::parse(&format!("{}/api/v1/drive/items/upload", self.base_url)).unwrap();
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
            assert!(
                resp.status().is_success(),
                "web upload {name} failed: {}",
                resp.status()
            );
            resp.json().await.unwrap()
        }

        async fn web_create_share_link(&self, item_id: &str) -> (String, String) {
            let resp = self
                .browser
                .post(format!("{}/api/v1/shares", self.base_url))
                .header("Cookie", &self.session_cookie)
                .header("Origin", &self.base_url)
                .json(&serde_json::json!({ "item_id": item_id, "label": "FUSE Atomic Test Link" }))
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), reqwest::StatusCode::CREATED);
            let body: serde_json::Value = resp.json().await.unwrap();
            let id = body["id"].as_str().unwrap().to_string();
            let token = body["token"]
                .as_str()
                .map(ToOwned::to_owned)
                .or_else(|| {
                    body["url"]
                        .as_str()
                        .and_then(|u| u.trim_end_matches('/').rsplit('/').next())
                        .map(ToOwned::to_owned)
                })
                .expect("extract share link token");
            (id, token)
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

        async fn public_download_share(&self, token: &str) -> Vec<u8> {
            let resp = self
                .browser
                .get(format!(
                    "{}/api/v1/public/shares/{token}/download",
                    self.base_url
                ))
                .send()
                .await
                .unwrap();
            assert_eq!(
                resp.status(),
                reqwest::StatusCode::OK,
                "public share content download failed"
            );
            resp.bytes().await.unwrap().to_vec()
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
    }

    struct DynamicCmdlineReader {
        argv: Mutex<Vec<String>>,
    }

    impl DynamicCmdlineReader {
        fn new(initial: &[&str]) -> Self {
            Self {
                argv: Mutex::new(initial.iter().map(|s| (*s).to_string()).collect()),
            }
        }

        fn set(&self, next: &[&str]) {
            *self.argv.lock().unwrap() = next.iter().map(|s| (*s).to_string()).collect();
        }
    }

    impl ProcessCmdlineReader for DynamicCmdlineReader {
        fn read_cmdline(&self, _pid: u32) -> Option<Vec<String>> {
            Some(self.argv.lock().unwrap().clone())
        }
    }

    struct GatingHttpThumbnailFetcher {
        inner: HttpThumbnailFetcher,
        gated_item_id: String,
        gate: Mutex<Option<oneshot::Receiver<()>>>,
    }

    impl ThumbnailFetcher for GatingHttpThumbnailFetcher {
        fn fetch_thumbnail<'a>(
            &'a self,
            item_id: &'a str,
            show_hidden: bool,
        ) -> Pin<
            Box<
                dyn Future<Output = outpost_drive_core::Result<ThumbnailFetchResponse>> + Send + 'a,
            >,
        > {
            let rx = if item_id == self.gated_item_id {
                self.gate.lock().unwrap().take()
            } else {
                None
            };
            Box::pin(async move {
                if let Some(rx) = rx {
                    let _ = rx.await;
                }
                self.inner.fetch_thumbnail(item_id, show_hidden).await
            })
        }
    }

    struct MissingBalooRunner;
    impl BalooCommandRunner for MissingBalooRunner {
        fn add_exclude_folder(&self, _mountpoint: &Path) -> std::io::Result<BalooCommandStatus> {
            Ok(BalooCommandStatus::NotFound)
        }
    }

    fn build_sample_png_bytes(width: u32, height: u32, rgba_pixel: [u8; 4]) -> Vec<u8> {
        let mut pixels = Vec::with_capacity((width * height * 4) as usize);
        for _ in 0..(width * height) {
            pixels.extend_from_slice(&rgba_pixel);
        }
        encode_rgba_png(
            width,
            height,
            &pixels,
            &ThumbnailMetadata {
                uri: "file:///seed".to_string(),
                mtime_secs: 0,
                size_bytes: 0,
            },
        )
        .unwrap()
    }

    fn build_color_420_jpeg_bytes() -> Vec<u8> {
        // Genuine 24x16 multi-block 4:2:0 YCbCr color JPEG (4 quadrants) accepted by Go's `image/jpeg.Decode`.
        vec![
            0xff, 0xd8, 0xff, 0xdb, 0x00, 0x84, 0x00, 0x03, 0x02, 0x02, 0x03, 0x02, 0x02, 0x03,
            0x03, 0x03, 0x03, 0x04, 0x03, 0x03, 0x04, 0x05, 0x08, 0x05, 0x05, 0x04, 0x04, 0x05,
            0x0a, 0x07, 0x07, 0x06, 0x08, 0x0c, 0x0a, 0x0c, 0x0c, 0x0b, 0x0a, 0x0b, 0x0b, 0x0d,
            0x0e, 0x12, 0x10, 0x0d, 0x0e, 0x11, 0x0e, 0x0b, 0x0b, 0x10, 0x16, 0x10, 0x11, 0x13,
            0x14, 0x15, 0x15, 0x15, 0x0c, 0x0f, 0x17, 0x18, 0x16, 0x14, 0x18, 0x12, 0x14, 0x15,
            0x14, 0x01, 0x03, 0x04, 0x04, 0x05, 0x04, 0x05, 0x09, 0x05, 0x05, 0x09, 0x14, 0x0d,
            0x0b, 0x0d, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14,
            0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14,
            0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14,
            0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0xff, 0xc0, 0x00, 0x11,
            0x08, 0x00, 0x10, 0x00, 0x18, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11,
            0x01, 0xff, 0xc4, 0x01, 0xa2, 0x00, 0x00, 0x01, 0x05, 0x01, 0x01, 0x01, 0x01, 0x01,
            0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05,
            0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x10, 0x00, 0x02, 0x01, 0x03, 0x03, 0x02, 0x04,
            0x03, 0x05, 0x05, 0x04, 0x04, 0x00, 0x00, 0x01, 0x7d, 0x01, 0x02, 0x03, 0x00, 0x04,
            0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71, 0x14,
            0x32, 0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0, 0x24,
            0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27,
            0x28, 0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46,
            0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64,
            0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a,
            0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97,
            0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3,
            0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8,
            0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2, 0xe3,
            0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7,
            0xf8, 0xf9, 0xfa, 0x01, 0x00, 0x03, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01,
            0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07,
            0x08, 0x09, 0x0a, 0x0b, 0x11, 0x00, 0x02, 0x01, 0x02, 0x04, 0x04, 0x03, 0x04, 0x07,
            0x05, 0x04, 0x04, 0x00, 0x01, 0x02, 0x77, 0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05,
            0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71, 0x13, 0x22, 0x32, 0x81, 0x08,
            0x14, 0x42, 0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0, 0x15, 0x62, 0x72,
            0xd1, 0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26, 0x27,
            0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47,
            0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65,
            0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x82,
            0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97,
            0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3,
            0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8,
            0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe2, 0xe3, 0xe4,
            0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9,
            0xfa, 0xff, 0xda, 0x00, 0x0c, 0x03, 0x01, 0x00, 0x02, 0x11, 0x03, 0x11, 0x00, 0x3f,
            0x00, 0xf1, 0x2a, 0xee, 0xbe, 0x17, 0xff, 0x00, 0xcc, 0x4f, 0xfe, 0xd9, 0x7f, 0xec,
            0xf5, 0xe2, 0xf5, 0xf5, 0x9f, 0xec, 0x19, 0xff, 0x00, 0x33, 0xcf, 0xfd, 0xb8, 0xff,
            0x00, 0xed, 0xc5, 0x75, 0x78, 0x83, 0xe1, 0xb7, 0xfa, 0x9f, 0xc3, 0x58, 0xac, 0xef,
            0xeb, 0x7e, 0xd7, 0xd9, 0x72, 0x7b, 0xbc, 0x9c, 0xb7, 0xe6, 0xa9, 0x08, 0x7c, 0x5c,
            0xf2, 0xb5, 0xb9, 0xaf, 0xb3, 0xbd, 0xad, 0xe6, 0x7d, 0x8f, 0x12, 0xf1, 0xff, 0x00,
            0xfa, 0xff, 0x00, 0x95, 0x56, 0xe1, 0xaf, 0xaa, 0xfb, 0x0f, 0x6f, 0xcb, 0xef, 0xf3,
            0xf3, 0xf2, 0xf2, 0x49, 0x54, 0xf8, 0x79, 0x21, 0x7b, 0xf2, 0x5b, 0xe2, 0x56, 0xbd,
            0xf5, 0xb5, 0x9e, 0x7d, 0x15, 0xf6, 0x1d, 0x15, 0xfc, 0x6b, 0xfe, 0xb3, 0x7f, 0xd3,
            0x9f, 0xfc, 0x9b, 0xff, 0x00, 0xb5, 0x3f, 0x0b, 0xff, 0x00, 0x88, 0x55, 0xff, 0x00,
            0x51, 0xbf, 0xf9, 0x4f, 0xff, 0x00, 0xb7, 0x3f, 0xff, 0xd9,
        ]
    }

    #[derive(Clone)]
    struct TestReadGuard {
        deny_filename: Arc<Mutex<Option<String>>>,
        stall_filename: Arc<Mutex<Option<String>>>,
        stalled_tx: Arc<Mutex<Option<mpsc::UnboundedSender<String>>>>,
        readdir_seen: Arc<Mutex<Vec<String>>>,
    }

    impl TestReadGuard {
        fn new() -> Self {
            Self {
                deny_filename: Arc::new(Mutex::new(None)),
                stall_filename: Arc::new(Mutex::new(None)),
                stalled_tx: Arc::new(Mutex::new(None)),
                readdir_seen: Arc::new(Mutex::new(Vec::new())),
            }
        }
    }

    impl ReadGuard for TestReadGuard {
        fn check_read<'a>(
            &'a self,
            ctx: ReadGuardContext<'a>,
        ) -> Pin<Box<dyn Future<Output = ReadGuardDecision> + Send + 'a>> {
            let deny_match = self
                .deny_filename
                .lock()
                .unwrap()
                .as_deref()
                .is_some_and(|name| ctx.rel_path == name);
            let stall_match = self
                .stall_filename
                .lock()
                .unwrap()
                .as_deref()
                .is_some_and(|name| ctx.rel_path == name);
            let rel_owned = ctx.rel_path.to_string();
            let tx = self.stalled_tx.lock().unwrap().clone();

            Box::pin(async move {
                if deny_match {
                    return ReadGuardDecision::Deny(libc::EIO);
                }
                if stall_match {
                    if let Some(sender) = tx {
                        let _ = sender.send(rel_owned);
                    }
                    // Block indefinitely until cancelled by PrepareForSleep, FUSE_INTERRUPT,
                    // or bounded io_timeout!
                    std::future::pending::<ReadGuardDecision>().await
                } else {
                    ReadGuardDecision::Allow
                }
            })
        }

        fn on_readdir(
            &self,
            _folder_rel_path: &str,
            items: &[outpost_drive_core::storage::RemoteDriveItem],
        ) {
            let mut seen = self.readdir_seen.lock().unwrap();
            for item in items {
                seen.push(item.path.clone());
            }
        }
    }

    pub async fn run_all_scenarios() {
        println!("==> Starting live Outpost HTTPS server for FUSE3 harness");
        let server = LiveOutpostServer::start().await;
        let (client, creds) = server.login_drive_device("linux-fuse-harness").await;
        let access_token = creds.access_token.expose_secret().to_string();

        let work_dir = tempfile::tempdir().expect("create harness workdir");
        let roots = StorageRoots::from_xdg_dirs(
            work_dir.path().join("xdg-cache"),
            work_dir.path().join("xdg-data"),
        );
        let account_key = AccountKey::new(
            InstanceUrl::parse(&server.base_url).unwrap(),
            &server.user_id,
        )
        .unwrap();
        let storage = Arc::new(AccountStorage::open(&roots, &account_key).unwrap());
        let content_cache = Arc::new(
            ContentCache::new(client.clone(), Arc::clone(&storage), CacheConfig::default())
                .unwrap(),
        );
        let local_store = Arc::new(LocalContentStore::new(storage.paths().clone()));
        let offline_engine = Arc::new(OfflineWriteEngine::new(
            client.clone(),
            Arc::clone(&storage),
            local_store,
            ReplayConfig::default(),
        ));

        // Seed server files before initial sync.
        let cloud_payload = vec![b'C'; 10 * 1024]; // 10 KiB -> 20 512-byte blocks when cached
        let cloud_up = server
            .web_upload_file(None, "cloud-doc.txt", &cloud_payload)
            .await;
        let _cloud_id = cloud_up["id"].as_str().unwrap().to_string();

        let notes_dir_id = client
            .create_drive_folder_typed(&access_token, "Notes", None, true, None)
            .await
            .expect("ensure Notes folder")
            .id;
        let shared_up = server
            .web_upload_file(Some(&notes_dir_id), "shared-doc.md", b"v1-initial-content")
            .await;
        let shared_id = shared_up["id"].as_str().unwrap().to_string();
        let (_share_id, share_token) = server.web_create_share_link(&shared_id).await;
        assert_eq!(
            server.public_download_share(&share_token).await,
            b"v1-initial-content"
        );

        let guard_payload = b"guarded-media-bytes";
        let _guarded_up = server
            .web_upload_file(None, "guarded.bin", guard_payload)
            .await;

        let access_provider = Arc::new(StaticAccessProvider::online(access_token.clone()));
        let sleep_guard = Arc::new(SleepGuard::new());
        let read_guard = Arc::new(TestReadGuard::new());

        // Mount path intentionally contains a SPACE ("Outpost Drive") to verify mountinfo \040 handling!
        let mountpoint = work_dir.path().join("Outpost Drive");
        let fuse_fs = OutpostFuseFs::with_hooks(
            Arc::clone(&storage),
            Arc::clone(&content_cache),
            Arc::clone(&offline_engine),
            access_provider.clone(),
            Arc::clone(&sleep_guard),
            read_guard.clone(),
            Arc::new(TrackerIgnoreVirtualEntryProvider),
            FuseFsOptions {
                io_timeout: Duration::from_secs(10),
                ..FuseFsOptions::default()
            },
        )
        .expect("build OutpostFuseFs");

        let mut mount_cfg = FuseMountConfig::new(&mountpoint);
        mount_cfg.listen_prepare_for_sleep = false; // We test real D-Bus PrepareForSleep explicitly below!
        let mount_handle = mount_drive(fuse_fs, &mount_cfg, tokio::runtime::Handle::current())
            .expect("mount Outpost Drive FUSE3");

        let os_adapter = mount_handle.os_sync_adapter(Arc::clone(&storage));
        let sync_engine = SyncEngine::new(
            client.clone(),
            Arc::clone(&storage),
            Arc::clone(&content_cache) as Arc<dyn outpost_drive_core::adapter::ContentStore>,
            os_adapter,
        );
        sync_engine.initial_sync(&access_token).await.unwrap();

        // ------------------------------------------------------------------
        // Scenario 1: Mount options in /proc/self/mountinfo + VirtualEntryProvider
        // ------------------------------------------------------------------
        println!("  [1/11] Verifying mount options (subtype=outpost, fsname=outpost-drive, noatime, AutoUnmount, clone_fd) & virtual .trackerignore");
        let entries = read_proc_mountinfo().unwrap();
        let mnt = find_mountinfo_entry(&entries, &mountpoint)
            .expect("mountpoint must appear in /proc/self/mountinfo");
        assert_eq!(mnt.fs_type, format!("fuse.{FUSE_SUBTYPE}"));
        assert_eq!(mnt.source, FUSE_FSNAME);
        assert!(
            !mnt.source.starts_with("/dev/"),
            "fsname must be non-/dev/ so KDE Dolphin treats mount as remote/slow"
        );
        assert!(
            mnt.mount_options.iter().any(|o| o == "noatime"),
            "expected noatime in mount options: {:?}",
            mnt.mount_options
        );
        assert!(
            mount_handle.auto_unmount_active(),
            "expected AutoUnmount active on fusermount3 >= 3.15"
        );
        assert!(
            mount_handle.clone_fd_active(),
            "expected FUSE_DEV_IOC_CLONE (clone_fd) active"
        );

        let trackerignore_path = mountpoint.join(".trackerignore");
        let ti_meta = fs::metadata(&trackerignore_path).expect("stat .trackerignore");
        assert_eq!(ti_meta.len(), 0);
        assert_eq!(ti_meta.blocks(), 0);
        assert_eq!(fs::read(&trackerignore_path).unwrap(), b"");
        let write_err =
            fs::write(&trackerignore_path, b"nope").expect_err("virtual file must be RO");
        assert_eq!(write_err.raw_os_error(), Some(libc::EROFS));

        // ------------------------------------------------------------------
        // Scenario 2: Accurate st_blocks (0 for online_only, actual blocks when cached)
        // ------------------------------------------------------------------
        println!("  [2/8] Verifying accurate st_blocks (0 for online_only -> 20 after read -> 0 after Free Up Space)");
        let cloud_path = mountpoint.join("cloud-doc.txt");
        let meta_online_only = fs::metadata(&cloud_path).unwrap();
        assert_eq!(meta_online_only.len(), 10 * 1024);
        assert_eq!(
            meta_online_only.blocks(),
            0,
            "online_only file MUST report st_blocks == 0"
        );

        let read_bytes = fs::read(&cloud_path).unwrap();
        assert_eq!(read_bytes, cloud_payload);

        let meta_cached = fs::metadata(&cloud_path).unwrap();
        assert_eq!(
            meta_cached.blocks(),
            20,
            "10 KiB cached file MUST report 20 512-byte blocks"
        );

        content_cache.free_up_space_path("cloud-doc.txt").unwrap();
        let meta_freed = fs::metadata(&cloud_path).unwrap();
        assert_eq!(
            meta_freed.blocks(),
            0,
            "after Free Up Space, st_blocks MUST return to 0"
        );

        // Confirm readdir hook saw synced items (seam for #1294).
        let _root_names: Vec<String> = fs::read_dir(&mountpoint)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            read_guard
                .readdir_seen
                .lock()
                .unwrap()
                .iter()
                .any(|p| p == "cloud-doc.txt"),
            "ReadGuard::on_readdir must be notified on synced folder listing"
        );

        // ------------------------------------------------------------------
        // Scenario 3: POSIX edges (chmod/chown=0, symlink/link=EOPNOTSUPP, external symlink)
        // ------------------------------------------------------------------
        println!("  [3/8] Verifying POSIX edges (chmod/chown no-op, symlink/link EOPNOTSUPP, external host symlink)");
        fs::set_permissions(&cloud_path, fs::Permissions::from_mode(0o777))
            .expect("chmod must return 0");
        fs::set_permissions(mountpoint.join("Notes"), fs::Permissions::from_mode(0o700))
            .expect("chmod on dir must return 0");
        rustix::fs::chown(
            &cloud_path,
            Some(rustix::process::getuid()),
            Some(rustix::process::getgid()),
        )
        .expect("chown must return 0");

        let sym_err = std::os::unix::fs::symlink("cloud-doc.txt", mountpoint.join("bad-sym"))
            .expect_err("internal symlink must fail");
        assert_eq!(sym_err.raw_os_error(), Some(libc::EOPNOTSUPP));

        let link_err = fs::hard_link(&cloud_path, mountpoint.join("bad-hardlink"))
            .expect_err("internal hardlink must fail");
        assert_eq!(link_err.raw_os_error(), Some(libc::EOPNOTSUPP));

        // External host symlink pointing into the mount: ~/Notes -> ~/Outpost Drive/Notes
        let external_notes_link = work_dir.path().join("ExternalNotes");
        std::os::unix::fs::symlink(mountpoint.join("Notes"), &external_notes_link)
            .expect("create external host symlink into mount");
        let via_ext_file = external_notes_link.join("via-symlink.md");
        fs::write(&via_ext_file, b"written-through-external-symlink").unwrap();
        assert_eq!(
            fs::read(mountpoint.join("Notes/via-symlink.md")).unwrap(),
            b"written-through-external-symlink"
        );

        // ------------------------------------------------------------------
        // Scenario 4: Atomic editor save coalescing (Obsidian, LibreOffice, VS Code)
        // preserving stable item_id and active Share Link!
        // ------------------------------------------------------------------
        println!("  [4/8] Verifying Obsidian, LibreOffice, and VS Code atomic saves preserve item_id & active Share Link");
        let notes_dir = mountpoint.join("Notes");
        let shared_path = notes_dir.join("shared-doc.md");

        // 4A. Obsidian pattern: write hidden temp sibling -> rename onto target
        let obs_tmp = notes_dir.join(".shared-doc.md.tmp.9876");
        fs::write(&obs_tmp, b"v2-obsidian-atomic").unwrap();
        fs::rename(&obs_tmp, &shared_path).unwrap();
        assert!(!obs_tmp.exists());
        assert_eq!(fs::read(&shared_path).unwrap(), b"v2-obsidian-atomic");

        let rep = offline_engine.replay_all(&access_token).await.unwrap();
        assert!(rep.failed.is_empty(), "replay failed: {:?}", rep.failed);
        assert!(rep.conflicts_held.is_empty());
        assert_eq!(
            server.public_download_share(&share_token).await,
            b"v2-obsidian-atomic"
        );
        assert_eq!(server.web_list_active_shares(&shared_id).await.len(), 1);

        // 4B. LibreOffice pattern: .~lock.<file># (ignored) + lu1234.tmp -> rename onto target + unlink lock
        let lo_lock = notes_dir.join(".~lock.shared-doc.md#");
        fs::write(&lo_lock, b"alice,host,2026-12-23").unwrap();
        assert!(lo_lock.exists());
        let lo_tmp = notes_dir.join("lu445566.tmp");
        fs::write(&lo_tmp, b"v3-libreoffice-atomic").unwrap();
        fs::rename(&lo_tmp, &shared_path).unwrap();
        fs::remove_file(&lo_lock).unwrap();
        assert_eq!(fs::read(&shared_path).unwrap(), b"v3-libreoffice-atomic");

        let rep = offline_engine.replay_all(&access_token).await.unwrap();
        assert!(rep.failed.is_empty(), "replay failed: {:?}", rep.failed);
        assert_eq!(
            server.public_download_share(&share_token).await,
            b"v3-libreoffice-atomic"
        );

        // 4C. VS Code patterns: (1) ignored backup/temp `shared-doc.md~` renamed onto target,
        // and (2) O_WRONLY|O_TRUNC direct save.
        let vscode_tmp = notes_dir.join("shared-doc.md~");
        fs::write(&vscode_tmp, b"v4-vscode-ignored-temp-rename").unwrap();
        fs::rename(&vscode_tmp, &shared_path).unwrap();
        assert_eq!(
            fs::read(&shared_path).unwrap(),
            b"v4-vscode-ignored-temp-rename"
        );
        let rep = offline_engine.replay_all(&access_token).await.unwrap();
        assert!(rep.failed.is_empty());
        assert_eq!(
            server.public_download_share(&share_token).await,
            b"v4-vscode-ignored-temp-rename"
        );

        fs::write(&shared_path, b"v5-vscode-trunc").unwrap();
        assert_eq!(fs::read(&shared_path).unwrap(), b"v5-vscode-trunc");
        let rep = offline_engine.replay_all(&access_token).await.unwrap();
        assert!(rep.failed.is_empty());
        assert_eq!(
            server.public_download_share(&share_token).await,
            b"v5-vscode-trunc"
        );

        // 4D. Vim/Emacs backup-by-rename pattern: rename target -> target~ then create new target!
        let vim_backup = notes_dir.join("shared-doc.md~");
        fs::rename(&shared_path, &vim_backup).unwrap();
        assert_eq!(fs::read(&vim_backup).unwrap(), b"v5-vscode-trunc");
        assert!(!shared_path.exists());
        fs::write(&shared_path, b"v6-vim-backup-rename").unwrap();
        assert_eq!(fs::read(&shared_path).unwrap(), b"v6-vim-backup-rename");
        let rep = offline_engine.replay_all(&access_token).await.unwrap();
        assert!(
            rep.failed.is_empty() && rep.trash_impact_held.is_empty(),
            "Vim/Emacs backup-by-rename must preserve item_id without triggering Trash hold: failed={:?} held={:?}",
            rep.failed,
            rep.trash_impact_held
        );
        assert_eq!(
            server.public_download_share(&share_token).await,
            b"v6-vim-backup-rename"
        );
        fs::remove_file(&vim_backup).unwrap();

        // 4E. Two concurrent open writers on the same synced file share one working copy.
        {
            use std::os::unix::fs::FileExt;
            let concurrent_path = notes_dir.join("concurrent.txt");
            fs::write(&concurrent_path, b"0000000000").unwrap();
            let f1 = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(&concurrent_path)
                .unwrap();
            let f2 = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(&concurrent_path)
                .unwrap();
            f1.write_all_at(b"AAAA", 0).unwrap();
            f2.write_all_at(b"BBBB", 6).unwrap();
            drop(f1);
            drop(f2);
            assert_eq!(fs::read(&concurrent_path).unwrap(), b"AAAA00BBBB");
            let rep = offline_engine.replay_all(&access_token).await.unwrap();
            assert!(rep.failed.is_empty());
        }

        // Verify item_id remained identical and ZERO temp/lock files hit the server!
        let srv_page = client
            .list_drive_items_recursive(&access_token, None, Some(1000), true)
            .await
            .unwrap();
        let srv_shared = srv_page
            .items
            .iter()
            .find(|i| i.path == "Notes/shared-doc.md")
            .expect("Notes/shared-doc.md must exist on server");
        assert_eq!(
            srv_shared.id, shared_id,
            "atomic saves MUST preserve stable server item_id"
        );
        assert!(
            srv_page.items.iter().all(|i| !i.name.ends_with(".tmp")
                && !i.name.contains(".tmp.")
                && !i.name.starts_with(".~lock.")),
            "temp/lock files must never appear on server: {:?}",
            srv_page.items.iter().map(|i| &i.path).collect::<Vec<_>>()
        );
        assert!(
            srv_page
                .items
                .iter()
                .any(|i| i.path == "Notes/via-symlink.md"),
            "file written through external host symlink must sync to server"
        );

        // ------------------------------------------------------------------
        // Scenario 5: Ignore-list + .git/ local-only while .obsidian/ & dotfiles sync
        // ------------------------------------------------------------------
        println!(
            "  [5/8] Verifying .git/ and ignore-list files stay local-only while .obsidian/ and dotfiles sync"
        );
        // 5A. Server-side Notes/.obsidian/ (with hidden dotfiles inside) syncs cleanly into FUSE.
        let srv_notes_dir = server.find_notes_dir();
        fs::create_dir_all(srv_notes_dir.join(".obsidian")).unwrap();
        fs::write(
            srv_notes_dir.join(".obsidian/app.json"),
            br#"{"livePreview":true}"#,
        )
        .unwrap();
        fs::write(
            srv_notes_dir.join(".obsidian/.hidden-plugin-state"),
            b"sync-me-too",
        )
        .unwrap();
        server.trigger_rescan().await;
        sync_engine.initial_sync(&access_token).await.unwrap();

        assert_eq!(
            fs::read(mountpoint.join("Notes/.obsidian/app.json")).unwrap(),
            br#"{"livePreview":true}"#
        );
        assert_eq!(
            fs::read(mountpoint.join("Notes/.obsidian/.hidden-plugin-state")).unwrap(),
            b"sync-me-too"
        );

        // 5B. Local-only ignore layer (.git/, .DS_Store, *.swp, *~, #*#, .~lock.*#) works
        //     natively via POSIX syscalls with ZERO Pending Changes, while regular dotfiles
        //     (.editorconfig) sync cleanly to the server and .obsidian/ queues as synced.
        let vault_dir = mountpoint.join("Vault");
        fs::create_dir(&vault_dir).unwrap();
        let rep = offline_engine.replay_all(&access_token).await.unwrap();
        assert!(rep.failed.is_empty());
        assert!(storage.list_pending_changes().unwrap().is_empty());

        fs::create_dir_all(vault_dir.join(".git/objects/pack")).unwrap();
        fs::write(vault_dir.join(".git/HEAD"), b"ref: refs/heads/main\n").unwrap();
        fs::write(vault_dir.join(".git/index.lock"), b"lock-bytes").unwrap();
        fs::rename(
            vault_dir.join(".git/index.lock"),
            vault_dir.join(".git/index"),
        )
        .unwrap();
        assert_eq!(
            fs::read(vault_dir.join(".git/index")).unwrap(),
            b"lock-bytes"
        );

        fs::write(vault_dir.join(".DS_Store"), b"finder-junk").unwrap();
        fs::write(vault_dir.join("notes.md.swp"), b"vim-swap").unwrap();
        fs::write(vault_dir.join("draft.md~"), b"backup-tilde").unwrap();
        fs::write(vault_dir.join("#autosave.md#"), b"emacs-autosave").unwrap();
        fs::write(vault_dir.join(".~lock.Budget.ods#"), b"lo-lock").unwrap();

        // Open-then-unlink POSIX pattern on local-only ignored temp file keeps working via live OS fd!
        {
            use std::os::unix::fs::FileExt;
            let unlinked_tmp = vault_dir.join("ephemeral.swp");
            let f = fs::OpenOptions::new()
                .create(true)
                .truncate(true)
                .read(true)
                .write(true)
                .open(&unlinked_tmp)
                .unwrap();
            fs::remove_file(&unlinked_tmp).unwrap();
            f.write_all_at(b"still-writable-after-unlink", 0).unwrap();
            let mut buf = vec![0u8; 27];
            f.read_exact_at(&mut buf, 0).unwrap();
            assert_eq!(&buf, b"still-writable-after-unlink");
        }

        assert!(
            storage.list_pending_changes().unwrap().is_empty(),
            "ignored files and .git/ MUST NEVER create Pending Changes"
        );

        // Creating Vault/.obsidian/plugin.json via FUSE routes through the synced Pending Changes
        // layer (NOT local-ignored!), then removing it cancels the unsent local subtree cleanly.
        fs::create_dir(vault_dir.join(".obsidian")).unwrap();
        fs::write(vault_dir.join(".obsidian/plugin.json"), b"{}").unwrap();
        let obs_pending = storage.list_pending_changes().unwrap();
        assert!(
            obs_pending
                .iter()
                .any(|p| p.local_path.as_deref() == Some("Vault/.obsidian/plugin.json")),
            "FUSE MUST queue .obsidian/ writes as synced Pending Changes, got: {obs_pending:?}"
        );
        fs::remove_file(vault_dir.join(".obsidian/plugin.json")).unwrap();
        fs::remove_dir(vault_dir.join(".obsidian")).unwrap();
        assert!(storage.list_pending_changes().unwrap().is_empty());

        // Hidden dotfile inside Vault syncs cleanly over HTTP to the live server.
        fs::write(vault_dir.join(".editorconfig"), b"root = true\n").unwrap();
        let rep = offline_engine.replay_all(&access_token).await.unwrap();
        assert!(rep.failed.is_empty(), "replay failed: {:?}", rep.failed);
        assert!(storage.list_pending_changes().unwrap().is_empty());

        let srv_page = client
            .list_drive_items_recursive(&access_token, None, Some(1000), true)
            .await
            .unwrap();
        let srv_paths: Vec<&str> = srv_page.items.iter().map(|i| i.path.as_str()).collect();
        assert!(
            srv_paths.contains(&"Notes/.obsidian/app.json"),
            "Notes/.obsidian/app.json MUST sync: {srv_paths:?}"
        );
        assert!(
            srv_paths.contains(&"Notes/.obsidian/.hidden-plugin-state"),
            "Notes/.obsidian/.hidden-plugin-state MUST sync: {srv_paths:?}"
        );
        assert!(
            srv_paths.contains(&"Vault/.editorconfig"),
            "Vault/.editorconfig dotfile MUST sync: {srv_paths:?}"
        );
        for forbidden in [
            ".git",
            ".DS_Store",
            ".swp",
            "draft.md~",
            "#autosave.md#",
            ".~lock.",
            ".trackerignore",
        ] {
            assert!(
                srv_paths.iter().all(|p| !p.contains(forbidden)),
                "ignored/virtual entry {forbidden:?} MUST NEVER sync to server: {srv_paths:?}"
            );
        }

        // ------------------------------------------------------------------
        // Scenario 6: unlink/rmdir AND FreeDesktop .Trash-$UID -> Outpost server Trash
        // ------------------------------------------------------------------
        println!("  [6/8] Verifying unlink, rmdir, and FreeDesktop .Trash-$UID moves map directly to Outpost server Trash");
        fs::write(mountpoint.join("unlink-me.txt"), b"bye-unlink").unwrap();
        fs::create_dir(mountpoint.join("EmptyDir")).unwrap();
        fs::write(mountpoint.join("freedesktop-trash-me.txt"), b"bye-trash").unwrap();
        fs::create_dir(mountpoint.join("TrashFolder")).unwrap();
        fs::write(mountpoint.join("TrashFolder/inside.txt"), b"nested").unwrap();
        // Put a local-only `.git/HEAD` inside TrashFolder to prove trashing a synced folder
        // preserves local-only unpushed git data inside `.Trash-$UID/files/TrashFolder/.git/`!
        fs::create_dir_all(mountpoint.join("TrashFolder/.git")).unwrap();
        fs::write(
            mountpoint.join("TrashFolder/.git/HEAD"),
            b"ref: refs/heads/unpushed\n",
        )
        .unwrap();
        let rep = offline_engine.replay_all(&access_token).await.unwrap();
        assert!(rep.failed.is_empty());

        // Direct POSIX unlink & rmdir:
        fs::remove_file(mountpoint.join("unlink-me.txt")).unwrap();
        fs::remove_dir(mountpoint.join("EmptyDir")).unwrap();
        assert!(!mountpoint.join("unlink-me.txt").exists());
        assert!(!mountpoint.join("EmptyDir").exists());

        // Large-folder delete while listing (proves opendir snapshot stability — zero ENOTEMPTY):
        let large_dir = mountpoint.join("LargeDeleteDir");
        fs::create_dir(&large_dir).unwrap();
        for i in 0..120 {
            fs::write(large_dir.join(format!("item-{i:03}.txt")), b"x").unwrap();
        }
        fs::remove_dir_all(&large_dir)
            .expect("remove_dir_all on 120-file dir must not skip entries");
        assert!(!large_dir.exists());

        // FreeDesktop .Trash-$UID file-manager move:
        let uid = rustix::process::getuid().as_raw();
        let trash_root = mountpoint.join(format!(".Trash-{uid}"));
        fs::create_dir_all(trash_root.join("files")).unwrap();
        fs::create_dir_all(trash_root.join("info")).unwrap();
        fs::write(
            trash_root.join("info/freedesktop-trash-me.txt.trashinfo"),
            b"[Trash Info]\nPath=freedesktop-trash-me.txt\nDeletionDate=2026-12-23T12:00:00\n",
        )
        .unwrap();
        fs::rename(
            mountpoint.join("freedesktop-trash-me.txt"),
            trash_root.join("files/freedesktop-trash-me.txt"),
        )
        .unwrap();
        fs::rename(
            mountpoint.join("TrashFolder"),
            trash_root.join("files/TrashFolder"),
        )
        .unwrap();
        assert!(!mountpoint.join("freedesktop-trash-me.txt").exists());
        assert!(!mountpoint.join("TrashFolder").exists());
        // Local-only `.git/` inside the trashed folder MUST survive in local Trash!
        assert_eq!(
            fs::read(trash_root.join("files/TrashFolder/.git/HEAD")).unwrap(),
            b"ref: refs/heads/unpushed\n"
        );
        // Restoring a 0-byte server-trashed stub back into the synced tree MUST be refused
        // rather than silently uploading 0 bytes!
        let restore_err = fs::rename(
            trash_root.join("files/freedesktop-trash-me.txt"),
            mountpoint.join("restored-from-stub.txt"),
        )
        .expect_err("restoring synced Trash stub must be refused");
        assert_eq!(restore_err.raw_os_error(), Some(libc::EOPNOTSUPP));

        let rep = offline_engine.replay_all(&access_token).await.unwrap();
        assert!(
            rep.failed.is_empty(),
            "trash replay failed: {:?}",
            rep.failed
        );

        let srv_page = client
            .list_drive_items_recursive(&access_token, None, Some(1000), true)
            .await
            .unwrap();
        assert!(
            srv_page
                .items
                .iter()
                .all(|i| !i.path.contains(".Trash-") && !i.name.ends_with(".trashinfo")),
            ".Trash-$UID MUST NEVER sync to server Drive: {:?}",
            srv_page.items.iter().map(|i| &i.path).collect::<Vec<_>>()
        );

        let trash_items = server.web_list_trash().await;
        let trash_names: Vec<&str> = trash_items
            .iter()
            .filter_map(|v| v["original_path"].as_str())
            .collect();
        for expected in [
            "unlink-me.txt",
            "EmptyDir",
            "freedesktop-trash-me.txt",
            "TrashFolder",
        ] {
            assert!(
                trash_names.contains(&expected),
                "expected {expected:?} in Outpost server Trash, got: {trash_names:?}"
            );
        }
        assert!(
            trash_names.iter().all(|n| !n.starts_with(".Trash-")),
            ".Trash-$UID must never appear in server Trash either: {trash_names:?}"
        );

        // ------------------------------------------------------------------
        // Scenario 7: ReadGuard deny (no fake bytes) + Real D-Bus PrepareForSleep
        // interruptible read cancellation + post-resume recovery + bounded io_timeout
        // ------------------------------------------------------------------
        println!("  [7/8] Verifying ReadGuard deny, real D-Bus PrepareForSleep read cancellation, and bounded io_timeout");
        // 7A. ReadGuard Deny -> EIO (zero fake bytes)
        *read_guard.deny_filename.lock().unwrap() = Some("guarded.bin".to_string());
        let deny_err = fs::read(mountpoint.join("guarded.bin"))
            .expect_err("ReadGuard::Deny must fail POSIX read");
        assert_eq!(deny_err.raw_os_error(), Some(libc::EIO));
        *read_guard.deny_filename.lock().unwrap() = None;
        assert_eq!(
            fs::read(mountpoint.join("guarded.bin")).unwrap(),
            guard_payload
        );

        // 7B. Real private dbus-daemon emitting org.freedesktop.login1.Manager.PrepareForSleep(true/false)
        let (dbus_child, dbus_addr) = start_private_dbus_daemon().await;
        let listener_conn = zbus::connection::Builder::address(dbus_addr.as_str())
            .unwrap()
            .build()
            .await
            .expect("connect listener to private dbus-daemon");
        let sender_conn = zbus::connection::Builder::address(dbus_addr.as_str())
            .unwrap()
            .build()
            .await
            .expect("connect sender to private dbus-daemon");

        let (ready_tx, ready_rx) = oneshot::channel();
        let dbus_shutdown = CancellationToken::new();
        let listener_guard = Arc::clone(&sleep_guard);
        let listener_shutdown = dbus_shutdown.clone();
        let listener_task = tokio::spawn(async move {
            run_prepare_for_sleep_loop(
                listener_conn,
                listener_guard,
                listener_shutdown,
                Some(ready_tx),
            )
            .await
            .unwrap();
        });
        ready_rx.await.expect("PrepareForSleep listener registered");

        let (stalled_tx, mut stalled_rx) = mpsc::unbounded_channel();
        *read_guard.stalled_tx.lock().unwrap() = Some(stalled_tx);
        *read_guard.stall_filename.lock().unwrap() = Some("cloud-doc.txt".to_string());

        let cloud_path_clone = cloud_path.clone();
        let read_thread = std::thread::spawn(move || fs::read(&cloud_path_clone));

        // Wait deterministically until the FUSE read is actively blocked inside interruptible wait!
        let stalled_rel = tokio::time::timeout(Duration::from_secs(5), stalled_rx.recv())
            .await
            .expect("timed out waiting for FUSE read to enter stalled ReadGuard")
            .expect("stalled channel closed");
        assert_eq!(stalled_rel, "cloud-doc.txt");

        // Emit REAL org.freedesktop.login1.Manager.PrepareForSleep(true) over D-Bus!
        sender_conn
            .emit_signal(
                Option::<&str>::None,
                LOGIN1_PATH,
                LOGIN1_INTERFACE,
                PREPARE_FOR_SLEEP_SIGNAL,
                &(true,),
            )
            .await
            .expect("emit PrepareForSleep(true)");

        let sleep_read_res = tokio::task::spawn_blocking(move || read_thread.join().unwrap())
            .await
            .unwrap();
        let sleep_err =
            sleep_read_res.expect_err("PrepareForSleep(true) MUST cancel in-flight read");
        assert_eq!(
            sleep_err.raw_os_error(),
            Some(libc::EIO),
            "expected EIO on PrepareForSleep(true) cancellation"
        );
        assert!(sleep_guard.is_sleeping());

        // Already-cached files MUST STILL BE READABLE while sleeping (zero network needed)!
        assert_eq!(
            fs::read(mountpoint.join("guarded.bin")).unwrap(),
            guard_payload
        );

        // Emit PrepareForSleep(false) (resume!) and verify post-resume read succeeds.
        *read_guard.stall_filename.lock().unwrap() = None;
        sender_conn
            .emit_signal(
                Option::<&str>::None,
                LOGIN1_PATH,
                LOGIN1_INTERFACE,
                PREPARE_FOR_SLEEP_SIGNAL,
                &(false,),
            )
            .await
            .expect("emit PrepareForSleep(false)");
        // Wait deterministically until sleep_guard observes resume.
        let resume_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while sleep_guard.is_sleeping() {
            assert!(
                tokio::time::Instant::now() < resume_deadline,
                "PrepareForSleep(false) did not clear sleeping state"
            );
            tokio::task::yield_now().await;
        }
        assert_eq!(fs::read(&cloud_path).unwrap(), cloud_payload);

        // 7B-2. Real kernel FUSE_INTERRUPT: spawn a child reading an online_only file stalled
        //       in ReadGuard, wait deterministically until it enters check_read, then SIGKILL
        //       the child so Linux sends FUSE_INTERRUPT into RequestContext::interruptible!
        content_cache.free_up_space_path("cloud-doc.txt").unwrap();
        let (intr_tx, mut intr_rx) = mpsc::unbounded_channel();
        *read_guard.stalled_tx.lock().unwrap() = Some(intr_tx);
        *read_guard.stall_filename.lock().unwrap() = Some("cloud-doc.txt".to_string());
        let mut reader_child = Command::new("cat")
            .arg(&cloud_path)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn cat child for FUSE_INTERRUPT test");
        let intr_rel = tokio::time::timeout(Duration::from_secs(5), intr_rx.recv())
            .await
            .expect("timed out waiting for cat child to enter stalled FUSE read")
            .expect("intr channel closed");
        assert_eq!(intr_rel, "cloud-doc.txt");
        reader_child
            .kill()
            .await
            .expect("SIGKILL stalled cat child");
        let _ = tokio::time::timeout(Duration::from_secs(5), reader_child.wait())
            .await
            .expect("killed FUSE reader child MUST exit promptly via FUSE_INTERRUPT");
        *read_guard.stall_filename.lock().unwrap() = None;
        assert_eq!(fs::read(&cloud_path).unwrap(), cloud_payload);

        dbus_shutdown.cancel();
        let _ = listener_task.await;
        drop(dbus_child);

        // Cleanly unmount primary mount before stale-mount & timeout sub-tests.
        mount_handle.unmount().expect("clean unmount");

        // 7C. Bounded io_timeout test + AutoUnmount fallback test (prefer_auto_unmount = false)
        let short_mountpoint = work_dir.path().join("ShortTimeoutMount");
        let short_guard = Arc::new(TestReadGuard::new());
        *short_guard.stall_filename.lock().unwrap() = Some("cloud-doc.txt".to_string());
        content_cache.free_up_space_path("cloud-doc.txt").unwrap();
        let short_fs = OutpostFuseFs::with_hooks(
            Arc::clone(&storage),
            Arc::clone(&content_cache),
            Arc::clone(&offline_engine),
            access_provider.clone(),
            Arc::new(SleepGuard::new()),
            short_guard,
            Arc::new(TrackerIgnoreVirtualEntryProvider),
            FuseFsOptions {
                io_timeout: Duration::from_millis(150),
                ..FuseFsOptions::default()
            },
        )
        .unwrap();
        let mut short_cfg = FuseMountConfig::new(&short_mountpoint);
        short_cfg.prefer_auto_unmount = false;
        short_cfg.listen_prepare_for_sleep = false;
        let short_handle =
            mount_drive(short_fs, &short_cfg, tokio::runtime::Handle::current()).unwrap();
        assert!(!short_handle.auto_unmount_active());
        let read_started = std::time::Instant::now();
        let timeout_err = fs::read(short_mountpoint.join("cloud-doc.txt"))
            .expect_err("stalled read MUST hit bounded io_timeout");
        assert!(
            read_started.elapsed() < Duration::from_secs(2),
            "stalled read took {:?}, expected bounded io_timeout (150ms)",
            read_started.elapsed()
        );
        // Newer Linux kernels (6.11+) collapse buffered FUSE page-cache folio read errors
        // (-ETIMEDOUT from fuse_read_folio) into EIO; older kernels surface ETIMEDOUT directly.
        assert!(
            matches!(
                timeout_err.raw_os_error(),
                Some(libc::ETIMEDOUT | libc::EIO)
            ),
            "expected ETIMEDOUT or EIO from bounded io_timeout, got {:?}",
            timeout_err.raw_os_error()
        );
        short_handle.unmount().unwrap();

        // ------------------------------------------------------------------
        // Scenario 8: Real kernel ENOTCONN stale-mount detection & idempotent cleanup
        // ------------------------------------------------------------------
        println!("  [8/8] Verifying real kernel ENOTCONN stale-mount detection, idempotent cleanup, and remount");
        let stale_mountpoint = work_dir.path().join("Stale Mount Point");
        fs::create_dir_all(&stale_mountpoint).unwrap();

        let self_exe = std::env::current_exe().expect("current_exe");
        let mut victim = Command::new(&self_exe)
            .arg("--stale-mount-victim")
            .arg(&stale_mountpoint)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn stale mount victim");
        let v_stdout = victim.stdout.take().unwrap();
        let mut v_lines = BufReader::new(v_stdout).lines();
        let mounted_line = tokio::time::timeout(Duration::from_secs(10), v_lines.next_line())
            .await
            .expect("timed out waiting for stale victim mount")
            .expect("read victim stdout")
            .expect("victim exited before mounting");
        assert_eq!(mounted_line.trim(), "mounted");

        // SIGKILL the victim WITHOUT AutoUnmount -> creates a genuine kernel ENOTCONN stale mount!
        victim.kill().await.expect("SIGKILL stale victim");
        let _ = victim.wait().await;

        assert!(
            is_mountpoint_enotconn(&stale_mountpoint),
            "killed non-AutoUnmount FUSE mount MUST report ENOTCONN"
        );
        let stale_entries = read_proc_mountinfo().unwrap();
        assert!(
            find_mountinfo_entry(&stale_entries, &stale_mountpoint).is_some(),
            "stale mountpoint must still appear in /proc/self/mountinfo before cleanup"
        );

        let cleaned = cleanup_stale_mount(&stale_mountpoint).expect("cleanup stale mount");
        assert!(
            matches!(
                cleaned,
                StaleMountCleanup::UnmountedClean | StaleMountCleanup::UnmountedLazy
            ),
            "expected stale cleanup unmount, got {cleaned:?}"
        );
        assert!(
            !is_mountpoint_enotconn(&stale_mountpoint),
            "mountpoint must no longer be ENOTCONN after cleanup"
        );
        // Idempotent second call!
        assert_eq!(
            cleanup_stale_mount(&stale_mountpoint).unwrap(),
            StaleMountCleanup::Clean
        );

        // Remount fresh OutpostFuseFs cleanly at the recovered mountpoint!
        let recovered_fs = OutpostFuseFs::new(
            Arc::clone(&storage),
            Arc::clone(&content_cache),
            Arc::clone(&offline_engine),
            access_provider.clone(),
            Arc::new(SleepGuard::new()),
            FuseFsOptions::default(),
        )
        .unwrap();
        let mut recovered_cfg = FuseMountConfig::new(&stale_mountpoint);
        recovered_cfg.listen_prepare_for_sleep = false;
        let recovered_handle = mount_drive(
            recovered_fs,
            &recovered_cfg,
            tokio::runtime::Handle::current(),
        )
        .expect("remount at recovered mountpoint");
        assert_eq!(
            fs::read(stale_mountpoint.join("cloud-doc.txt")).unwrap(),
            cloud_payload
        );
        recovered_handle.unmount().unwrap();

        // ------------------------------------------------------------------
        // Scenario 9: Proactive XDG thumbnail pre-population on `readdir`
        // against live `outpost` `/thumbnail` (both PNG and JPEG sources!)
        // ------------------------------------------------------------------
        println!("  [9/11] Verifying proactive XDG thumbnail pre-population on readdir against live /thumbnail (PNG + JPEG)");
        let media_dir_id = client
            .create_drive_folder_typed(&access_token, "Media", None, true, None)
            .await
            .expect("create Media folder")
            .id;
        // Upload a 320x240 PNG so the live server returns a 320x240 thumbnail and we prove
        // FreeDesktop downscaling to <= 128px in normal/ and <= 256px in large/!
        let png_bytes = build_sample_png_bytes(320, 240, [24, 120, 210, 255]);
        let png_up = server
            .web_upload_file(Some(&media_dir_id), "sample photo.png", &png_bytes)
            .await;
        let png_id = png_up["id"].as_str().unwrap().to_string();

        let jpg_bytes = build_color_420_jpeg_bytes();
        let jpg_up = server
            .web_upload_file(Some(&media_dir_id), "camera shot.jpg", &jpg_bytes)
            .await;
        let jpg_id = jpg_up["id"].as_str().unwrap().to_string();

        // Build a > 10 MiB valid PNG file (16x16 PNG header + IEND + trailing bytes with a
        // verifiable marker at offset 256 KiB so Go's image/png decodes it instantly while
        // its logical size triggers the > 10 MiB cold thumbnailer guard!).
        let large_base_png = build_sample_png_bytes(16, 16, [200, 40, 60, 255]);
        let large_total_len = (10 * 1024 * 1024) + (512 * 1024);
        let mut large_payload = vec![0u8; large_total_len];
        large_payload[..large_base_png.len()].copy_from_slice(&large_base_png);
        let marker_at_256k = b"OUTPOST-REAL-SERVER-BYTES-AT-256K-OFFSET-NEVER-FAKE-BYTES-1294!!";
        let off_256k = CACHE_BLOCK_SIZE as usize;
        large_payload[off_256k..off_256k + marker_at_256k.len()].copy_from_slice(marker_at_256k);
        let large_up = server
            .web_upload_file(None, "large-poster.png", &large_payload)
            .await;
        let large_id = large_up["id"].as_str().unwrap().to_string();

        let thumb_mountpoint = work_dir.path().join("Outpost Drive Guarded");
        let thumb_xdg_cache = work_dir.path().join("xdg-thumbnails-cache");
        let (release_large_thumb_tx, release_large_thumb_rx) = oneshot::channel();
        let gating_fetcher = Arc::new(GatingHttpThumbnailFetcher {
            inner: HttpThumbnailFetcher::new(client.clone(), access_provider.clone()),
            gated_item_id: large_id.clone(),
            gate: Mutex::new(Some(release_large_thumb_rx)),
        });
        let cmdline_reader = Arc::new(DynamicCmdlineReader::new(&[
            "/usr/lib/kf6/kioworker",
            "/usr/lib/qt6/plugins/kf6/kio/thumbnail.so",
            "thumbnail",
            "local:/run/user/1000/dolphin.socket",
        ]));
        let guard_clock = Arc::new(ManualGuardClock::new());
        let thumb_guard = Arc::new(ThumbnailReadGuard::new(
            ThumbnailGuardConfig::new(&thumb_mountpoint, &thumb_xdg_cache),
            Arc::clone(&content_cache),
            gating_fetcher,
            cmdline_reader.clone(),
            guard_clock.clone(),
            tokio::runtime::Handle::current(),
        ));

        let guarded_fs = OutpostFuseFs::with_hooks(
            Arc::clone(&storage),
            Arc::clone(&content_cache),
            Arc::clone(&offline_engine),
            access_provider,
            Arc::new(SleepGuard::new()),
            thumb_guard.clone(),
            Arc::new(TrackerIgnoreVirtualEntryProvider),
            FuseFsOptions::default(),
        )
        .expect("build guarded OutpostFuseFs");
        let mut guarded_cfg = FuseMountConfig::new(&thumb_mountpoint);
        guarded_cfg.listen_prepare_for_sleep = false;
        let guarded_handle =
            mount_drive(guarded_fs, &guarded_cfg, tokio::runtime::Handle::current())
                .expect("mount guarded Outpost Drive");

        let guarded_adapter = guarded_handle.os_sync_adapter(Arc::clone(&storage));
        let guarded_sync = SyncEngine::new(
            client.clone(),
            Arc::clone(&storage),
            Arc::clone(&content_cache) as Arc<dyn outpost_drive_core::adapter::ContentStore>,
            guarded_adapter,
        );
        guarded_sync
            .sync_delta_or_recover(&access_token)
            .await
            .unwrap();

        // Trigger real FUSE `readdir` on `Media/` -> proactively pre-populates both PNG & JPEG!
        let media_names: Vec<String> = fs::read_dir(thumb_mountpoint.join("Media"))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert!(media_names.contains(&"sample photo.png".to_string()));
        assert!(media_names.contains(&"camera shot.jpg".to_string()));

        assert_eq!(
            tokio::time::timeout(
                Duration::from_secs(10),
                thumb_guard.wait_for_item_settled(&png_id),
            )
            .await
            .expect("PNG thumbnail pre-population timed out"),
            Some(ThumbnailJobState::RealReady)
        );
        assert_eq!(
            tokio::time::timeout(
                Duration::from_secs(10),
                thumb_guard.wait_for_item_settled(&jpg_id),
            )
            .await
            .expect("JPEG thumbnail pre-population timed out"),
            Some(ThumbnailJobState::RealReady)
        );

        for rel in ["Media/sample photo.png", "Media/camera shot.jpg"] {
            let fuse_file = thumb_mountpoint.join(rel);
            let meta = fs::metadata(&fuse_file).unwrap();
            assert_eq!(
                meta.blocks(),
                0,
                "proactive thumbnail pre-population must NOT hydrate online_only file {rel}"
            );
            let uri = file_uri_for_path(&fuse_file).unwrap();
            assert!(uri.contains("Outpost%20Drive%20Guarded/Media/"));
            for (thumb_path, max_edge) in [
                (
                    thumb_guard.xdg_cache().normal_path(&uri),
                    outpost_drive_fuse::FREEDESKTOP_NORMAL_MAX_EDGE,
                ),
                (
                    thumb_guard.xdg_cache().large_path(&uri),
                    outpost_drive_fuse::FREEDESKTOP_LARGE_MAX_EDGE,
                ),
            ] {
                let raw = fs::read(&thumb_path).expect("XDG thumbnail PNG exists");
                let summary = parse_png_summary(&raw).expect("valid PNG with valid CRC-32");
                assert!(summary.width > 0 && summary.height > 0);
                assert!(
                    summary.width <= max_edge && summary.height <= max_edge,
                    "XDG thumbnail {}x{} exceeds FreeDesktop tier limit {max_edge} for {rel}",
                    summary.width,
                    summary.height
                );
                assert!(!summary.is_fallback_icon());
                assert!(!summary.has_compressed_thumb_chunks);
                assert_eq!(
                    summary.text_chunks.get(THUMB_TEXT_URI).map(String::as_str),
                    Some(uri.as_str())
                );
                assert_eq!(
                    summary
                        .text_chunks
                        .get(THUMB_TEXT_MTIME)
                        .map(String::as_str),
                    Some(meta.mtime().to_string().as_str())
                );
                assert_eq!(
                    summary.text_chunks.get(THUMB_TEXT_SIZE).map(String::as_str),
                    Some(meta.len().to_string().as_str())
                );
                assert_eq!(fs::metadata(&thumb_path).unwrap().mode() & 0o777, 0o600);
                assert_eq!(
                    fs::metadata(thumb_path.parent().unwrap()).unwrap().mode() & 0o777,
                    0o700
                );
            }
        }

        // ------------------------------------------------------------------
        // Scenario 10: Cold >10 MiB full-cmdline thumbnailer guard over real /dev/fuse
        // - kioworker thumbnail.so past block 0 -> waits 2s on controllable clock,
        //   writes fallback icon PNG, returns EIO (zero fake bytes), upgrades atomically
        // - kioworker file.so past block 0 -> succeeds and reads exact real file bytes!
        // ------------------------------------------------------------------
        println!("  [10/11] Verifying full-cmdline kioworker thumbnail.so guard (2s clock, fallback->real upgrade, EIO) vs ordinary kioworker file.so copy");
        let large_fuse_path = thumb_mountpoint.join("large-poster.png");
        let large_meta = fs::metadata(&large_fuse_path).unwrap();
        assert_eq!(large_meta.len(), large_total_len as u64);
        assert_eq!(large_meta.blocks(), 0);

        // 10A. As kioworker thumbnail.so: block 0 read succeeds (header sniff).
        {
            let large_file = fs::File::open(&large_fuse_path).unwrap();
            let mut head_buf = [0u8; 8];
            large_file.read_exact_at(&mut head_buf, 0).unwrap();
            assert_eq!(head_buf, outpost_drive_fuse::PNG_SIGNATURE);
        }

        // Reading past block 0 (offset 256 KiB) enters the 2s wait on ManualGuardClock.
        let large_fuse_for_thread = large_fuse_path.clone();
        let thumb_read_thread = std::thread::spawn(move || {
            let f = fs::File::open(&large_fuse_for_thread).unwrap();
            let mut buf = [0u8; 64];
            f.read_at(&mut buf, CACHE_BLOCK_SIZE)
                .map(|n| buf[..n].to_vec())
        });

        tokio::time::timeout(Duration::from_secs(5), guard_clock.wait_until_waiters(1))
            .await
            .expect("thumbnailer read past block 0 must register 2s timer on GuardClock");

        // Advance controllable clock by 2s (ZERO wall-clock sleep!).
        guard_clock.advance(Duration::from_secs(2));

        let guarded_read_res =
            tokio::task::spawn_blocking(move || thumb_read_thread.join().unwrap())
                .await
                .unwrap();
        let guarded_err =
            guarded_read_res.expect_err("kioworker thumbnail.so past block 0 MUST return EIO");
        assert_eq!(
            guarded_err.raw_os_error(),
            Some(libc::EIO),
            "expected EIO (never fake bytes)"
        );

        let large_uri = file_uri_for_path(&large_fuse_path).unwrap();
        let large_normal = thumb_guard.xdg_cache().normal_path(&large_uri);
        let large_large = thumb_guard.xdg_cache().large_path(&large_uri);
        let fallback_png = fs::read(&large_normal).expect("fallback PNG written to normal/");
        assert_eq!(fallback_png, fs::read(&large_large).unwrap());
        let fb_summary = parse_png_summary(&fallback_png).unwrap();
        assert_eq!(fb_summary.width, 128);
        assert_eq!(fb_summary.height, 128);
        assert!(!fb_summary.has_compressed_thumb_chunks);
        assert_eq!(
            fb_summary
                .text_chunks
                .get(THUMB_TEXT_URI)
                .map(String::as_str),
            Some(large_uri.as_str())
        );
        assert_eq!(
            fb_summary
                .text_chunks
                .get(THUMB_TEXT_MTIME)
                .map(String::as_str),
            Some(large_meta.mtime().to_string().as_str())
        );
        assert_eq!(
            fb_summary
                .text_chunks
                .get(THUMB_TEXT_SIZE)
                .map(String::as_str),
            Some(large_meta.len().to_string().as_str())
        );

        // Release real server thumbnail fetch -> atomically replaces fallback PNG!
        release_large_thumb_tx.send(()).unwrap();
        assert_eq!(
            tokio::time::timeout(
                Duration::from_secs(10),
                thumb_guard.wait_for_item_settled(&large_id),
            )
            .await
            .expect("real thumbnail upgrade timed out"),
            Some(ThumbnailJobState::RealReady)
        );
        let upgraded_png = fs::read(&large_normal).unwrap();
        assert_eq!(upgraded_png, fs::read(&large_large).unwrap());
        assert_ne!(upgraded_png, fallback_png);
        let up_summary = parse_png_summary(&upgraded_png).unwrap();
        assert_eq!(up_summary.width, 16);
        assert_eq!(up_summary.height, 16);
        assert!(!up_summary.has_compressed_thumb_chunks);
        assert_eq!(
            up_summary
                .text_chunks
                .get(THUMB_TEXT_URI)
                .map(String::as_str),
            Some(large_uri.as_str())
        );

        // 10B. Verify Strata's `bwrap ... -- prlimit ... -- /app/strata --preview-helper thumbnail-image`
        //      is ALSO guarded on >10 MiB cold online_only files (returns EIO, never hydrates),
        //      while Strata's explicit `preview-image` succeeds and reads the exact real server bytes!
        println!("  [10B/11] Verifying Strata bwrap+prlimit thumbnail-image guard vs preview-image and .outpost-drive-status.json");
        let strata_large_up = server
            .web_upload_file(None, "strata-large.png", &large_payload)
            .await;
        let _strata_large_id = strata_large_up["id"].as_str().unwrap().to_string();
        guarded_sync
            .sync_delta_or_recover(&access_token)
            .await
            .unwrap();
        let strata_large_path = thumb_mountpoint.join("strata-large.png");
        assert_eq!(fs::metadata(&strata_large_path).unwrap().blocks(), 0);

        cmdline_reader.set(&[
            "/usr/bin/bwrap",
            "--info-fd",
            "2",
            "--unshare-all",
            "--die-with-parent",
            "--new-session",
            "--clearenv",
            "--",
            "/usr/bin/prlimit",
            "--as=2147483648",
            "--cpu=10",
            "--fsize=67108864",
            "--",
            "/app/strata",
            "--preview-helper",
            "thumbnail-image",
            "/input.png",
            "/output/result.png",
            "256",
            "automatic",
        ]);
        {
            let strata_f = fs::File::open(&strata_large_path).unwrap();
            let mut buf = [0u8; 64];
            let err = strata_f
                .read_at(&mut buf, CACHE_BLOCK_SIZE)
                .expect_err("Strata thumbnail-image past block 0 MUST return EIO");
            assert_eq!(err.raw_os_error(), Some(libc::EIO));
            assert_eq!(
                fs::metadata(&strata_large_path).unwrap().blocks(),
                0,
                "Strata thumbnail-image MUST NOT hydrate >10 MiB online_only file"
            );
        }

        // Explicit Strata `preview-image` MUST hydrate and read exact real server bytes!
        cmdline_reader.set(&[
            "/usr/bin/bwrap",
            "--unshare-all",
            "--",
            "/usr/bin/prlimit",
            "--as=2147483648",
            "--cpu=10",
            "--fsize=67108864",
            "--",
            "/app/strata",
            "--preview-helper",
            "preview-image",
            "/input.png",
            "/output/result.png",
            "800",
            "automatic",
        ]);
        {
            let strata_preview_f = fs::File::open(&strata_large_path).unwrap();
            let mut real_buf = vec![0u8; marker_at_256k.len()];
            strata_preview_f
                .read_exact_at(&mut real_buf, CACHE_BLOCK_SIZE)
                .expect("Strata preview-image past block 0 MUST succeed");
            assert_eq!(real_buf.as_slice(), marker_at_256k);
        }

        // Also verify Strata STL thumbnail (`preview-model ...:transparent:...`) is guarded
        // while explicit STL preview (`preview-model ...:1e1e2e:...`) reads exact server bytes!
        let strata_stl_up = server
            .web_upload_file(None, "strata-large.stl", &large_payload)
            .await;
        let _strata_stl_id = strata_stl_up["id"].as_str().unwrap().to_string();
        guarded_sync
            .sync_delta_or_recover(&access_token)
            .await
            .unwrap();
        let strata_stl_path = thumb_mountpoint.join("strata-large.stl");
        assert_eq!(fs::metadata(&strata_stl_path).unwrap().blocks(), 0);
        cmdline_reader.set(&[
            "/usr/bin/bwrap",
            "--unshare-all",
            "--",
            "/usr/bin/prlimit",
            "--as=2147483648",
            "--cpu=10",
            "--fsize=67108864",
            "--",
            "/app/strata",
            "--preview-helper",
            "preview-model",
            "/input.stl",
            "/output/result.png",
            "stl:256x256:cccccc:transparent:isometric",
            "software",
        ]);
        {
            let stl_f = fs::File::open(&strata_stl_path).unwrap();
            let mut buf = [0u8; 64];
            let err = stl_f
                .read_at(&mut buf, CACHE_BLOCK_SIZE)
                .expect_err("Strata STL transparent thumbnail past block 0 MUST return EIO");
            assert_eq!(err.raw_os_error(), Some(libc::EIO));
            assert_eq!(fs::metadata(&strata_stl_path).unwrap().blocks(), 0);
        }
        cmdline_reader.set(&[
            "/usr/bin/bwrap",
            "--unshare-all",
            "--",
            "/usr/bin/prlimit",
            "--as=2147483648",
            "--cpu=10",
            "--fsize=67108864",
            "--",
            "/app/strata",
            "--preview-helper",
            "preview-model",
            "/input.stl",
            "/output/result.png",
            "stl:800x600:cccccc:1e1e2e:isometric",
            "software",
        ]);
        {
            let stl_preview_f = fs::File::open(&strata_stl_path).unwrap();
            let mut real_buf = vec![0u8; marker_at_256k.len()];
            stl_preview_f
                .read_exact_at(&mut real_buf, CACHE_BLOCK_SIZE)
                .expect("Strata explicit STL preview past block 0 MUST succeed");
            assert_eq!(real_buf.as_slice(), marker_at_256k);
        }

        // Verify `.outpost-drive-status.json` over live /dev/fuse (root & Media subfolder).
        let status_root_path = thumb_mountpoint.join(outpost_drive_fuse::STATUS_METADATA_FILENAME);
        let status_media_path = thumb_mountpoint
            .join("Media")
            .join(outpost_drive_fuse::STATUS_METADATA_FILENAME);
        let root_status_val: serde_json::Value =
            serde_json::from_slice(&fs::read(&status_root_path).unwrap()).unwrap();
        assert_eq!(root_status_val["version"], 1);
        assert_eq!(root_status_val["dir"], "");
        assert_eq!(root_status_val["items"]["Media"]["is_dir"], true);
        let media_status_val: serde_json::Value =
            serde_json::from_slice(&fs::read(&status_media_path).unwrap()).unwrap();
        assert_eq!(media_status_val["dir"], "Media");
        assert_eq!(
            media_status_val["items"]["sample photo.png"]["state"],
            "online_only"
        );
        assert_eq!(
            fs::OpenOptions::new()
                .write(true)
                .open(&status_root_path)
                .unwrap_err()
                .raw_os_error(),
            Some(libc::EROFS)
        );
        assert_eq!(
            fs::remove_file(&status_root_path)
                .unwrap_err()
                .raw_os_error(),
            Some(libc::EROFS)
        );

        // 10C. Switch to ordinary Dolphin copy `kioworker .../kio/file.so file ...`:
        //      reading past block 0 MUST SUCCEED and return the exact real file bytes!
        cmdline_reader.set(&[
            "/usr/lib/kf6/kioworker",
            "/usr/lib/qt6/plugins/kf6/kio/file.so",
            "file",
            "local:/run/user/1000/dolphin.socket",
        ]);
        {
            let copy_file = fs::File::open(&large_fuse_path).unwrap();
            let mut real_buf = vec![0u8; marker_at_256k.len()];
            copy_file
                .read_exact_at(&mut real_buf, CACHE_BLOCK_SIZE)
                .expect("ordinary kioworker file.so copy past block 0 MUST succeed");
            assert_eq!(real_buf.as_slice(), marker_at_256k);
        }

        // ------------------------------------------------------------------
        // Scenario 11: Virtual `.trackerignore` (read-only, never synced) +
        // idempotent `baloofilerc` exclusion preserving user entries
        // ------------------------------------------------------------------
        println!("  [11/11] Verifying .trackerignore read-only isolation and idempotent baloofilerc exclusion");
        let ti_root_path = thumb_mountpoint.join(".trackerignore");
        let ti_meta2 = fs::metadata(&ti_root_path).unwrap();
        assert_eq!(ti_meta2.len(), 0);
        assert_eq!(ti_meta2.mode() & 0o777, 0o444);
        assert_eq!(
            fs::OpenOptions::new()
                .write(true)
                .open(&ti_root_path)
                .unwrap_err()
                .raw_os_error(),
            Some(libc::EROFS)
        );
        assert_eq!(
            fs::remove_file(&ti_root_path).unwrap_err().raw_os_error(),
            Some(libc::EROFS)
        );
        assert_eq!(
            fs::rename(&ti_root_path, thumb_mountpoint.join("renamed-ti"))
                .unwrap_err()
                .raw_os_error(),
            Some(libc::EROFS)
        );
        assert!(storage.list_pending_changes().unwrap().is_empty());

        let baloo_cfg = work_dir.path().join("xdg-config").join("baloofilerc");
        fs::create_dir_all(baloo_cfg.parent().unwrap()).unwrap();
        fs::write(
            &baloo_cfg,
            "[Basic Settings]\nIndexing-Enabled=true\n\n[General]\nexclude folders[$e]=$HOME/Downloads/,/mnt/archive/\n",
        )
        .unwrap();
        let baloo_res = ensure_baloo_excluded_in(
            &baloo_cfg,
            Some(work_dir.path()),
            &thumb_mountpoint,
            &MissingBalooRunner,
        )
        .unwrap();
        assert_eq!(baloo_res, BalooExclusionOutcome::AddedViaConfigFile);
        let baloo_text = fs::read_to_string(&baloo_cfg).unwrap();
        assert!(baloo_text.contains("$HOME/Downloads/"));
        assert!(baloo_text.contains("/mnt/archive/"));
        assert!(baloofilerc_contains_excluded_folder(
            &baloo_text,
            &thumb_mountpoint,
            Some(work_dir.path()),
        ));
        assert_eq!(
            ensure_baloo_excluded_in(
                &baloo_cfg,
                Some(work_dir.path()),
                &thumb_mountpoint,
                &MissingBalooRunner,
            )
            .unwrap(),
            BalooExclusionOutcome::AlreadyExcluded
        );

        guarded_handle.unmount().unwrap();

        println!("==> ALL 11 live FUSE3 integration scenarios PASSED!");
    }

    /// Minimal dummy FUSE filesystem mounted WITHOUT `AutoUnmount` so parent process can
    /// `SIGKILL` it to test real kernel `ENOTCONN` stale-mount recovery.
    struct DummyVictimFs;
    impl AsyncFilesystem for DummyVictimFs {
        async fn getattr(
            &self,
            _context: &RequestContext,
            ino: INodeNo,
            _fh: Option<FileHandle>,
        ) -> fuser::asynchronous::Result<AttrResponse> {
            if ino == INodeNo::ROOT {
                Ok(AttrResponse::new(
                    Duration::ZERO,
                    FileAttr {
                        ino: INodeNo::ROOT,
                        size: 0,
                        blocks: 0,
                        atime: std::time::UNIX_EPOCH,
                        mtime: std::time::UNIX_EPOCH,
                        ctime: std::time::UNIX_EPOCH,
                        crtime: std::time::UNIX_EPOCH,
                        kind: FileType::Directory,
                        perm: 0o755,
                        nlink: 2,
                        uid: 0,
                        gid: 0,
                        rdev: 0,
                        blksize: 4096,
                        flags: 0,
                    },
                ))
            } else {
                Err(Errno::ENOENT)
            }
        }
    }

    pub fn run_stale_mount_victim(mountpoint: &str) {
        let mut cfg = Config::default();
        cfg.mount_options = vec![
            MountOption::Subtype(FUSE_SUBTYPE.to_string()),
            MountOption::FSName(FUSE_FSNAME.to_string()),
            MountOption::NoAtime,
        ];
        cfg.acl = SessionACL::Owner;
        let adapter = AsyncAdapter::with_runtime(DummyVictimFs, tokio::runtime::Handle::current());
        let session = Session::new(adapter, mountpoint, &cfg).expect("mount victim");
        let _bg = session.spawn().expect("spawn victim");
        wait_for_mount_in_mountinfo(Path::new(mountpoint), Duration::from_secs(10))
            .expect("victim mount ready");
        println!("mounted");
        let _ = std::io::stdout().flush();
        // Block reading stdin until parent sends SIGKILL.
        let mut buf = [0u8; 1];
        let _ = std::io::Read::read(&mut std::io::stdin(), &mut buf);
    }

    struct PrivateDbusDaemon {
        child: Child,
    }

    impl Drop for PrivateDbusDaemon {
        fn drop(&mut self) {
            let _ = self.child.start_kill();
        }
    }

    async fn start_private_dbus_daemon() -> (PrivateDbusDaemon, String) {
        let mut child = Command::new("dbus-daemon")
            .args(["--session", "--print-address=1", "--nofork"])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .expect("spawn private dbus-daemon");
        let stdout = child.stdout.take().expect("capture dbus-daemon stdout");
        let mut lines = BufReader::new(stdout).lines();
        let addr = tokio::time::timeout(Duration::from_secs(10), lines.next_line())
            .await
            .expect("timed out waiting for dbus-daemon address")
            .expect("read dbus-daemon stdout")
            .expect("dbus-daemon exited before printing address")
            .trim()
            .to_string();
        assert!(!addr.is_empty());
        tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
        (PrivateDbusDaemon { child }, addr)
    }

    fn resolve_outpost_binary(temp_dir: &Path) -> PathBuf {
        if let Some(explicit) = std::env::var_os("OUTPOST_BIN") {
            let p = PathBuf::from(explicit);
            assert!(p.is_file(), "OUTPOST_BIN does not exist: {}", p.display());
            return p;
        }
        let repo_root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .parent()
            .unwrap();
        let bin_path = temp_dir.join("outpost");
        let status = std::process::Command::new("go")
            .args(["build", "-o"])
            .arg(&bin_path)
            .arg("./cmd/outpost")
            .env("CGO_ENABLED", "0")
            .current_dir(repo_root)
            .status()
            .expect("build ./cmd/outpost");
        assert!(status.success(), "go build ./cmd/outpost failed");
        bin_path
    }

    fn allocate_loopback_port() -> u16 {
        let listener = StdTcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
        listener.local_addr().unwrap().port()
    }

    fn write_test_pki(dir: &Path) -> (PathBuf, PathBuf, PathBuf) {
        let mut ca_params = CertificateParams::default();
        ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        ca_params
            .distinguished_name
            .push(DnType::CommonName, "Outpost Drive FUSE Test CA");
        let ca_key = KeyPair::generate().unwrap();
        let ca_cert = ca_params.self_signed(&ca_key).unwrap();

        let mut leaf_params =
            CertificateParams::new(vec!["127.0.0.1".to_string(), "localhost".to_string()]).unwrap();
        leaf_params
            .distinguished_name
            .push(DnType::CommonName, "127.0.0.1");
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
}

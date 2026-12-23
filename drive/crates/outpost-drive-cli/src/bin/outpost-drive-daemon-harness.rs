//! Live Linux end-to-end integration test harness for `outpost-drive daemon`,
//! `0600` NDJSON Unix-socket IPC, `sd_notify(READY=1)` post-mount ordering,
//! single-instance `flock`, live `tray_mode` transitions, clean `SIGTERM` unmount,
//! and immediate FUSE3 unmount on `lock` and `wipe` revocations (Ticket #1295 / ADR-0039).
//!
//! Invoked by `drive/ci/03-daemon.sh`. Synchronizes strictly on observable events
//! (`"listening with TLS"`, `NOTIFY_SOCKET` datagrams, IPC push events, and
//! `/proc/self/mountinfo` `poll(2)`) — ZERO `sleep` or fixed wall-clock waits.

#![allow(clippy::unwrap_used, clippy::expect_used)]

#[cfg(not(target_os = "linux"))]
fn main() {
    eprintln!("outpost-drive-daemon-harness is only supported on Linux");
    std::process::exit(1);
}

#[cfg(target_os = "linux")]
#[tokio::main]
async fn main() {
    linux_harness::run_all_scenarios().await;
}

#[cfg(target_os = "linux")]
mod linux_harness {
    use std::fs;
    use std::io::{Read, Seek, SeekFrom};
    use std::net::TcpListener as StdTcpListener;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use std::process::Stdio;
    use std::time::{Duration, Instant};

    use outpost_drive_core::auth::{BrowserOpener, LoginMode, LoginOptions, PendingLogin};
    use outpost_drive_core::config::{AccountKey, DeviceMetadata, DriveClientConfig, InstanceUrl};
    use outpost_drive_core::http::DriveHttpClient;
    use outpost_drive_core::keystore::{
        CredentialStore, FileKeySource, FileKeystore, StoredCredentials,
    };
    use outpost_drive_core::protocol::RevocationAction;
    use outpost_drive_core::storage::{AccountStorage, AvailableOfflineMark, StorageRoots};
    use outpost_drive_core::tls::build_tls_client_config;
    use outpost_drive_fuse::{
        find_mountinfo_entry, parse_mountinfo, read_proc_mountinfo, STATUS_METADATA_FILENAME,
    };
    use outpost_drive_ipc::{
        ActionsParams, ActionsResult, AsyncIpcClient, CacheStatusResult, ConflictResolutionChoice,
        CreateShareParams, CreateShareResult, DaemonStatus, IpcEvent, IpcEventKind, IpcRequest,
        LeasePluginParams, LeasePluginResult, ListConflictsResult, MountControlCommand,
        MountControlParams, MountControlResult, OpenUiParams, OpenUiResult, OpenUiTarget,
        RegisterRootsParams, RegisterRootsResult, ResolveConflictParams, ResolveConflictResult,
        StatusBatchParams, StatusBatchResult, SubscribeParams, SyncControlCommand,
        SyncControlParams, SyncControlResult, UiTab, CONFLICT_KIND_TRASH_IMPACT_HOLD,
    };
    use rcgen::{BasicConstraints, CertificateParams, DnType, IsCa, KeyPair};
    use reqwest::Method;
    use rustix::event::{poll, PollFd, PollFlags, Timespec};
    use tokio::io::{AsyncBufReadExt, BufReader};
    use tokio::net::UnixDatagram;
    use tokio::process::{Child, Command};
    use url::Url;

    const MAX_PORT_BIND_ATTEMPTS: usize = 3;
    const OMARCHY_PLUGIN_ID: &str = "com.tumbleweedlabs.outpost-drive";

    struct NeverOpenBrowser;
    impl BrowserOpener for NeverOpenBrowser {
        fn open_url(&self, _url: &str) -> outpost_drive_core::Result<()> {
            panic!("--no-browser mode must never invoke BrowserOpener");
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
        async fn start() -> Self {
            let temp_dir = tempfile::tempdir().expect("create temp dir");
            let binary = resolve_outpost_binary();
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
                        started = Some((child, ready_addr));
                        break;
                    }
                    Err(err) => last_err = err,
                }
            }

            let (child, ready_addr) = started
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
                    "email": "alice-daemon@example.test",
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
            let device = DeviceMetadata::current(device_name, "0.1.0-daemon-test");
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

            let token_resp = pending
                .wait_and_exchange(Duration::from_secs(15))
                .await
                .expect("wait_and_exchange");
            browser_task.await.unwrap();

            let instance_url = InstanceUrl::parse(&self.base_url).unwrap();
            let creds = token_resp.into_stored_credentials(instance_url, self.user_id.clone());
            (client, creds)
        }

        async fn upload_file(&self, access_token: &str, name: &str, content: &[u8]) -> String {
            let client = self.drive_client("seed-uploader");
            let uploaded = client
                .upload_drive_file_simple(
                    access_token,
                    None,
                    name,
                    content.to_vec(),
                    outpost_drive_core::http::UploadCollisionPolicy::FailIfExists,
                    None,
                    None,
                )
                .await
                .expect("upload seed file");
            uploaded.item.id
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
            assert_eq!(resp.status(), reqwest::StatusCode::NO_CONTENT);
        }

        async fn revoke_device(&self, family_id: &str) {
            let resp = self
                .browser
                .request(
                    Method::DELETE,
                    format!("{}/api/v1/me/devices/{family_id}", self.base_url),
                )
                .header("Cookie", &self.session_cookie)
                .header("Origin", &self.base_url)
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), reqwest::StatusCode::NO_CONTENT);
        }
    }

    struct DaemonSandbox {
        _tmp: tempfile::TempDir,
        home: PathBuf,
        xdg_cache: PathBuf,
        xdg_data: PathBuf,
        xdg_config: PathBuf,
        xdg_runtime: PathBuf,
        creds_dir: PathBuf,
        mountpoint: PathBuf,
        socket_path: PathBuf,
        notify_sock_path: PathBuf,
        shell_json_path: PathBuf,
        notify_rx: UnixDatagram,
        account_key: AccountKey,
        roots: StorageRoots,
    }

    impl DaemonSandbox {
        fn new(server: &LiveOutpostServer, creds: &StoredCredentials, label: &str) -> Self {
            let tmp = tempfile::tempdir().unwrap();
            let home = tmp.path().join("home");
            let xdg_cache = tmp.path().join("cache");
            let xdg_data = tmp.path().join("data");
            let xdg_config = tmp.path().join("config");
            let xdg_runtime = tmp.path().join("runtime");
            let creds_dir = tmp.path().join("systemd-creds");
            let mountpoint = home.join("Outpost Drive");
            let socket_path = xdg_runtime.join("outpost-drive").join("ipc.sock");
            let notify_sock_path = tmp.path().join(format!("notify-{label}.sock"));
            let shell_json_path = xdg_config.join("omarchy").join("shell.json");

            for d in [
                &home,
                &xdg_cache,
                &xdg_data,
                &xdg_config,
                &xdg_runtime,
                &creds_dir,
            ] {
                fs::create_dir_all(d).unwrap();
            }
            fs::set_permissions(&xdg_runtime, fs::Permissions::from_mode(0o700)).unwrap();
            fs::set_permissions(&creds_dir, fs::Permissions::from_mode(0o700)).unwrap();

            // Write 32-byte systemd-creds wrapping key into CREDENTIALS_DIRECTORY (0400).
            let cred_key_path = creds_dir.join("outpost-drive-keystore-key");
            fs::write(&cred_key_path, [0x42u8; 48]).unwrap();
            fs::set_permissions(&cred_key_path, fs::Permissions::from_mode(0o400)).unwrap();

            // Seed encrypted 0600 file keystore using CREDENTIALS_DIRECTORY!
            let roots = StorageRoots::from_xdg_dirs(&xdg_cache, &xdg_data);
            fs::create_dir_all(&roots.data_root).unwrap();
            let keystore_path = roots.data_root.join("credentials.enc");
            let account_key = creds.account_key().unwrap();

            // Temporarily set CREDENTIALS_DIRECTORY in a helper child or directly in process
            // (harness runs scenarios sequentially so env mutation is completely isolated).
            std::env::set_var("CREDENTIALS_DIRECTORY", &creds_dir);
            let ks = FileKeystore::open(
                keystore_path.clone(),
                FileKeySource::systemd_credential("outpost-drive-keystore-key"),
            )
            .expect("open systemd-creds keystore");
            ks.save(&account_key, creds).expect("save creds");

            // Write config.toml pointing at our test Instance and systemd-creds keystore.
            let cfg_dir = xdg_config.join("outpost-drive");
            fs::create_dir_all(&cfg_dir).unwrap();
            let cfg_toml = format!(
                "instance_url = {:?}\nuser_id = {:?}\nmountpoint = {:?}\nca_cert_path = {:?}\nallow_file_keystore = true\nkeystore_path = {:?}\nsystemd_credential_name = \"outpost-drive-keystore-key\"\n",
                server.base_url,
                server.user_id,
                mountpoint.display().to_string(),
                server.ca_cert_path.display().to_string(),
                keystore_path.display().to_string(),
            );
            fs::write(cfg_dir.join("config.toml"), cfg_toml).unwrap();

            let notify_rx = UnixDatagram::bind(&notify_sock_path).expect("bind NOTIFY_SOCKET");

            Self {
                _tmp: tmp,
                home,
                xdg_cache,
                xdg_data,
                xdg_config,
                xdg_runtime,
                creds_dir,
                mountpoint,
                socket_path,
                notify_sock_path,
                shell_json_path,
                notify_rx,
                account_key,
                roots,
            }
        }

        fn spawn_daemon(&self, outpost_drive_bin: &Path, extra_args: &[&str]) -> Child {
            let mut cmd = Command::new(outpost_drive_bin);
            cmd.arg("daemon")
                .arg("--no-dbus")
                .arg("--no-sleep-listener")
                .arg("--omarchy-shell-json")
                .arg(&self.shell_json_path)
                .arg("--omarchy-shell-bin")
                .arg("/nonexistent/omarchy-shell")
                .args(extra_args)
                .env("HOME", &self.home)
                .env("XDG_CACHE_HOME", &self.xdg_cache)
                .env("XDG_DATA_HOME", &self.xdg_data)
                .env("XDG_CONFIG_HOME", &self.xdg_config)
                .env("XDG_RUNTIME_DIR", &self.xdg_runtime)
                .env("CREDENTIALS_DIRECTORY", &self.creds_dir)
                .env("NOTIFY_SOCKET", &self.notify_sock_path)
                .env_remove("OUTPOST_DRIVE_TRAY")
                .stdin(Stdio::null())
                .stdout(Stdio::inherit())
                .stderr(Stdio::inherit());
            cmd.spawn().expect("spawn outpost-drive daemon")
        }

        async fn wait_notify_message(&self, expected: &str, timeout: Duration) {
            let deadline = Instant::now() + timeout;
            let mut buf = [0u8; 256];
            loop {
                let remaining = deadline.saturating_duration_since(Instant::now());
                assert!(
                    !remaining.is_zero(),
                    "timed out waiting for NOTIFY_SOCKET {expected:?}"
                );
                let n = tokio::time::timeout(remaining, self.notify_rx.recv(&mut buf))
                    .await
                    .expect("NOTIFY_SOCKET recv timeout")
                    .expect("NOTIFY_SOCKET recv");
                let msg = String::from_utf8_lossy(&buf[..n]);
                if msg.lines().any(|l| l == expected) {
                    return;
                }
            }
        }
    }

    fn is_mounted_in_mountinfo(mountpoint: &Path) -> bool {
        let entries = read_proc_mountinfo().unwrap_or_default();
        find_mountinfo_entry(&entries, mountpoint).is_some_and(|e| e.is_outpost_fuse())
    }

    fn wait_for_unmount_in_mountinfo(mountpoint: &Path, timeout: Duration) {
        let mut file = fs::File::open("/proc/self/mountinfo").unwrap();
        let deadline = Instant::now() + timeout;
        loop {
            let mut content = String::new();
            let _ = file.seek(SeekFrom::Start(0));
            file.read_to_string(&mut content).unwrap();
            let entries = parse_mountinfo(&content);
            if !find_mountinfo_entry(&entries, mountpoint).is_some_and(|e| e.is_outpost_fuse()) {
                return;
            }
            let now = Instant::now();
            assert!(
                now < deadline,
                "timed out waiting for {} to unmount from /proc/self/mountinfo",
                mountpoint.display()
            );
            let remaining = deadline.saturating_duration_since(now);
            let ts = Timespec {
                tv_sec: i64::try_from(remaining.as_secs()).unwrap_or(i64::MAX),
                tv_nsec: i64::from(remaining.subsec_nanos()),
            };
            let mut fds = [PollFd::new(&file, PollFlags::PRI | PollFlags::ERR)];
            let _ = poll(&mut fds, Some(&ts));
        }
    }

    async fn wait_for_event<F>(
        sub: &mut outpost_drive_ipc::EventSubscription,
        timeout: Duration,
        mut pred: F,
    ) -> IpcEvent
    where
        F: FnMut(&IpcEvent) -> bool,
    {
        let deadline = Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            assert!(
                !remaining.is_zero(),
                "timed out waiting for expected IPC push event"
            );
            let env = tokio::time::timeout(remaining, sub.next_event())
                .await
                .expect("IPC next_event timeout")
                .expect("IPC next_event error");
            if pred(&env.event) {
                return env.event;
            }
        }
    }

    pub async fn run_all_scenarios() {
        let outpost_drive_bin = resolve_outpost_drive_binary();
        let server = LiveOutpostServer::start().await;

        // Upload a seed file so we can verify real FUSE3 reads right after READY=1.
        let (_seed_client, seed_creds) = server.login_drive_device("Seed Device").await;
        let seed_file_id = server
            .upload_file(
                seed_creds.access_token.expose_secret(),
                "hello-daemon.txt",
                b"hello from outpost-drive daemon!",
            )
            .await;

        println!("==> Scenario 1: sd_notify(READY=1) strictly post-mount, 0600 IPC, tray_mode transitions, flock, clean SIGTERM unmount");
        scenario_lifecycle_ipc_tray_mode_sigterm(&server, &outpost_drive_bin, &seed_file_id).await;

        println!("==> Scenario 2: live LOCK revocation (sign-out-others) immediately unmounts active FUSE mount");
        scenario_live_lock_revocation_unmounts(&server, &outpost_drive_bin, &seed_file_id).await;

        println!("==> Scenario 3: live WIPE revocation (DELETE /api/v1/me/devices/{{id}}) immediately unmounts active FUSE mount even with open file handle");
        scenario_live_wipe_revocation_unmounts(&server, &outpost_drive_bin).await;

        println!("==> Scenario 4: offline-reconnect invalid_grant revocation immediately unmounts active FUSE mount");
        scenario_offline_invalid_grant_unmounts(&server, &outpost_drive_bin).await;

        println!("==> Scenario 5: startup with revocation_verification_pending stays unmounted until verified");
        scenario_revocation_verification_pending_blocks_mount(&server, &outpost_drive_bin).await;

        println!("==> Scenario 6: FUSE write wakes sync immediately, paused .outpost-drive-status.json + delta pull on resume, and Share-Link Trash-impact resolution");
        scenario_fuse_wake_paused_status_resume_delta_and_trash_impact(&server, &outpost_drive_bin)
            .await;

        println!("==> All outpost-drive daemon live Linux harness scenarios PASSED!");
    }

    async fn scenario_lifecycle_ipc_tray_mode_sigterm(
        server: &LiveOutpostServer,
        outpost_drive_bin: &Path,
        _seed_file_id: &str,
    ) {
        let (_client, creds) = server.login_drive_device("Daemon Lifecycle Box").await;
        let sb = DaemonSandbox::new(server, &creds, "lifecycle");

        let mut daemon_child = sb.spawn_daemon(outpost_drive_bin, &[]);

        // Synchronize strictly on NOTIFY_SOCKET READY=1 (ZERO sleeps).
        sb.wait_notify_message("READY=1", Duration::from_secs(15))
            .await;

        // Immediately upon READY=1, FUSE3 mount MUST ALREADY be active in /proc/self/mountinfo!
        assert!(
            is_mounted_in_mountinfo(&sb.mountpoint),
            "READY=1 arrived before {} appeared in /proc/self/mountinfo!",
            sb.mountpoint.display()
        );

        // Verify 0700 runtime dir and 0600 IPC socket permissions.
        let dir_mode = fs::metadata(sb.socket_path.parent().unwrap())
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        let sock_mode = fs::metadata(&sb.socket_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(dir_mode, 0o700, "runtime dir must be 0700");
        assert_eq!(sock_mode, 0o600, "ipc.sock must be 0600");

        // Second daemon instance against the same runtime dir MUST fail immediately (flock).
        let dup_status = Command::new(outpost_drive_bin)
            .arg("daemon")
            .arg("--no-dbus")
            .arg("--no-sleep-listener")
            .env("HOME", &sb.home)
            .env("XDG_CACHE_HOME", &sb.xdg_cache)
            .env("XDG_DATA_HOME", &sb.xdg_data)
            .env("XDG_CONFIG_HOME", &sb.xdg_config)
            .env("XDG_RUNTIME_DIR", &sb.xdg_runtime)
            .env("CREDENTIALS_DIRECTORY", &sb.creds_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await
            .unwrap();
        assert!(
            !dup_status.success(),
            "second daemon must fail due to single-instance flock"
        );

        // Subscribe to push events and wait for initial sync to finish (StatusChanged state=idle online=true).
        let mut sub = AsyncIpcClient::connect(&sb.socket_path)
            .await
            .unwrap()
            .into_subscription(SubscribeParams::default())
            .await
            .unwrap();

        let mut rpc = AsyncIpcClient::connect(&sb.socket_path).await.unwrap();
        let initial_status: DaemonStatus = rpc.request_typed(IpcRequest::GetStatus).await.unwrap();
        assert!(initial_status.mounted);
        assert!(initial_status.tray_mode.effective_show_generic_tray);
        if !(initial_status.sync.online && initial_status.sync.state == "idle") {
            wait_for_event(
                &mut sub,
                Duration::from_secs(15),
                |ev| matches!(ev, IpcEvent::StatusChanged { state, .. } if state == "idle"),
            )
            .await;
        }

        // Prove real FUSE3 read of the synced file!
        let synced_file_path = sb.mountpoint.join("hello-daemon.txt");
        let bytes = tokio::task::spawn_blocking(move || fs::read(&synced_file_path))
            .await
            .unwrap()
            .expect("read synced file from live FUSE3 mount");
        assert_eq!(bytes, b"hello from outpost-drive daemon!");

        // Exercise NDJSON IPC: get_status_batch, get_actions, register_roots, cache_status, open_ui.
        let file_str = sb.mountpoint.join("hello-daemon.txt").display().to_string();
        let batch: StatusBatchResult = rpc
            .request_typed(IpcRequest::GetStatusBatch(StatusBatchParams {
                paths: vec![file_str.clone()],
            }))
            .await
            .unwrap();
        assert_eq!(batch.items.len(), 1);
        assert_eq!(batch.items[0].rel_path.as_deref(), Some("hello-daemon.txt"));

        let actions: ActionsResult = rpc
            .request_typed(IpcRequest::GetActions(ActionsParams {
                paths: vec![file_str],
            }))
            .await
            .unwrap();
        assert!(!actions.actions.is_empty());

        let roots: RegisterRootsResult = rpc
            .request_typed(IpcRequest::RegisterRoots(RegisterRootsParams {
                client_id: "folio-harness".to_string(),
                roots: vec![sb.mountpoint.display().to_string()],
            }))
            .await
            .unwrap();
        assert_eq!(roots.registered.len(), 1);

        let _cache: CacheStatusResult = rpc.request_typed(IpcRequest::CacheStatus).await.unwrap();

        let open_ui_before: OpenUiResult = rpc
            .request_typed(IpcRequest::OpenUi(OpenUiParams {
                tab: UiTab::Conflicts,
            }))
            .await
            .unwrap();
        assert_eq!(open_ui_before.handled_by, OpenUiTarget::SpawnNeeded);

        // Exercise live Omarchy plugin lease -> tray_mode suppresses generic tray AND open_ui targets OmarchyPanel!
        let mut omarchy_conn = AsyncIpcClient::connect(&sb.socket_path).await.unwrap();
        let lease_res: LeasePluginResult = omarchy_conn
            .request_typed(IpcRequest::LeasePlugin(LeasePluginParams {
                plugin_id: OMARCHY_PLUGIN_ID.to_string(),
                kind: Some("bar-widget".to_string()),
                ttl_secs: Some(30),
                release: false,
            }))
            .await
            .unwrap();
        assert!(lease_res.active);
        assert!(lease_res.tray_mode.omarchy_active);
        assert!(!lease_res.tray_mode.effective_show_generic_tray);

        wait_for_event(&mut sub, Duration::from_secs(5), |ev| {
            matches!(
                ev,
                IpcEvent::TrayModeChanged { tray_mode }
                    if tray_mode.omarchy_active && !tray_mode.effective_show_generic_tray
            )
        })
        .await;

        let open_ui_omarchy: OpenUiResult = rpc
            .request_typed(IpcRequest::OpenUi(OpenUiParams { tab: UiTab::Shares }))
            .await
            .unwrap();
        assert_eq!(open_ui_omarchy.handled_by, OpenUiTarget::OmarchyPanel);

        // Drop Omarchy plugin connection -> lease auto-revokes immediately -> generic tray reappears!
        drop(omarchy_conn);
        wait_for_event(&mut sub, Duration::from_secs(5), |ev| {
            matches!(
                ev,
                IpcEvent::TrayModeChanged { tray_mode }
                    if !tray_mode.omarchy_active && tray_mode.effective_show_generic_tray
            )
        })
        .await;

        // Verify mount_control(Status) reports mounted=true.
        let mc: MountControlResult = rpc
            .request_typed(IpcRequest::MountControl(MountControlParams {
                command: MountControlCommand::Status,
                mountpoint: None,
            }))
            .await
            .unwrap();
        assert!(mc.mounted);

        // Send SIGTERM to daemon -> verify STOPPING=1, exit 0, and clean unmount!
        let pid = daemon_child.id().expect("daemon pid") as i32;
        rustix::process::kill_process(
            rustix::process::Pid::from_raw(pid).unwrap(),
            rustix::process::Signal::TERM,
        )
        .expect("send SIGTERM to daemon");

        sb.wait_notify_message("STOPPING=1", Duration::from_secs(10))
            .await;
        let exit = tokio::time::timeout(Duration::from_secs(15), daemon_child.wait())
            .await
            .expect("daemon SIGTERM wait timeout")
            .expect("daemon wait");
        assert!(exit.success(), "daemon must exit 0 on SIGTERM, got {exit}");
        wait_for_unmount_in_mountinfo(&sb.mountpoint, Duration::from_secs(5));
        assert!(
            !sb.socket_path.exists(),
            "ipc.sock must be cleaned up on shutdown"
        );
    }

    async fn scenario_live_lock_revocation_unmounts(
        server: &LiveOutpostServer,
        outpost_drive_bin: &Path,
        seed_file_id: &str,
    ) {
        let (_client, creds) = server.login_drive_device("Flight Laptop Lock").await;
        let sb = DaemonSandbox::new(server, &creds, "lock");

        // Mark a file Available Offline BEFORE lock so we verify lock preserves marks while unmounting!
        {
            let storage = AccountStorage::open(&sb.roots, &sb.account_key).unwrap();
            storage
                .set_available_offline_mark(&AvailableOfflineMark {
                    item_id: seed_file_id.to_string(),
                    marked_at: 100,
                    recursive: false,
                    synced_write_etag: None,
                    synced_content_sha256: None,
                })
                .unwrap();
        }

        let mut daemon_child = sb.spawn_daemon(outpost_drive_bin, &[]);
        sb.wait_notify_message("READY=1", Duration::from_secs(15))
            .await;
        assert!(is_mounted_in_mountinfo(&sb.mountpoint));

        // Subscribe and wait until daemon is online with live SSE attached.
        let mut sub = AsyncIpcClient::connect(&sb.socket_path)
            .await
            .unwrap()
            .into_subscription(SubscribeParams {
                events: vec![IpcEventKind::StatusChanged, IpcEventKind::Revocation],
                roots: Vec::new(),
            })
            .await
            .unwrap();
        let mut rpc = AsyncIpcClient::connect(&sb.socket_path).await.unwrap();
        let st: DaemonStatus = rpc.request_typed(IpcRequest::GetStatus).await.unwrap();
        if !st.sync.online {
            wait_for_event(
                &mut sub,
                Duration::from_secs(15),
                |ev| matches!(ev, IpcEvent::StatusChanged { state, .. } if state == "idle"),
            )
            .await;
        }

        // Trigger bulk sign-out-others -> server pushes SSE auth.revoked -> daemon confirms LOCK!
        server.sign_out_other_devices().await;

        let ev = wait_for_event(&mut sub, Duration::from_secs(15), |ev| {
            matches!(ev, IpcEvent::Revocation { .. })
        })
        .await;
        assert!(
            matches!(
                ev,
                IpcEvent::Revocation {
                    action: RevocationAction::Lock,
                    unmounted: true,
                    ..
                }
            ),
            "expected Lock revocation with unmounted=true, got {ev:?}"
        );

        // Active FUSE mount MUST already be unmounted cleanly!
        wait_for_unmount_in_mountinfo(&sb.mountpoint, Duration::from_secs(5));

        let post_status: DaemonStatus = rpc.request_typed(IpcRequest::GetStatus).await.unwrap();
        assert!(!post_status.mounted);
        assert!(post_status.account.locked);

        // Verify lock preserved durable Available Offline marks while removing cache tier.
        let paths = sb.roots.account_paths(&sb.account_key);
        assert!(
            !paths.cache_dir.exists(),
            "lock must delete disposable cache tier"
        );
        let reopened = AccountStorage::open(&sb.roots, &sb.account_key).unwrap();
        assert!(reopened.lock_status().unwrap().locked);
        assert_eq!(reopened.list_available_offline_marks().unwrap().len(), 1);

        // Clean shutdown.
        let pid = daemon_child.id().unwrap() as i32;
        rustix::process::kill_process(
            rustix::process::Pid::from_raw(pid).unwrap(),
            rustix::process::Signal::TERM,
        )
        .unwrap();
        let exit = tokio::time::timeout(Duration::from_secs(10), daemon_child.wait())
            .await
            .unwrap()
            .unwrap();
        assert!(exit.success());
    }

    async fn scenario_live_wipe_revocation_unmounts(
        server: &LiveOutpostServer,
        outpost_drive_bin: &Path,
    ) {
        let (_client, creds) = server.login_drive_device("Stolen Laptop Wipe").await;
        let family_id = creds.family_id.clone().expect("family_id from exchange");
        let sb = DaemonSandbox::new(server, &creds, "wipe");

        let mut daemon_child = sb.spawn_daemon(outpost_drive_bin, &[]);
        sb.wait_notify_message("READY=1", Duration::from_secs(15))
            .await;
        assert!(is_mounted_in_mountinfo(&sb.mountpoint));

        let mut sub = AsyncIpcClient::connect(&sb.socket_path)
            .await
            .unwrap()
            .into_subscription(SubscribeParams {
                events: vec![IpcEventKind::StatusChanged, IpcEventKind::Revocation],
                roots: Vec::new(),
            })
            .await
            .unwrap();
        let mut rpc = AsyncIpcClient::connect(&sb.socket_path).await.unwrap();
        let st: DaemonStatus = rpc.request_typed(IpcRequest::GetStatus).await.unwrap();
        if !st.sync.online {
            wait_for_event(
                &mut sub,
                Duration::from_secs(15),
                |ev| matches!(ev, IpcEvent::StatusChanged { state, .. } if state == "idle"),
            )
            .await;
        }

        // Hold a real open file descriptor inside the FUSE mount while revoking to prove
        // open files NEVER block immediate revocation unmount (M2 / AC5)!
        let open_file_path = sb.mountpoint.join("hello-daemon.txt");
        let held_open_file = tokio::task::spawn_blocking(move || fs::File::open(&open_file_path))
            .await
            .unwrap()
            .expect("open file inside mounted FUSE before wipe revocation");

        // Trigger single-device remote revocation -> SSE auth.revoked -> verified WIPE!
        server.revoke_device(&family_id).await;

        let ev = wait_for_event(&mut sub, Duration::from_secs(15), |ev| {
            matches!(ev, IpcEvent::Revocation { .. })
        })
        .await;
        assert!(
            matches!(
                ev,
                IpcEvent::Revocation {
                    action: RevocationAction::Wipe,
                    unmounted: true,
                    ..
                }
            ),
            "expected Wipe revocation with unmounted=true, got {ev:?}"
        );

        // Active FUSE mount MUST already be unmounted cleanly EVEN WHILE held_open_file is still open!
        wait_for_unmount_in_mountinfo(&sb.mountpoint, Duration::from_secs(5));
        drop(held_open_file);

        let post_status: DaemonStatus = rpc.request_typed(IpcRequest::GetStatus).await.unwrap();
        assert!(!post_status.mounted);
        assert!(!post_status.account.signed_in);

        // Verify WIPE deleted BOTH cache tier AND durable tier completely!
        let paths = sb.roots.account_paths(&sb.account_key);
        assert!(!paths.cache_dir.exists(), "wipe must delete cache tier");
        assert!(!paths.data_dir.exists(), "wipe must delete durable tier");

        // Attempting IPC mount after wipe MUST fail (H5)!
        let remount_err = rpc
            .request_raw(IpcRequest::MountControl(MountControlParams {
                command: MountControlCommand::Mount,
                mountpoint: None,
            }))
            .await;
        assert!(
            remount_err.is_err(),
            "IPC mount must be refused after revocation"
        );

        let pid = daemon_child.id().unwrap() as i32;
        rustix::process::kill_process(
            rustix::process::Pid::from_raw(pid).unwrap(),
            rustix::process::Signal::TERM,
        )
        .unwrap();
        let exit = tokio::time::timeout(Duration::from_secs(10), daemon_child.wait())
            .await
            .unwrap()
            .unwrap();
        assert!(exit.success());
    }

    async fn scenario_offline_invalid_grant_unmounts(
        server: &LiveOutpostServer,
        outpost_drive_bin: &Path,
    ) {
        let (_client, creds) = server.login_drive_device("Offline Reconnect Wipe").await;
        let family_id = creds.family_id.clone().expect("family_id from exchange");

        // Revoke device on the server BEFORE the daemon starts (simulating an offline laptop
        // whose token was revoked while offline).
        server.revoke_device(&family_id).await;

        let sb = DaemonSandbox::new(server, &creds, "offline-invalid-grant");
        let mut daemon_child = sb.spawn_daemon(outpost_drive_bin, &[]);
        sb.wait_notify_message("READY=1", Duration::from_secs(15))
            .await;

        // Subscribe immediately (or inspect status if revocation already completed!).
        let mut sub = AsyncIpcClient::connect(&sb.socket_path)
            .await
            .unwrap()
            .into_subscription(SubscribeParams {
                events: vec![IpcEventKind::StatusChanged, IpcEventKind::Revocation],
                roots: Vec::new(),
            })
            .await
            .unwrap();
        let mut rpc = AsyncIpcClient::connect(&sb.socket_path).await.unwrap();
        let st: DaemonStatus = rpc.request_typed(IpcRequest::GetStatus).await.unwrap();
        if st.mounted || st.account.signed_in {
            let ev = wait_for_event(&mut sub, Duration::from_secs(15), |ev| {
                matches!(ev, IpcEvent::Revocation { .. })
            })
            .await;
            assert!(
                matches!(
                    ev,
                    IpcEvent::Revocation {
                        action: RevocationAction::Wipe,
                        unmounted: true,
                        ..
                    }
                ),
                "expected Wipe revocation on offline invalid_grant, got {ev:?}"
            );
        }

        wait_for_unmount_in_mountinfo(&sb.mountpoint, Duration::from_secs(5));
        let paths = sb.roots.account_paths(&sb.account_key);
        assert!(!paths.cache_dir.exists());
        assert!(!paths.data_dir.exists());

        let pid = daemon_child.id().unwrap() as i32;
        rustix::process::kill_process(
            rustix::process::Pid::from_raw(pid).unwrap(),
            rustix::process::Signal::TERM,
        )
        .unwrap();
        let exit = tokio::time::timeout(Duration::from_secs(10), daemon_child.wait())
            .await
            .unwrap()
            .unwrap();
        assert!(exit.success());
    }

    async fn scenario_revocation_verification_pending_blocks_mount(
        server: &LiveOutpostServer,
        outpost_drive_bin: &Path,
    ) {
        let (_client, creds) = server.login_drive_device("Unverified Restart Box").await;
        let family_id = creds.family_id.clone().expect("family_id from exchange");
        let sb = DaemonSandbox::new(server, &creds, "verify-pending");

        // Record revocation_verification_pending in durable.sqlite BEFORE startup (simulating
        // a crash or reboot after receiving SSE auth.revoked before verification finished)
        // AND revoke the device on the server.
        {
            let storage = AccountStorage::open(&sb.roots, &sb.account_key).unwrap();
            storage
                .set_revocation_verification_pending(Some("device_revoked"))
                .unwrap();
        }
        server.revoke_device(&family_id).await;

        let mut daemon_child = sb.spawn_daemon(outpost_drive_bin, &[]);
        sb.wait_notify_message("READY=1", Duration::from_secs(15))
            .await;

        // MUST NOT be mounted at startup while revocation_verification_pending is set (H6)!
        assert!(
            !is_mounted_in_mountinfo(&sb.mountpoint),
            "daemon MUST NOT mount when revocation_verification_pending is persisted!"
        );

        let mut sub = AsyncIpcClient::connect(&sb.socket_path)
            .await
            .unwrap()
            .into_subscription(SubscribeParams {
                events: vec![IpcEventKind::Revocation, IpcEventKind::StatusChanged],
                roots: Vec::new(),
            })
            .await
            .unwrap();
        let mut rpc = AsyncIpcClient::connect(&sb.socket_path).await.unwrap();
        let st: DaemonStatus = rpc.request_typed(IpcRequest::GetStatus).await.unwrap();
        assert!(!st.mounted);
        if st.account.signed_in {
            let ev = wait_for_event(&mut sub, Duration::from_secs(15), |ev| {
                matches!(ev, IpcEvent::Revocation { .. })
            })
            .await;
            assert!(matches!(
                ev,
                IpcEvent::Revocation {
                    action: RevocationAction::Wipe,
                    unmounted: true,
                    ..
                }
            ));
        }

        assert!(!is_mounted_in_mountinfo(&sb.mountpoint));
        let paths = sb.roots.account_paths(&sb.account_key);
        assert!(!paths.data_dir.exists());

        let pid = daemon_child.id().unwrap() as i32;
        rustix::process::kill_process(
            rustix::process::Pid::from_raw(pid).unwrap(),
            rustix::process::Signal::TERM,
        )
        .unwrap();
        let exit = tokio::time::timeout(Duration::from_secs(10), daemon_child.wait())
            .await
            .unwrap()
            .unwrap();
        assert!(exit.success());
    }

    async fn scenario_fuse_wake_paused_status_resume_delta_and_trash_impact(
        server: &LiveOutpostServer,
        outpost_drive_bin: &Path,
    ) {
        let (_client, creds) = server.login_drive_device("Live Sync Wake Box").await;
        let (peer_client, peer_creds) = server.login_drive_device("Verify Peer").await;
        let peer_access_token = peer_creds.access_token.expose_secret();
        let sb = DaemonSandbox::new(server, &creds, "live-wake");

        let mut daemon_child = sb.spawn_daemon(outpost_drive_bin, &[]);
        sb.wait_notify_message("READY=1", Duration::from_secs(15))
            .await;
        assert!(is_mounted_in_mountinfo(&sb.mountpoint));

        let mut sub = AsyncIpcClient::connect(&sb.socket_path)
            .await
            .unwrap()
            .into_subscription(SubscribeParams::default())
            .await
            .unwrap();
        let mut rpc = AsyncIpcClient::connect(&sb.socket_path).await.unwrap();

        let st: DaemonStatus = rpc.request_typed(IpcRequest::GetStatus).await.unwrap();
        if !(st.sync.online && st.sync.state == "idle") {
            wait_for_event(
                &mut sub,
                Duration::from_secs(15),
                |ev| matches!(ev, IpcEvent::StatusChanged { state, .. } if state == "idle"),
            )
            .await;
        }

        // --- 1. Spec H1: FUSE write immediately wakes daemon sync & uploads without manual `sync now` ---
        let local_new_path = sb.mountpoint.join("instant-wake.txt");
        let payload = b"saved directly in mounted FUSE folder";
        tokio::task::spawn_blocking(move || fs::write(&local_new_path, payload))
            .await
            .unwrap()
            .expect("write instant-wake.txt into live FUSE mount");

        // Wait for daemon status to settle back to idle with 0 pending changes (proving automatic upload!).
        let wake_deadline = Instant::now() + Duration::from_secs(15);
        loop {
            let current: DaemonStatus = rpc.request_typed(IpcRequest::GetStatus).await.unwrap();
            if current.sync.pending_changes_count == 0 && current.sync.state == "idle" {
                break;
            }
            let remaining = wake_deadline.saturating_duration_since(Instant::now());
            assert!(
                !remaining.is_zero(),
                "timed out waiting for FUSE write to upload automatically: {current:?}"
            );
            wait_for_event(&mut sub, remaining, |ev| {
                matches!(
                    ev,
                    IpcEvent::StatusChanged { .. } | IpcEvent::ItemStatusChanged { .. }
                )
            })
            .await;
        }

        // Verify the file actually reached the real Outpost server!
        let page = peer_client
            .list_drive_items_recursive(peer_access_token, None, Some(200), true)
            .await
            .expect("list_drive_items_recursive");
        let uploaded_item = page
            .items
            .iter()
            .find(|i| i.name == "instant-wake.txt")
            .expect("instant-wake.txt must be uploaded to server promptly after FUSE write");
        let dl = peer_client
            .download_item_full(peer_access_token, &uploaded_item.id, None, true)
            .await
            .expect("download instant-wake.txt from server");
        assert_eq!(dl.bytes, payload);

        // --- 2. Standards H3 + Spec M1: pause sets `.outpost-drive-status.json` to "paused",
        //        resume clears it AND pulls remote changes that arrived while paused! ---
        let pause_res: SyncControlResult = rpc
            .request_typed(IpcRequest::SyncControl(SyncControlParams {
                command: SyncControlCommand::Pause,
            }))
            .await
            .unwrap();
        assert!(pause_res.paused);

        let status_json_path = sb.mountpoint.join(STATUS_METADATA_FILENAME);
        let paused_bytes = tokio::task::spawn_blocking({
            let p = status_json_path.clone();
            move || fs::read(&p)
        })
        .await
        .unwrap()
        .expect("read .outpost-drive-status.json while paused");
        let paused_doc: serde_json::Value = serde_json::from_slice(&paused_bytes).unwrap();
        assert_eq!(
            paused_doc["mount_status"], "paused",
            "expected mount_status=paused in .outpost-drive-status.json, got {paused_doc}"
        );

        // Upload a remote file while sync is paused.
        let _paused_remote_id = server
            .upload_file(
                peer_access_token,
                "arrived-while-paused.txt",
                b"remote file uploaded during pause",
            )
            .await;

        // Resume sync -> mount_status clears from "paused" AND delta pull brings in the new file!
        let resume_res: SyncControlResult = rpc
            .request_typed(IpcRequest::SyncControl(SyncControlParams {
                command: SyncControlCommand::Resume,
            }))
            .await
            .unwrap();
        assert!(!resume_res.paused);

        let resumed_bytes = tokio::task::spawn_blocking(move || fs::read(&status_json_path))
            .await
            .unwrap()
            .expect("read .outpost-drive-status.json after resume");
        let resumed_doc: serde_json::Value = serde_json::from_slice(&resumed_bytes).unwrap();
        assert_ne!(
            resumed_doc["mount_status"], "paused",
            "expected mount_status to clear from paused after resume, got {resumed_doc}"
        );

        // Wait on observable IPC events until `arrived-while-paused.txt` is visible via FUSE3.
        let paused_file_mount_path = sb.mountpoint.join("arrived-while-paused.txt");
        let pull_deadline = Instant::now() + Duration::from_secs(15);
        while !paused_file_mount_path.exists() {
            let remaining = pull_deadline.saturating_duration_since(Instant::now());
            assert!(
                !remaining.is_zero(),
                "timed out waiting for arrived-while-paused.txt after sync resume"
            );
            wait_for_event(&mut sub, remaining, |ev| {
                matches!(
                    ev,
                    IpcEvent::ItemStatusChanged { .. } | IpcEvent::StatusChanged { .. }
                )
            })
            .await;
        }
        let pulled_bytes = tokio::task::spawn_blocking({
            let p = paused_file_mount_path.clone();
            move || fs::read(&p)
        })
        .await
        .unwrap()
        .expect("arrived-while-paused.txt must appear in FUSE3 immediately after sync resume");
        assert_eq!(pulled_bytes, b"remote file uploaded during pause");

        // --- 3. Spec C1: Share-Link Trash-impact hold resolution over IPC ---
        let share_res: CreateShareResult = rpc
            .request_typed(IpcRequest::CreateShare(CreateShareParams {
                path: Some(sb.mountpoint.join("instant-wake.txt").display().to_string()),
                item_id: None,
                label: Some("Keep me safe".to_string()),
                expires_at: None,
                password: None,
            }))
            .await
            .expect("create share link for instant-wake.txt");
        assert!(!share_res.share.id.is_empty());

        // Delete the shared file inside FUSE3 -> daemon wakes, sees active Share Link, holds conflict!
        let shared_mount_path = sb.mountpoint.join("instant-wake.txt");
        tokio::task::spawn_blocking({
            let p = shared_mount_path.clone();
            move || fs::remove_file(&p)
        })
        .await
        .unwrap()
        .expect("unlink shared file in FUSE");

        let hold_deadline = Instant::now() + Duration::from_secs(15);
        let conflicts_res = loop {
            let res: ListConflictsResult =
                rpc.request_typed(IpcRequest::ListConflicts).await.unwrap();
            if !res.conflicts.is_empty() {
                break res;
            }
            let remaining = hold_deadline.saturating_duration_since(Instant::now());
            assert!(
                !remaining.is_zero(),
                "timed out waiting for trash_impact_hold conflict after unlinking shared file"
            );
            wait_for_event(&mut sub, remaining, |ev| {
                matches!(
                    ev,
                    IpcEvent::ConflictsChanged { .. } | IpcEvent::StatusChanged { .. }
                )
            })
            .await;
        };
        assert_eq!(conflicts_res.conflicts.len(), 1);
        let hold = &conflicts_res.conflicts[0];
        assert!(hold.is_trash_impact_hold());
        assert_eq!(hold.kind(), CONFLICT_KIND_TRASH_IMPACT_HOLD);
        assert_eq!(hold.active_share_count, Some(1));

        // Mismatched strategy (`KeepMine`) MUST fail cleanly.
        let bad_resolve = rpc
            .request_raw(IpcRequest::ResolveConflict(ResolveConflictParams {
                conflict_id: Some(hold.id.clone()),
                all: false,
                resolution: ConflictResolutionChoice::KeepMine,
            }))
            .await;
        assert!(
            bad_resolve.is_err(),
            "KeepMine must be rejected for trash_impact_hold conflict"
        );

        // Cancel Trash & keep file -> conflict resolves, file stays live on server!
        let keep_res: ResolveConflictResult = rpc
            .request_typed(IpcRequest::ResolveConflict(ResolveConflictParams {
                conflict_id: Some(hold.id.clone()),
                all: false,
                resolution: ConflictResolutionChoice::CancelTrashKeepFile,
            }))
            .await
            .expect("resolve trash impact with CancelTrashKeepFile");
        assert_eq!(keep_res.resolved_count, 1);
        assert!(keep_res.failed.is_empty());
        let after_keep: ListConflictsResult =
            rpc.request_typed(IpcRequest::ListConflicts).await.unwrap();
        assert!(after_keep.conflicts.is_empty());
        assert!(
            peer_client
                .get_drive_item(peer_access_token, &uploaded_item.id, true)
                .await
                .unwrap()
                .is_some(),
            "CancelTrashKeepFile must keep the item intact on the server"
        );

        // Delete again -> hold again -> ConfirmTrashRevokeShares moves to Trash on the server!
        tokio::task::spawn_blocking(move || fs::remove_file(&shared_mount_path))
            .await
            .unwrap()
            .expect("unlink shared file second time");
        let hold2_deadline = Instant::now() + Duration::from_secs(15);
        let conflicts_res2 = loop {
            let res: ListConflictsResult =
                rpc.request_typed(IpcRequest::ListConflicts).await.unwrap();
            if !res.conflicts.is_empty() {
                break res;
            }
            let remaining = hold2_deadline.saturating_duration_since(Instant::now());
            assert!(
                !remaining.is_zero(),
                "timed out waiting for second trash_impact_hold conflict"
            );
            wait_for_event(&mut sub, remaining, |ev| {
                matches!(
                    ev,
                    IpcEvent::ConflictsChanged { .. } | IpcEvent::StatusChanged { .. }
                )
            })
            .await;
        };
        let hold2 = &conflicts_res2.conflicts[0];
        assert!(hold2.is_trash_impact_hold());

        let confirm_res: ResolveConflictResult = rpc
            .request_typed(IpcRequest::ResolveConflict(ResolveConflictParams {
                conflict_id: Some(hold2.id.clone()),
                all: false,
                resolution: ConflictResolutionChoice::ConfirmTrashRevokeShares,
            }))
            .await
            .expect("resolve trash impact with ConfirmTrashRevokeShares");
        assert_eq!(confirm_res.resolved_count, 1);
        assert!(confirm_res.failed.is_empty());
        let after_confirm: ListConflictsResult =
            rpc.request_typed(IpcRequest::ListConflicts).await.unwrap();
        assert!(after_confirm.conflicts.is_empty());
        assert!(
            peer_client
                .get_drive_item(peer_access_token, &uploaded_item.id, true)
                .await
                .unwrap()
                .is_none(),
            "ConfirmTrashRevokeShares must move the item to server Trash"
        );

        let pid = daemon_child.id().unwrap() as i32;
        rustix::process::kill_process(
            rustix::process::Pid::from_raw(pid).unwrap(),
            rustix::process::Signal::TERM,
        )
        .unwrap();
        let exit = tokio::time::timeout(Duration::from_secs(10), daemon_child.wait())
            .await
            .unwrap()
            .unwrap();
        assert!(exit.success());
    }

    fn resolve_outpost_binary() -> PathBuf {
        let env_bin = std::env::var_os("OUTPOST_BIN")
            .map(PathBuf::from)
            .expect("OUTPOST_BIN must be set by drive/ci/03-daemon.sh");
        assert!(
            env_bin.is_file(),
            "OUTPOST_BIN does not exist: {}",
            env_bin.display()
        );
        env_bin
    }

    fn resolve_outpost_drive_binary() -> PathBuf {
        if let Some(p) = std::env::var_os("OUTPOST_DRIVE_BIN").map(PathBuf::from) {
            assert!(
                p.is_file(),
                "OUTPOST_DRIVE_BIN does not exist: {}",
                p.display()
            );
            return p;
        }
        let exe = std::env::current_exe().unwrap();
        let sibling = exe.parent().unwrap().join("outpost-drive");
        assert!(
            sibling.is_file(),
            "outpost-drive binary not found next to harness at {}",
            sibling.display()
        );
        sibling
    }

    fn write_test_pki(dir: &Path) -> (PathBuf, PathBuf, PathBuf) {
        let mut ca_params = CertificateParams::new(Vec::<String>::new()).unwrap();
        ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        ca_params
            .distinguished_name
            .push(DnType::CommonName, "Outpost Daemon Harness Root CA");
        let ca_key = KeyPair::generate().unwrap();
        let ca_cert = ca_params.self_signed(&ca_key).unwrap();

        let mut leaf_params =
            CertificateParams::new(vec!["localhost".to_string(), "127.0.0.1".to_string()]).unwrap();
        leaf_params
            .distinguished_name
            .push(DnType::CommonName, "127.0.0.1");
        let leaf_key = KeyPair::generate().unwrap();
        let leaf_cert = leaf_params.signed_by(&leaf_key, &ca_cert, &ca_key).unwrap();

        let ca_path = dir.join("ca.pem");
        let cert_path = dir.join("server.crt");
        let key_path = dir.join("server.key");
        fs::write(&ca_path, ca_cert.pem()).unwrap();
        fs::write(&cert_path, leaf_cert.pem()).unwrap();
        fs::write(&key_path, leaf_key.serialize_pem()).unwrap();
        (ca_path, cert_path, key_path)
    }

    async fn try_start_outpost_once(
        binary: &Path,
        data_dir: &Path,
        cert_path: &Path,
        key_path: &Path,
    ) -> std::result::Result<(Child, String), String> {
        let listener = StdTcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        drop(listener);
        let listen_addr = format!("127.0.0.1:{port}");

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
            .env("OUTPOST_PUBLIC_URL", format!("https://{listen_addr}"))
            .env("OUTPOST_LOG_FORMAT", "json")
            .env("OUTPOST_TLS_CERT_FILE", cert_path)
            .env("OUTPOST_TLS_KEY_FILE", key_path)
            .env("OUTPOST_HTTPS_ENFORCEMENT", "enforce");

        let mut child = cmd.spawn().map_err(|e| format!("spawn outpost: {e}"))?;

        let stdout = child.stdout.take().ok_or("missing stdout")?;
        let stderr = child.stderr.take().ok_or("missing stderr")?;
        let stderr_buf = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let stderr_buf_task = std::sync::Arc::clone(&stderr_buf);
        tokio::spawn(async move {
            let mut err_lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = err_lines.next_line().await {
                if let Ok(mut g) = stderr_buf_task.lock() {
                    g.push_str(&line);
                    g.push('\n');
                }
            }
        });

        let mut lines = BufReader::new(stdout).lines();
        let mut logs = String::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        loop {
            match tokio::time::timeout_at(deadline, lines.next_line()).await {
                Ok(Ok(Some(line))) => {
                    logs.push_str(&line);
                    logs.push('\n');
                    if line.contains("listening with TLS") {
                        tokio::spawn(
                            async move { while let Ok(Some(_)) = lines.next_line().await {} },
                        );
                        return Ok((child, listen_addr));
                    }
                }
                Ok(Ok(None)) => {
                    let _ = child.kill().await;
                    let err_out = stderr_buf.lock().map(|g| g.clone()).unwrap_or_default();
                    return Err(format!(
                        "outpost exited early:\nstdout:\n{logs}\nstderr:\n{err_out}"
                    ));
                }
                Ok(Err(e)) => {
                    let _ = child.kill().await;
                    return Err(format!("read outpost stdout: {e}\n{logs}"));
                }
                Err(_) => {
                    let _ = child.kill().await;
                    let err_out = stderr_buf.lock().map(|g| g.clone()).unwrap_or_default();
                    return Err(format!(
                        "timed out waiting for outpost TLS:\nstdout:\n{logs}\nstderr:\n{err_out}"
                    ));
                }
            }
        }
    }

    fn extract_session_cookie(resp: &reqwest::Response) -> String {
        for val in resp.headers().get_all(reqwest::header::SET_COOKIE) {
            if let Ok(s) = val.to_str() {
                if let Some(pair) = s.split(';').next() {
                    if pair.starts_with("__Host-outpost_session=")
                        || pair.starts_with("outpost_session=")
                    {
                        return pair.to_string();
                    }
                }
            }
        }
        panic!("missing outpost_session cookie in setup response");
    }
}

//! End-to-end live terminal integration test harness exercising EVERY `outpost-drive`
//! CLI verb against a real compiled `outpost` HTTPS server and a real live mounted
//! `outpost-drive daemon` (Ticket #1296 / ADR-0039).
//!
//! Invoked by `drive/ci/03-cli.sh`. Synchronizes strictly on observable events
//! (`"listening with TLS"`, `NOTIFY_SOCKET` datagrams, stdout/stderr lines, IPC push
//! events, and `/proc/self/mountinfo` `poll(2)`) — ZERO `sleep` or fixed wall-clock waits.

#![allow(clippy::unwrap_used, clippy::expect_used)]

#[cfg(not(target_os = "linux"))]
fn main() {
    eprintln!("outpost-drive-cli-harness is only supported on Linux");
    std::process::exit(1);
}

#[cfg(target_os = "linux")]
#[tokio::main]
async fn main() {
    linux_cli_harness::run_all_cli_scenarios().await;
}

#[cfg(target_os = "linux")]
mod linux_cli_harness {
    use std::fs;
    use std::io::{Read, Seek, SeekFrom};
    use std::net::TcpListener as StdTcpListener;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use std::process::Stdio;
    use std::time::{Duration, Instant};

    use outpost_drive_cli::exit_codes;
    use outpost_drive_core::config::{DeviceMetadata, DriveClientConfig, InstanceUrl};
    use outpost_drive_core::http::{DriveHttpClient, UploadCollisionPolicy};
    use outpost_drive_core::tls::build_tls_client_config;
    use outpost_drive_fuse::{find_mountinfo_entry, parse_mountinfo, read_proc_mountinfo};
    use outpost_drive_ipc::{AsyncIpcClient, IpcEvent, IpcEventKind, SubscribeParams};
    use rcgen::{BasicConstraints, CertificateParams, DnType, IsCa, KeyPair};
    use rustix::event::{poll, PollFd, PollFlags, Timespec};
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::{TcpListener, UnixDatagram};
    use tokio::process::{Child, Command};
    use url::Url;

    const MAX_PORT_BIND_ATTEMPTS: usize = 3;
    const TEST_PASSPHRASE: &str = "cli-e2e-passphrase-never-in-argv";
    const TEST_SHARE_PASSWORD: &str = "share-secret-9876";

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
                    "email": "alice-cli@example.test",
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

            // Enable external lookups so the daemon's opt-out GitHub Releases update check runs.
            let _ = browser
                .patch(format!("{base_url}/api/v1/admin/settings"))
                .header("Cookie", &session_cookie)
                .header("Origin", &base_url)
                .json(&serde_json::json!({
                    "external_lookups_enabled": true
                }))
                .send()
                .await;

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

        async fn approve_oauth_url(&self, authorize_url: &str) {
            let authz_resp = self
                .browser
                .get(authorize_url)
                .header("Cookie", &self.session_cookie)
                .send()
                .await
                .expect("GET /api/v1/oauth/authorize");
            assert_eq!(
                authz_resp.status(),
                reqwest::StatusCode::FOUND,
                "authorize redirect"
            );
            let location = authz_resp
                .headers()
                .get(reqwest::header::LOCATION)
                .expect("Location header")
                .to_str()
                .unwrap()
                .to_string();
            let consent_url = Url::parse(&format!("{}{location}", self.base_url)).unwrap();
            let approval_id = consent_url
                .query_pairs()
                .find_map(|(k, v)| (k == "approval").then(|| v.into_owned()))
                .expect("approval query param");

            let approve_resp = self
                .browser
                .post(format!(
                    "{}/api/v1/oauth/consent/{approval_id}",
                    self.base_url
                ))
                .header("Cookie", &self.session_cookie)
                .header("Origin", &self.base_url)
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
        }

        async fn list_devices(&self) -> serde_json::Value {
            let resp = self
                .browser
                .get(format!("{}/api/v1/me/devices", self.base_url))
                .header("Cookie", &self.session_cookie)
                .send()
                .await
                .expect("GET /api/v1/me/devices");
            assert_eq!(resp.status(), reqwest::StatusCode::OK);
            resp.json().await.unwrap()
        }

        async fn create_folder_via_web(&self, name: &str) -> String {
            let resp = self
                .browser
                .post(format!("{}/api/v1/drive/items/folders", self.base_url))
                .header("Cookie", &self.session_cookie)
                .header("Origin", &self.base_url)
                .json(&serde_json::json!({ "name": name }))
                .send()
                .await
                .expect("create folder");
            if resp.status() == reqwest::StatusCode::CONFLICT {
                // Already exists; look it up.
                let list_resp = self
                    .browser
                    .get(format!(
                        "{}/api/v1/drive/items?recursive=true",
                        self.base_url
                    ))
                    .header("Cookie", &self.session_cookie)
                    .send()
                    .await
                    .unwrap();
                let body: serde_json::Value = list_resp.json().await.unwrap();
                for item in body["items"].as_array().unwrap() {
                    if item["name"].as_str() == Some(name)
                        && item["kind"].as_str() == Some("folder")
                    {
                        return item["id"].as_str().unwrap().to_string();
                    }
                }
            }
            assert!(
                resp.status().is_success(),
                "create folder failed: {}",
                resp.status()
            );
            let body: serde_json::Value = resp.json().await.unwrap();
            body["id"].as_str().unwrap().to_string()
        }

        async fn upload_via_other_device(
            &self,
            other_token: &str,
            parent_id: Option<&str>,
            name: &str,
            content: &[u8],
            replace_etag: Option<&str>,
        ) -> (String, Option<String>) {
            let instance_url = InstanceUrl::parse(&self.base_url).unwrap();
            let client = DriveHttpClient::new(
                DriveClientConfig::new(instance_url)
                    .with_ca_cert(&self.ca_cert_path)
                    .with_device(DeviceMetadata::current("Other Work Laptop", "0.1.0")),
            )
            .unwrap();
            let policy = if replace_etag.is_some() {
                UploadCollisionPolicy::Replace
            } else {
                UploadCollisionPolicy::FailIfExists
            };
            let uploaded = client
                .upload_drive_file_simple(
                    other_token,
                    parent_id,
                    name,
                    content.to_vec(),
                    policy,
                    replace_etag,
                    None,
                )
                .await
                .expect("upload_drive_file_simple");
            let etag = uploaded.item.write_etag.or(uploaded.etag);
            (uploaded.item.id, etag)
        }
    }

    /// Spawns a local HTTP mock GitHub Releases endpoint serving `drive-v9.9.9` so
    /// the daemon's passive opt-out update check can be verified live end-to-end.
    async fn start_mock_releases_server() -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let url = format!("http://127.0.0.1:{port}/repos/tumbleweedlabs/outpost/releases");

        let handle = tokio::spawn(async move {
            let body = serde_json::json!([
                {
                    "tag_name": "drive-v9.9.9",
                    "draft": false,
                    "prerelease": false,
                    "html_url": "https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v9.9.9",
                    "published_at": "2026-12-20T00:00:00Z"
                }
            ])
            .to_string();

            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let body_clone = body.clone();
                tokio::spawn(async move {
                    let mut req_buf = [0u8; 4096];
                    let _ = stream.read(&mut req_buf).await;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nETag: \"drive-999\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body_clone.len(),
                        body_clone
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                    let _ = stream.shutdown().await;
                });
            }
        });

        (url, handle)
    }

    struct CliEnv {
        _tmp: tempfile::TempDir,
        home: PathBuf,
        xdg_cache: PathBuf,
        xdg_data: PathBuf,
        xdg_config: PathBuf,
        xdg_runtime: PathBuf,
        mountpoint: PathBuf,
        socket_path: PathBuf,
        notify_sock_path: PathBuf,
        shell_json_path: PathBuf,
        clipboard_capture: PathBuf,
        clipboard_script: PathBuf,
        opener_capture: PathBuf,
        opener_script: PathBuf,
        notify_rx: UnixDatagram,
    }

    impl CliEnv {
        fn new(label: &str) -> Self {
            let tmp = tempfile::tempdir().unwrap();
            let home = tmp.path().join("home");
            let xdg_cache = tmp.path().join("cache");
            let xdg_data = tmp.path().join("data");
            let xdg_config = tmp.path().join("config");
            let xdg_runtime = tmp.path().join("runtime");
            let mountpoint = home.join("Outpost Drive");
            let socket_path = xdg_runtime.join("outpost-drive").join("ipc.sock");
            let notify_sock_path = tmp.path().join(format!("notify-{label}.sock"));
            let shell_json_path = xdg_config.join("omarchy").join("shell.json");

            for d in [&home, &xdg_cache, &xdg_data, &xdg_config, &xdg_runtime] {
                fs::create_dir_all(d).unwrap();
            }
            fs::set_permissions(&xdg_runtime, fs::Permissions::from_mode(0o700)).unwrap();

            let clipboard_capture = tmp.path().join("clipboard.txt");
            let clipboard_script = tmp.path().join("fake-clipboard.sh");
            fs::write(
                &clipboard_script,
                format!("#!/usr/bin/env bash\ncat > {:?}\n", clipboard_capture),
            )
            .unwrap();
            fs::set_permissions(&clipboard_script, fs::Permissions::from_mode(0o755)).unwrap();

            let opener_capture = tmp.path().join("opened.txt");
            let opener_script = tmp.path().join("fake-opener.sh");
            fs::write(
                &opener_script,
                format!(
                    "#!/usr/bin/env bash\nprintf '%s\\n' \"$1\" >> {:?}\n",
                    opener_capture
                ),
            )
            .unwrap();
            fs::set_permissions(&opener_script, fs::Permissions::from_mode(0o755)).unwrap();

            let notify_rx = UnixDatagram::bind(&notify_sock_path).expect("bind NOTIFY_SOCKET");

            Self {
                _tmp: tmp,
                home,
                xdg_cache,
                xdg_data,
                xdg_config,
                xdg_runtime,
                mountpoint,
                socket_path,
                notify_sock_path,
                shell_json_path,
                clipboard_capture,
                clipboard_script,
                opener_capture,
                opener_script,
                notify_rx,
            }
        }

        fn base_cmd(&self, bin: &Path) -> Command {
            let mut cmd = Command::new(bin);
            cmd.env("HOME", &self.home)
                .env("XDG_CACHE_HOME", &self.xdg_cache)
                .env("XDG_DATA_HOME", &self.xdg_data)
                .env("XDG_CONFIG_HOME", &self.xdg_config)
                .env("XDG_RUNTIME_DIR", &self.xdg_runtime)
                .env("OUTPOST_DRIVE_CLIPBOARD_CMD", &self.clipboard_script)
                .env("OUTPOST_DRIVE_OPENER", &self.opener_script)
                .env_remove("CREDENTIALS_DIRECTORY")
                .env_remove("OUTPOST_DRIVE_TRAY")
                .env_remove("DBUS_SESSION_BUS_ADDRESS");
            cmd
        }

        async fn run_cli_raw(
            &self,
            bin: &Path,
            args: &[&str],
            stdin_data: Option<&str>,
        ) -> (i32, String, String) {
            let mut cmd = self.base_cmd(bin);
            cmd.args(args)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .stdin(if stdin_data.is_some() {
                    Stdio::piped()
                } else {
                    Stdio::null()
                });
            let mut child = cmd.spawn().expect("spawn outpost-drive CLI");
            if let Some(input) = stdin_data {
                let mut stdin = child.stdin.take().unwrap();
                stdin.write_all(input.as_bytes()).await.unwrap();
                drop(stdin);
            }
            let out = child.wait_with_output().await.expect("wait CLI");
            let code = out.status.code().unwrap_or(-1);
            (
                code,
                String::from_utf8_lossy(&out.stdout).into_owned(),
                String::from_utf8_lossy(&out.stderr).into_owned(),
            )
        }

        async fn run_cli_json(
            &self,
            bin: &Path,
            args: &[&str],
            stdin_data: Option<&str>,
        ) -> serde_json::Value {
            let mut full_args = vec!["--json"];
            full_args.extend_from_slice(args);
            let (code, stdout, stderr) = self.run_cli_raw(bin, &full_args, stdin_data).await;
            assert_eq!(
                code, 0,
                "CLI {:?} failed (code {code})\nstdout: {stdout}\nstderr: {stderr}",
                full_args
            );
            serde_json::from_str(stdout.trim()).unwrap_or_else(|e| {
                panic!(
                    "CLI {:?} produced invalid JSON ({e})\nstdout: {stdout}\nstderr: {stderr}",
                    full_args
                )
            })
        }

        fn spawn_daemon(&self, bin: &Path, updates_url: &str) -> Child {
            let mut cmd = self.base_cmd(bin);
            cmd.arg("daemon")
                .arg("--no-dbus")
                .arg("--no-sleep-listener")
                .arg("--omarchy-shell-json")
                .arg(&self.shell_json_path)
                .arg("--omarchy-shell-bin")
                .arg("/nonexistent/omarchy-shell")
                .arg("--passphrase-env")
                .arg("TEST_DRIVE_PASSPHRASE")
                .env("TEST_DRIVE_PASSPHRASE", TEST_PASSPHRASE)
                .env("OUTPOST_DRIVE_UPDATES_URL", updates_url)
                .env("NOTIFY_SOCKET", &self.notify_sock_path)
                .stdin(Stdio::null())
                .stdout(Stdio::inherit())
                .stderr(Stdio::inherit());
            cmd.spawn().expect("spawn outpost-drive daemon")
        }

        async fn wait_notify_ready(&self, timeout: Duration) {
            let deadline = Instant::now() + timeout;
            let mut buf = [0u8; 256];
            loop {
                let remaining = deadline.saturating_duration_since(Instant::now());
                assert!(!remaining.is_zero(), "timed out waiting for READY=1");
                let n = tokio::time::timeout(remaining, self.notify_rx.recv(&mut buf))
                    .await
                    .expect("NOTIFY_SOCKET timeout")
                    .expect("NOTIFY_SOCKET recv");
                let msg = String::from_utf8_lossy(&buf[..n]);
                if msg.lines().any(|l| l == "READY=1") {
                    return;
                }
            }
        }

        /// Runs `outpost-drive login --server ... --ca-cert ... --no-browser --allow-file-keystore --passphrase-stdin --json`
        /// and completes the real OAuth browser consent flow once the authorize URL is printed to stderr.
        async fn run_live_cli_login(
            &self,
            bin: &Path,
            server: &LiveOutpostServer,
            device_name: &str,
        ) -> serde_json::Value {
            let mut cmd = self.base_cmd(bin);
            cmd.args([
                "--json",
                "login",
                "--server",
                &server.base_url,
                "--ca-cert",
                &server.ca_cert_path.display().to_string(),
                "--no-browser",
                "--allow-file-keystore",
                "--passphrase-stdin",
                "--user-id",
                &server.user_id,
                "--device-name",
                device_name,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

            let mut child = cmd.spawn().expect("spawn outpost-drive login");
            {
                let mut stdin = child.stdin.take().unwrap();
                stdin
                    .write_all(format!("{TEST_PASSPHRASE}\n").as_bytes())
                    .await
                    .unwrap();
                stdin.flush().await.unwrap();
                drop(stdin);
            }

            let stderr = child.stderr.take().unwrap();
            let mut err_reader = BufReader::new(stderr);
            let mut authorize_url = None;
            let mut stderr_log = String::new();
            let deadline = Instant::now() + Duration::from_secs(15);
            loop {
                let remaining = deadline.saturating_duration_since(Instant::now());
                assert!(
                    !remaining.is_zero(),
                    "timed out waiting for login authorize URL on stderr:\n{stderr_log}"
                );
                let mut line = String::new();
                let n = tokio::time::timeout(remaining, err_reader.read_line(&mut line))
                    .await
                    .expect("read stderr line timeout")
                    .expect("read stderr line");
                if n == 0 {
                    break;
                }
                stderr_log.push_str(&line);
                let trimmed = line.trim();
                if trimmed.starts_with("https://") && trimmed.contains("/api/v1/oauth/authorize?") {
                    authorize_url = Some(trimmed.to_string());
                    break;
                }
            }

            let url = authorize_url.unwrap_or_else(|| {
                panic!("outpost-drive login did not emit authorize URL on stderr:\n{stderr_log}")
            });

            server.approve_oauth_url(&url).await;

            let mut stdout_str = String::new();
            child
                .stdout
                .take()
                .unwrap()
                .read_to_string(&mut stdout_str)
                .await
                .unwrap();
            let status = tokio::time::timeout(Duration::from_secs(15), child.wait())
                .await
                .expect("login exit timeout")
                .expect("login wait");
            assert!(
                status.success(),
                "outpost-drive login exited {status}\nstdout: {stdout_str}\nstderr: {stderr_log}"
            );

            // Secret hygiene check: passphrase must NEVER appear in stdout or stderr!
            assert!(!stdout_str.contains(TEST_PASSPHRASE));
            assert!(!stderr_log.contains(TEST_PASSPHRASE));
            assert!(!stdout_str.contains("access_token"));
            assert!(!stdout_str.contains("refresh_token"));

            serde_json::from_str(stdout_str.trim()).expect("login --json valid JSON")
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
                "timed out waiting for {} to unmount",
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

    async fn wait_for_ipc_event<F>(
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
            assert!(!remaining.is_zero(), "timed out waiting for IPC event");
            let env = tokio::time::timeout(remaining, sub.next_event())
                .await
                .expect("IPC next_event timeout")
                .expect("IPC next_event error");
            if pred(&env.event) {
                return env.event;
            }
        }
    }

    pub async fn run_all_cli_scenarios() {
        let bin = resolve_outpost_drive_binary();
        let server = LiveOutpostServer::start().await;
        let (updates_url, _mock_updates_task) = start_mock_releases_server().await;

        // Mint a second OAuth device token for simulating remote edits from another computer
        // so server conflict attribution (`last_modified_device_name`) is real end-to-end!
        let other_token = mint_other_device_token(&server, "Other Work Laptop").await;

        // Seed initial Drive folder and 3 files on the server BEFORE mounting.
        let notes_folder_id = server.create_folder_via_web("Notes").await;
        let (_alpha_id, alpha_etag) = server
            .upload_via_other_device(
                &other_token,
                Some(&notes_folder_id),
                "alpha.txt",
                b"alpha initial content from server\n",
                None,
            )
            .await;
        let (_beta_id, beta_etag) = server
            .upload_via_other_device(
                &other_token,
                Some(&notes_folder_id),
                "beta.txt",
                b"beta initial content for available offline test\n",
                None,
            )
            .await;
        let (_gamma_id, gamma_etag) = server
            .upload_via_other_device(
                &other_token,
                Some(&notes_folder_id),
                "gamma.txt",
                b"gamma initial content for bulk conflict resolve\n",
                None,
            )
            .await;

        let env = CliEnv::new("main");

        // ------------------------------------------------------------------
        // 1. Verify headless `login` fails closed without --allow-file-keystore
        // ------------------------------------------------------------------
        println!("==> [03-cli] 1/7 Verifying fail-closed keystore & live PKCE login");
        let (fail_code, _fail_out, _fail_err) = env
            .run_cli_raw(
                &bin,
                &[
                    "--json",
                    "login",
                    "--server",
                    &server.base_url,
                    "--ca-cert",
                    &server.ca_cert_path.display().to_string(),
                    "--no-browser",
                ],
                None,
            )
            .await;
        assert_ne!(
            fail_code, 0,
            "headless login without --allow-file-keystore must fail closed"
        );

        let login_json = env
            .run_live_cli_login(&bin, &server, "CLI Test Workstation")
            .await;
        assert_eq!(login_json["signed_in"], true);
        assert_eq!(login_json["user_id"], server.user_id);
        assert_eq!(login_json["keystore_backend"], "encrypted_file");
        assert!(login_json["family_id"].as_str().is_some());
        let logged_in_family_id = login_json["family_id"].as_str().unwrap().to_string();

        // ------------------------------------------------------------------
        // 2. Start live daemon, verify #1294 wiring (.trackerignore + baloofilerc),
        //    `status` (with live opt-out update notice), and `status --watch --json`
        // ------------------------------------------------------------------
        println!("==> [03-cli] 2/7 Starting live mounted daemon, checking #1294 wiring & status --watch --json");
        let mut daemon = env.spawn_daemon(&bin, &updates_url);
        env.wait_notify_ready(Duration::from_secs(15)).await;
        assert!(is_mounted_in_mountinfo(&env.mountpoint));

        // Verify #1294: virtual `.trackerignore` at mount root & Baloo exclusion in baloofilerc.
        let tracker_ignore = env.mountpoint.join(".trackerignore");
        let ti_meta = fs::metadata(&tracker_ignore).expect(".trackerignore at FUSE mount root");
        assert_eq!(ti_meta.len(), 0);
        let baloofilerc = env.xdg_config.join("baloofilerc");
        let baloo_content = fs::read_to_string(&baloofilerc).expect("baloofilerc written on mount");
        assert!(
            baloo_content.contains("Outpost Drive"),
            "baloofilerc should exclude Outpost Drive mount:\n{baloo_content}"
        );

        // Subscribe to IPC so we wait on observable online sync + update check events (zero sleep!).
        let sub_client = AsyncIpcClient::connect(&env.socket_path).await.unwrap();
        let mut ipc_sub = sub_client
            .into_subscription(SubscribeParams {
                events: vec![
                    IpcEventKind::StatusChanged,
                    IpcEventKind::ItemStatusChanged,
                    IpcEventKind::UpdateChanged,
                    IpcEventKind::ConflictsChanged,
                ],
                roots: Vec::new(),
            })
            .await
            .unwrap();

        // Wait until the initial snapshot synced AND update check populated `update_available`.
        loop {
            let st = env.run_cli_json(&bin, &["status"], None).await;
            let online = st["sync"]["online"].as_bool().unwrap_or(false);
            let update_state = st["updates"]["update"]["state"].as_str();
            let alpha_present = env.mountpoint.join("Notes/alpha.txt").is_file();
            if online && alpha_present && update_state == Some("update_available") {
                assert_eq!(st["mounted"], true);
                assert_eq!(st["account"]["signed_in"], true);
                assert_eq!(st["updates"]["update"]["latest_version"], "9.9.9");
                break;
            }
            let _ = wait_for_ipc_event(&mut ipc_sub, Duration::from_secs(15), |_| true).await;
        }

        // Also check human `status` output renders cleanly with update notice.
        let (st_code, st_human, st_err) = env.run_cli_raw(&bin, &["status"], None).await;
        assert_eq!(st_code, 0, "human status failed: {st_err}");
        assert!(st_human.contains("mounted"));
        assert!(st_human.contains("Update Outpost Drive"));
        assert!(st_human.contains("9.9.9"));

        // Exercise live `status --watch --json` streaming NDJSON over IPC subscribe.
        let mut watch_child = env
            .base_cmd(&bin)
            .args(["status", "--watch", "--json"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn status --watch --json");
        let mut watch_lines = BufReader::new(watch_child.stdout.take().unwrap()).lines();

        let line1 = tokio::time::timeout(Duration::from_secs(10), watch_lines.next_line())
            .await
            .expect("watch initial line timeout")
            .unwrap()
            .expect("watch initial line");
        let frame1: serde_json::Value = serde_json::from_str(&line1).unwrap();
        assert_eq!(frame1["event"], "initial");
        assert_eq!(frame1["mounted"], true);
        assert_eq!(frame1["sync"]["paused"], false);

        // Pause sync -> verify `status --watch --json` immediately streams a paused NDJSON update!
        let pause_json = env.run_cli_json(&bin, &["sync", "pause"], None).await;
        assert_eq!(pause_json["paused"], true);
        loop {
            let line = tokio::time::timeout(Duration::from_secs(10), watch_lines.next_line())
                .await
                .expect("watch paused line timeout")
                .unwrap()
                .expect("watch paused line");
            let frame: serde_json::Value = serde_json::from_str(&line).unwrap();
            if frame["sync"]["paused"] == true {
                assert_eq!(frame["event"], "status_changed");
                assert_eq!(frame["sync"]["state"], "paused");
                break;
            }
        }

        // Resume sync -> verify `status --watch --json` streams resumed state!
        let resume_json = env.run_cli_json(&bin, &["sync", "resume"], None).await;
        assert_eq!(resume_json["paused"], false);
        loop {
            let line = tokio::time::timeout(Duration::from_secs(10), watch_lines.next_line())
                .await
                .expect("watch resumed line timeout")
                .unwrap()
                .expect("watch resumed line");
            let frame: serde_json::Value = serde_json::from_str(&line).unwrap();
            if frame["sync"]["paused"] == false {
                break;
            }
        }

        // Terminate `status --watch --json` cleanly via SIGTERM -> exit code 0!
        if let Some(pid) = watch_child.id() {
            let _ = rustix::process::kill_process(
                rustix::process::Pid::from_raw(pid as i32).unwrap(),
                rustix::process::Signal::TERM,
            );
        }
        let watch_exit = tokio::time::timeout(Duration::from_secs(5), watch_child.wait())
            .await
            .expect("watch clean exit timeout")
            .unwrap();
        assert!(
            watch_exit.success(),
            "status --watch should exit 0 on SIGTERM"
        );

        // ------------------------------------------------------------------
        // 3. `offline`, #1297 background reconcile, `sync now [path]`, `cache`, `free-up-space`
        // ------------------------------------------------------------------
        println!("==> [03-cli] 3/7 Testing offline, sync now, cache status/limit, and unified free-up-space");

        // Read `Notes/alpha.txt` through FUSE so it enters disposable auto-cache.
        let alpha_bytes = fs::read(env.mountpoint.join("Notes/alpha.txt")).unwrap();
        assert_eq!(alpha_bytes, b"alpha initial content from server\n");

        // Mark `Notes/beta.txt` Available Offline -> verifies #1297 background download wakeup!
        let off_set = env
            .run_cli_json(&bin, &["offline", "Notes/beta.txt"], None)
            .await;
        assert_eq!(off_set["items"].as_array().unwrap().len(), 1);
        assert_eq!(off_set["items"][0]["rel_path"], "Notes/beta.txt");

        // Wait on observable IPC events until #1297's background `reconcile_available_offline`
        // finishes downloading `Notes/beta.txt` without needing manual intervention!
        loop {
            let off_list = env.run_cli_json(&bin, &["offline", "list"], None).await;
            let items = off_list["items"].as_array().unwrap();
            assert_eq!(items.len(), 1);
            if items[0]["sync_state"] == "available_offline" {
                break;
            }
            let _ = wait_for_ipc_event(&mut ipc_sub, Duration::from_secs(15), |_| true).await;
        }

        // Also mark `Notes/gamma.txt` Available Offline and immediately run `sync now Notes/gamma.txt`
        // to exercise prioritized immediate download!
        let _ = env
            .run_cli_json(&bin, &["offline", "Notes/gamma.txt"], None)
            .await;
        let sync_now_res = env
            .run_cli_json(&bin, &["sync", "now", "Notes/gamma.txt"], None)
            .await;
        assert_eq!(sync_now_res["paused"], false);
        let off_list_two = env.run_cli_json(&bin, &["offline", "list"], None).await;
        assert_eq!(off_list_two["items"].as_array().unwrap().len(), 2);
        for item in off_list_two["items"].as_array().unwrap() {
            assert_eq!(item["sync_state"], "available_offline");
        }

        // `cache status` and `cache limit`
        let cache_st = env.run_cli_json(&bin, &["cache", "status"], None).await;
        assert!(cache_st["auto_cache_bytes"].as_u64().unwrap() > 0);
        assert!(cache_st["available_offline_bytes"].as_u64().unwrap() > 0);
        assert_eq!(cache_st["offline_items_count"], 2);

        let lim_fixed = env
            .run_cli_json(&bin, &["cache", "limit", "512MiB"], None)
            .await;
        assert_eq!(lim_fixed["configured_cap"]["mode"], "fixed_bytes");
        assert_eq!(lim_fixed["configured_cap"]["bytes"], 512 * 1024 * 1024);

        let lim_pct = env
            .run_cli_json(&bin, &["cache", "limit", "15%"], None)
            .await;
        assert_eq!(lim_pct["configured_cap"]["mode"], "percent");
        assert_eq!(lim_pct["configured_cap"]["percent"], 15);

        let lim_auto = env
            .run_cli_json(&bin, &["cache", "limit", "auto"], None)
            .await;
        assert_eq!(lim_auto["configured_cap"]["percent"], 20);

        let (bad_lim_code, _, _) = env
            .run_cli_raw(&bin, &["cache", "limit", "150%"], None)
            .await;
        assert_eq!(bad_lim_code, i32::from(exit_codes::INVALID_USAGE));

        // Unified `free-up-space` with NO path clears auto-cache ONLY, preserving Available Offline!
        let free_global = env.run_cli_json(&bin, &["free-up-space"], None).await;
        assert_eq!(free_global["scope"], "global");
        assert!(free_global["freed_bytes"].as_u64().unwrap() > 0);
        assert_eq!(free_global["unmarked_offline"], 0);

        let cache_after_global = env.run_cli_json(&bin, &["cache", "status"], None).await;
        assert_eq!(cache_after_global["auto_cache_bytes"], 0);
        assert!(
            cache_after_global["available_offline_bytes"]
                .as_u64()
                .unwrap()
                > 0
        );
        assert_eq!(cache_after_global["offline_items_count"], 2);

        // Unified `free-up-space <path>` unmarks Available Offline and evicts bytes!
        let free_path = env
            .run_cli_json(
                &bin,
                &["free-up-space", "Notes/beta.txt", "Notes/gamma.txt"],
                None,
            )
            .await;
        assert_eq!(free_path["scope"], "path");
        assert_eq!(free_path["unmarked_offline"], 2);
        let cache_after_path = env.run_cli_json(&bin, &["cache", "status"], None).await;
        assert_eq!(cache_after_path["available_offline_bytes"], 0);
        assert_eq!(cache_after_path["offline_items_count"], 0);

        // Verify `free-up-space <path>` refuses with exit code 4 when Pending Changes exist!
        let _ = env.run_cli_json(&bin, &["sync", "pause"], None).await;
        fs::write(
            env.mountpoint.join("Notes/alpha.txt"),
            b"pending local edit blocking free-up-space\n",
        )
        .unwrap();
        let (blocked_code, _, blocked_err) = env
            .run_cli_raw(&bin, &["--json", "free-up-space", "Notes/alpha.txt"], None)
            .await;
        assert_eq!(
            blocked_code,
            i32::from(exit_codes::BLOCKED_BY_GUARD),
            "free-up-space with pending changes must exit 4; stderr={blocked_err}"
        );

        // Resume and sync that pending edit cleanly before testing Share Links.
        let _ = env.run_cli_json(&bin, &["sync", "resume"], None).await;
        let _ = env.run_cli_json(&bin, &["sync", "now"], None).await;
        loop {
            let st = env.run_cli_json(&bin, &["status"], None).await;
            if st["sync"]["pending_changes_count"] == 0 {
                break;
            }
            let _ = wait_for_ipc_event(&mut ipc_sub, Duration::from_secs(15), |_| true).await;
        }

        // ------------------------------------------------------------------
        // 4. `share create [--expires] [--password] [--label] [--copy]`, `list`, `revoke`
        // ------------------------------------------------------------------
        println!(
            "==> [03-cli] 4/7 Testing share create/list/revoke with safe stdin password & --copy"
        );
        let share_created = env
            .run_cli_json(
                &bin,
                &[
                    "share",
                    "create",
                    "Notes/alpha.txt",
                    "--expires",
                    "24h",
                    "--password",
                    "--label",
                    "CLI E2E Share",
                    "--copy",
                ],
                Some(&format!("{TEST_SHARE_PASSWORD}\n")),
            )
            .await;
        let share_id = share_created["share"]["id"].as_str().unwrap().to_string();
        let copyable_url = share_created["copyable_url"].as_str().unwrap().to_string();
        assert_eq!(share_created["share"]["password_protected"], true);
        assert_eq!(share_created["share"]["label"], "CLI E2E Share");
        assert!(share_created["share"]["expires_at"].as_str().is_some());
        assert_eq!(share_created["copied"], true);
        let captured_clip = fs::read_to_string(&env.clipboard_capture).unwrap();
        assert_eq!(captured_clip, copyable_url);

        let shares_list = env.run_cli_json(&bin, &["share", "list"], None).await;
        assert!(shares_list["shares"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["id"].as_str() == Some(share_id.as_str())));

        let revoked = env
            .run_cli_json(&bin, &["share", "revoke", &share_id], None)
            .await;
        assert_eq!(revoked["revoked"], true);
        let shares_after = env.run_cli_json(&bin, &["share", "list"], None).await;
        assert!(!shares_after["shares"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["id"].as_str() == Some(share_id.as_str())));

        // ------------------------------------------------------------------
        // 5. `conflicts list`, `show`, `open --mine|--server`, `resolve` (single & `--all`)
        // ------------------------------------------------------------------
        println!(
            "==> [03-cli] 5/7 Testing conflicts list/show/open/resolve (single and --all bulk)"
        );

        // Pause sync, edit 3 files locally via FUSE AND concurrently edit them on the server
        // from "Other Work Laptop" so replay produces 3 genuine 412 version conflicts!
        let _ = env.run_cli_json(&bin, &["sync", "pause"], None).await;

        // Fetch alpha's latest etag (since we edited it above) before remote edit.
        let alpha_latest_etag =
            fetch_item_write_etag(&server, &other_token, "Notes/alpha.txt").await;
        let _ = alpha_etag;

        fs::write(
            env.mountpoint.join("Notes/alpha.txt"),
            b"local conflict version of alpha\n",
        )
        .unwrap();
        fs::write(
            env.mountpoint.join("Notes/beta.txt"),
            b"local conflict version of beta\n",
        )
        .unwrap();
        fs::write(
            env.mountpoint.join("Notes/gamma.txt"),
            b"local conflict version of gamma\n",
        )
        .unwrap();

        let _ = server
            .upload_via_other_device(
                &other_token,
                Some(&notes_folder_id),
                "alpha.txt",
                b"server conflict version of alpha from Other Work Laptop\n",
                alpha_latest_etag.as_deref(),
            )
            .await;
        let _ = server
            .upload_via_other_device(
                &other_token,
                Some(&notes_folder_id),
                "beta.txt",
                b"server conflict version of beta from Other Work Laptop\n",
                beta_etag.as_deref(),
            )
            .await;
        let _ = server
            .upload_via_other_device(
                &other_token,
                Some(&notes_folder_id),
                "gamma.txt",
                b"server conflict version of gamma from Other Work Laptop\n",
                gamma_etag.as_deref(),
            )
            .await;

        let _ = env.run_cli_json(&bin, &["sync", "resume"], None).await;
        let _ = env.run_cli_json(&bin, &["sync", "now"], None).await;

        let conflicts_list = loop {
            let list = env.run_cli_json(&bin, &["conflicts", "list"], None).await;
            if list["conflicts"].as_array().unwrap().len() == 3 {
                break list;
            }
            let _ = wait_for_ipc_event(&mut ipc_sub, Duration::from_secs(15), |_| true).await;
        };

        let first_conflict_id = conflicts_list["conflicts"][0]["id"]
            .as_str()
            .unwrap()
            .to_string();

        let shown = env
            .run_cli_json(&bin, &["conflicts", "show", &first_conflict_id], None)
            .await;
        assert_eq!(shown["id"], first_conflict_id);
        assert_eq!(shown["reason"], "version_conflict");
        assert_eq!(shown["server_device_name"], "Other Work Laptop");
        assert!(shown["local_abs_path"].as_str().is_some());
        assert!(shown["server_copy_abs_path"].as_str().is_some());

        // `conflicts show` on missing ID -> predictable exit code 6 (NOT_FOUND).
        let (nf_code, _, _) = env
            .run_cli_raw(&bin, &["conflicts", "show", "cnf_does_not_exist"], None)
            .await;
        assert_eq!(nf_code, i32::from(exit_codes::NOT_FOUND));

        // `conflicts open <id> --mine` and `--server`
        let open_mine = env
            .run_cli_json(
                &bin,
                &["conflicts", "open", &first_conflict_id, "--mine"],
                None,
            )
            .await;
        assert_eq!(open_mine["side"], "mine");
        assert_eq!(open_mine["opened"], true);

        let open_server = env
            .run_cli_json(
                &bin,
                &["conflicts", "open", &first_conflict_id, "--server"],
                None,
            )
            .await;
        assert_eq!(open_server["side"], "server");
        assert_eq!(open_server["opened"], true);
        let opened_lines = fs::read_to_string(&env.opener_capture).unwrap();
        assert!(opened_lines.contains(open_mine["path"].as_str().unwrap()));
        assert!(opened_lines.contains(open_server["path"].as_str().unwrap()));

        // Single resolve (`--keep-mine`), single resolve (`--keep-server`), then bulk resolve (`--all --keep-both`)!
        let res_one = env
            .run_cli_json(
                &bin,
                &["conflicts", "resolve", &first_conflict_id, "--keep-mine"],
                None,
            )
            .await;
        assert_eq!(res_one["resolved_count"], 1);
        assert!(res_one["failed"].as_array().unwrap().is_empty());

        let remaining = env.run_cli_json(&bin, &["conflicts", "list"], None).await;
        assert_eq!(remaining["conflicts"].as_array().unwrap().len(), 2);
        let second_conflict_id = remaining["conflicts"][0]["id"]
            .as_str()
            .unwrap()
            .to_string();

        let res_server = env
            .run_cli_json(
                &bin,
                &["conflicts", "resolve", &second_conflict_id, "--keep-server"],
                None,
            )
            .await;
        assert_eq!(res_server["resolved_count"], 1);
        assert!(res_server["failed"].as_array().unwrap().is_empty());

        let remaining_one = env.run_cli_json(&bin, &["conflicts", "list"], None).await;
        assert_eq!(remaining_one["conflicts"].as_array().unwrap().len(), 1);

        // Bulk resolve (`--all --keep-both`)
        let res_all = env
            .run_cli_json(
                &bin,
                &["conflicts", "resolve", "--all", "--keep-both"],
                None,
            )
            .await;
        assert_eq!(res_all["resolved_count"], 1);
        assert!(res_all["failed"].as_array().unwrap().is_empty());

        let after_bulk = env.run_cli_json(&bin, &["conflicts", "list"], None).await;
        assert_eq!(after_bulk["conflicts"].as_array().unwrap().len(), 0);

        // Verify login refuses to overwrite an active signed-in account without logout (Finding #2).
        let (relogin_code, _, relogin_err) = env
            .run_cli_raw(
                &bin,
                &[
                    "--json",
                    "login",
                    "--server",
                    &server.base_url,
                    "--ca-cert",
                    &server.ca_cert_path.display().to_string(),
                    "--no-browser",
                    "--allow-file-keystore",
                ],
                None,
            )
            .await;
        assert_eq!(
            relogin_code,
            i32::from(exit_codes::BLOCKED_BY_GUARD),
            "login while signed in must refuse with exit code 4; stderr={relogin_err}"
        );

        // ------------------------------------------------------------------
        // 6. `logout` unsaved-work guard + export-dir validation + default `--export-unsaved`
        //    + unmount + token revoke
        // ------------------------------------------------------------------
        println!("==> [03-cli] 6/8 Testing logout pending-changes guard, export validation, --export-unsaved, unmount & token revocation");
        let _ = env.run_cli_json(&bin, &["sync", "pause"], None).await;
        fs::write(
            env.mountpoint.join("Notes/unsaved-flight-draft.md"),
            b"important offline draft saved on airplane\n",
        )
        .unwrap();
        // `.git/` never syncs, so sign-out would delete the only copy.
        fs::create_dir(env.mountpoint.join("Notes/.git")).unwrap();
        fs::write(
            env.mountpoint.join("Notes/.git/HEAD"),
            b"ref: refs/heads/main\n",
        )
        .unwrap();

        // Wait until status reports Pending Changes >= 1.
        let st_before_logout = env.run_cli_json(&bin, &["status"], None).await;
        assert!(
            st_before_logout["sync"]["pending_changes_count"]
                .as_u64()
                .unwrap()
                >= 1
        );

        // Plain non-interactive `logout` MUST block with exit code 4!
        let (logout_block_code, _, logout_block_err) =
            env.run_cli_raw(&bin, &["--json", "logout"], None).await;
        assert_eq!(
            logout_block_code,
            i32::from(exit_codes::BLOCKED_BY_GUARD),
            "logout with Pending Changes must block with exit code 4; stderr={logout_block_err}"
        );
        assert!(
            logout_block_err.contains(".git folder"),
            "blocked logout must mention the local-only .git folder; stderr={logout_block_err}"
        );
        assert!(is_mounted_in_mountinfo(&env.mountpoint));

        // `--export-unsaved` pointing inside the mountpoint MUST be rejected (Finding #5)!
        let bad_backup = env.mountpoint.join("inside-mount-backup");
        let (bad_exp_code, _, _) = env
            .run_cli_raw(
                &bin,
                &[
                    "--json",
                    "logout",
                    "--export-unsaved",
                    &bad_backup.display().to_string(),
                ],
                None,
            )
            .await;
        assert_eq!(bad_exp_code, i32::from(exit_codes::INVALID_USAGE));
        assert!(is_mounted_in_mountinfo(&env.mountpoint));

        // Bare `logout --export-unsaved` defaults to ~/Outpost Drive (Unsaved Backup),
        // unmounts, exports, revokes token, wipes, and reports discarded == 0!
        let default_backup_dir = env.home.join("Outpost Drive (Unsaved Backup)");
        let logout_export = env
            .run_cli_json(&bin, &["logout", "--export-unsaved"], None)
            .await;
        assert_eq!(logout_export["signed_out"], true);
        assert_eq!(logout_export["unmounted"], true);
        assert_eq!(logout_export["token_revoked"], true);
        assert_eq!(logout_export["discarded_pending_changes"], 0);
        assert_eq!(logout_export["discarded_conflicts"], 0);
        assert!(logout_export["exported_files"].as_u64().unwrap() >= 1);

        let exported_draft = fs::read(default_backup_dir.join("Notes/unsaved-flight-draft.md"))
            .expect("exported unsaved draft exists in ~/Outpost Drive (Unsaved Backup)");
        assert_eq!(
            exported_draft,
            b"important offline draft saved on airplane\n"
        );
        assert_eq!(
            fs::read(default_backup_dir.join("Notes/.git/HEAD"))
                .expect("exported .git folder exists in ~/Outpost Drive (Unsaved Backup)"),
            b"ref: refs/heads/main\n"
        );
        let draft_mode = fs::metadata(default_backup_dir.join("Notes/unsaved-flight-draft.md"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(draft_mode, 0o600);

        wait_for_unmount_in_mountinfo(&env.mountpoint, Duration::from_secs(10));

        // Self-initiated logout must revoke cleanly with NO ghost "Locked" row in /api/v1/me/devices!
        let devices = server.list_devices().await;
        let has_logged_out_device = devices["items"]
            .as_array()
            .unwrap_or(&Vec::new())
            .iter()
            .any(|d| d["id"].as_str() == Some(logged_in_family_id.as_str()));
        assert!(
            !has_logged_out_device,
            "self-initiated logout must revoke family {logged_in_family_id} without leaving a Locked row: {devices}"
        );

        let st_signed_out = env.run_cli_json(&bin, &["status"], None).await;
        assert_eq!(st_signed_out["mounted"], false);
        assert_eq!(st_signed_out["account"]["signed_in"], false);
        assert_eq!(st_signed_out["sync"]["state"], "signed_out");

        // Verify `status --watch --json` exits 3 (DAEMON_UNREACHABLE) when daemon shuts down!
        let mut watch_disc = env
            .base_cmd(&bin)
            .args(["status", "--watch", "--json"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn status --watch for disconnect test");
        let mut wd_lines = BufReader::new(watch_disc.stdout.take().unwrap()).lines();
        let _init = tokio::time::timeout(Duration::from_secs(10), wd_lines.next_line())
            .await
            .unwrap()
            .unwrap()
            .unwrap();

        stop_daemon(&mut daemon).await;

        let wd_status = tokio::time::timeout(Duration::from_secs(10), watch_disc.wait())
            .await
            .expect("watch disconnect exit timeout")
            .unwrap();
        assert_eq!(
            wd_status.code(),
            Some(i32::from(exit_codes::DAEMON_UNREACHABLE)),
            "status --watch must exit 3 when daemon disconnects"
        );

        // ------------------------------------------------------------------
        // 7. `logout --discard` path + offline logout without daemon
        // ------------------------------------------------------------------
        println!(
            "==> [03-cli] 7/8 Testing logout --discard path and offline logout without daemon"
        );
        let env2 = CliEnv::new("discard");
        let login2 = env2
            .run_live_cli_login(&bin, &server, "CLI Discard Laptop")
            .await;
        assert_eq!(login2["signed_in"], true);

        let mut daemon2 = env2.spawn_daemon(&bin, &updates_url);
        env2.wait_notify_ready(Duration::from_secs(15)).await;

        let _ = env2.run_cli_json(&bin, &["sync", "pause"], None).await;
        fs::write(
            env2.mountpoint.join("discard-me.txt"),
            b"discardable scratch\n",
        )
        .unwrap();

        let logout_discard = env2
            .run_cli_json(&bin, &["logout", "--discard"], None)
            .await;
        assert_eq!(logout_discard["signed_out"], true);
        assert_eq!(logout_discard["unmounted"], true);
        assert_eq!(logout_discard["token_revoked"], true);
        assert!(logout_discard["exported_dir"].is_null());
        assert!(
            logout_discard["discarded_pending_changes"]
                .as_u64()
                .unwrap()
                >= 1
        );

        wait_for_unmount_in_mountinfo(&env2.mountpoint, Duration::from_secs(10));
        stop_daemon(&mut daemon2).await;

        // Offline logout (daemon NOT running): login -> immediately logout with --passphrase-stdin.
        let login_off = env2
            .run_live_cli_login(&bin, &server, "CLI Offline Logout Laptop")
            .await;
        assert_eq!(login_off["signed_in"], true);
        let offline_logout = env2
            .run_cli_json(
                &bin,
                &["logout", "--passphrase-stdin"],
                Some(&format!("{TEST_PASSPHRASE}\n")),
            )
            .await;
        assert_eq!(offline_logout["signed_out"], true);
        assert_eq!(offline_logout["token_revoked"], true);

        // ------------------------------------------------------------------
        // 8. Locked-account logout through daemon & cross-user login protection
        // ------------------------------------------------------------------
        println!(
            "==> [03-cli] 8/8 Testing locked-account daemon logout and cross-user login guard"
        );
        let env3 = CliEnv::new("locked");
        let login3 = env3
            .run_live_cli_login(&bin, &server, "CLI Locked Laptop")
            .await;
        assert_eq!(login3["signed_in"], true);

        // Seed a locked durable state with one unsaved Pending Change and start daemon.
        {
            let roots3 = outpost_drive_core::storage::StorageRoots::from_xdg_dirs(
                &env3.xdg_cache,
                &env3.xdg_data,
            );
            let key3 = outpost_drive_core::config::AccountKey::new(
                InstanceUrl::parse(&server.base_url).unwrap(),
                &server.user_id,
            )
            .unwrap();
            let st3 = outpost_drive_core::storage::AccountStorage::open(&roots3, &key3).unwrap();
            let staged = st3.paths().staged_file_path("locked_pch.bin").unwrap();
            fs::write(&staged, b"locked unsaved draft").unwrap();
            st3.upsert_pending_change(&outpost_drive_core::storage::PendingChangeRecord {
                id: "locked_pch".to_string(),
                op: "edit".to_string(),
                payload_path: Some("staged/locked_pch.bin".to_string()),
                local_path: Some("Notes/locked-draft.md".to_string()),
                state: "queued".to_string(),
                ..Default::default()
            })
            .unwrap();
            st3.mark_locked(Some("password_changed")).unwrap();
        }

        // Another user attempting to sign in without matching `--user-id` MUST be blocked
        // from unlocking User A's locked unsaved work (Findings #1 & #2)!
        let (cross_user_code, _, _) = env3
            .run_cli_raw(
                &bin,
                &[
                    "--json",
                    "login",
                    "--server",
                    &server.base_url,
                    "--ca-cert",
                    &server.ca_cert_path.display().to_string(),
                    "--no-browser",
                    "--allow-file-keystore",
                    "--user-id",
                    "usr_other_user",
                ],
                None,
            )
            .await;
        assert_eq!(cross_user_code, i32::from(exit_codes::BLOCKED_BY_GUARD));

        // Start daemon on the locked account and verify `logout --export-unsaved` works
        // cleanly through the running daemon (Finding #10)!
        let mut daemon3 = env3.spawn_daemon(&bin, &updates_url);
        env3.wait_notify_ready(Duration::from_secs(15)).await;

        let locked_st = env3.run_cli_json(&bin, &["status"], None).await;
        assert_eq!(locked_st["account"]["locked"], true);
        assert_eq!(locked_st["mounted"], false);

        let locked_backup = env3._tmp.path().join("locked-backup");
        let locked_logout = env3
            .run_cli_json(
                &bin,
                &[
                    "logout",
                    "--export-unsaved",
                    &locked_backup.display().to_string(),
                ],
                None,
            )
            .await;
        assert_eq!(locked_logout["signed_out"], true);
        assert_eq!(locked_logout["exported_files"], 1);
        assert_eq!(
            fs::read(locked_backup.join("Notes/locked-draft.md")).unwrap(),
            b"locked unsaved draft"
        );
        stop_daemon(&mut daemon3).await;

        println!("==> [03-cli] ALL 8 live CLI verb scenarios PASSED!");
    }

    async fn stop_daemon(daemon: &mut Child) {
        if let Some(pid) = daemon.id() {
            let _ = rustix::process::kill_process(
                rustix::process::Pid::from_raw(pid as i32).unwrap(),
                rustix::process::Signal::TERM,
            );
        }
        let status = tokio::time::timeout(Duration::from_secs(15), daemon.wait())
            .await
            .expect("daemon SIGTERM exit timeout")
            .expect("daemon wait");
        assert!(status.success(), "daemon failed to exit cleanly: {status}");
    }

    async fn mint_other_device_token(server: &LiveOutpostServer, device_name: &str) -> String {
        use outpost_drive_core::auth::{BrowserOpener, LoginMode, LoginOptions, PendingLogin};
        struct NeverOpen;
        impl BrowserOpener for NeverOpen {
            fn open_url(&self, _url: &str) -> outpost_drive_core::Result<()> {
                panic!("never open browser");
            }
        }
        let instance_url = InstanceUrl::parse(&server.base_url).unwrap();
        let client = DriveHttpClient::new(
            DriveClientConfig::new(instance_url)
                .with_ca_cert(&server.ca_cert_path)
                .with_device(DeviceMetadata::current(device_name, "0.1.0")),
        )
        .unwrap();
        let mut buf = Vec::new();
        let pending = PendingLogin::start(
            client,
            LoginOptions {
                mode: LoginMode::NoBrowser,
                ..LoginOptions::default()
            },
            &NeverOpen,
            &mut buf,
        )
        .await
        .unwrap();
        let url = pending.authorization_url().to_string();
        let approve_fut = server.approve_oauth_url(&url);
        let exchange_fut = pending.wait_and_exchange(Duration::from_secs(15));
        let ((), tok) = tokio::join!(approve_fut, exchange_fut);
        tok.unwrap().access_token.expose_secret().to_string()
    }

    async fn fetch_item_write_etag(
        server: &LiveOutpostServer,
        token: &str,
        rel_path: &str,
    ) -> Option<String> {
        let instance_url = InstanceUrl::parse(&server.base_url).unwrap();
        let client = DriveHttpClient::new(
            DriveClientConfig::new(instance_url).with_ca_cert(&server.ca_cert_path),
        )
        .unwrap();
        let page = client
            .list_drive_items_recursive(token, None, Some(500), true)
            .await
            .unwrap();
        page.items
            .into_iter()
            .find(|i| i.path.trim_start_matches('/') == rel_path)
            .and_then(|i| i.write_etag)
    }

    fn resolve_outpost_binary() -> PathBuf {
        let raw = std::env::var("OUTPOST_BIN").expect("OUTPOST_BIN must be set by 03-cli.sh");
        let p = PathBuf::from(raw);
        assert!(p.is_file(), "OUTPOST_BIN missing: {}", p.display());
        p
    }

    fn resolve_outpost_drive_binary() -> PathBuf {
        let exe = std::env::current_exe().unwrap();
        let dir = exe.parent().unwrap();
        let candidate = dir.join("outpost-drive");
        assert!(
            candidate.is_file(),
            "outpost-drive binary not found next to harness at {}",
            candidate.display()
        );
        candidate
    }

    fn allocate_loopback_port() -> u16 {
        let listener = StdTcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap().port()
    }

    fn write_test_pki(dir: &Path) -> (PathBuf, PathBuf, PathBuf) {
        let mut ca_params = CertificateParams::new(Vec::<String>::new()).unwrap();
        ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        ca_params
            .distinguished_name
            .push(DnType::CommonName, "Outpost CLI Test CA");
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
            .map_err(|e| format!("failed to spawn outpost: {e}"))?;
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        tokio::spawn(async move {
            let mut r = BufReader::new(stderr).lines();
            while let Ok(Some(_)) = r.next_line().await {}
        });

        let mut lines = BufReader::new(stdout).lines();
        let deadline = Instant::now() + Duration::from_secs(20);
        let mut logs = String::new();
        loop {
            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                let _ = child.start_kill();
                return Err(format!("timeout waiting for outpost TLS:\n{logs}"));
            }
            match tokio::time::timeout(rem, lines.next_line()).await {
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
                Ok(Ok(None)) => return Err(format!("outpost exited early:\n{logs}")),
                Ok(Err(e)) => return Err(format!("stdout read error: {e}")),
                Err(_) => {
                    let _ = child.start_kill();
                    return Err(format!("timeout waiting for outpost TLS:\n{logs}"));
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
        panic!("missing outpost_session Set-Cookie");
    }
}

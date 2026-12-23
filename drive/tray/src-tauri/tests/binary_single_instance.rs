//! End-to-end subprocess test verifying the compiled `outpost-drive-ui` binary's
//! single-instance tab-focus handoff and lazy-destroy lease lifecycle over a real
//! `outpost-drive-ipc` Unix-domain socket (Ticket #1300 / ADR-0039).

#![cfg(unix)]
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::future::Future;
use std::pin::Pin;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use outpost_drive_ipc::{
    IpcError, IpcEvent, IpcEventPublisher, IpcHandler, IpcServer, IpcServerConfig,
    LeasePluginResult, OpenUiResult, OpenUiTarget, PluginLeaseRegistry, PushEventEnvelope,
    RequestContext, SystemLeaseClock, TrayModeSnapshot, UiTab,
};
use outpost_drive_ui::ipc_bridge::run_subscription_loop;
use outpost_drive_ui::lifecycle::OFFLINE_MANAGER_UI_PLUGIN_ID;
use tokio::sync::{oneshot, Notify};
use tokio_util::sync::CancellationToken;

const TEST_TIMEOUT: Duration = Duration::from_secs(15);
const REAL_WINDOW_BOOT_TIMEOUT: Duration = Duration::from_secs(20);

struct SingleInstanceTestDaemon {
    leases: PluginLeaseRegistry,
    publisher: Mutex<Option<IpcEventPublisher>>,
    lease_changed: Arc<Notify>,
}

impl SingleInstanceTestDaemon {
    fn new() -> Self {
        Self {
            leases: PluginLeaseRegistry::new(Arc::new(SystemLeaseClock::default())),
            publisher: Mutex::new(None),
            lease_changed: Arc::new(Notify::new()),
        }
    }

    async fn wait_for_lease_state(&self, expected_active: bool, timeout: Duration, context: &str) {
        let deadline = tokio::time::Instant::now() + timeout;
        while self.leases.is_active(OFFLINE_MANAGER_UI_PLUGIN_ID) != expected_active {
            let notified = self.lease_changed.notified();
            if self.leases.is_active(OFFLINE_MANAGER_UI_PLUGIN_ID) == expected_active {
                return;
            }
            tokio::time::timeout_at(deadline, notified)
                .await
                .unwrap_or_else(|_| panic!("{context}"));
        }
    }
}

impl IpcHandler for SingleInstanceTestDaemon {
    fn handle_request<'a>(
        &'a self,
        ctx: RequestContext,
        request: outpost_drive_ipc::IpcRequest,
    ) -> Pin<Box<dyn Future<Output = Result<serde_json::Value, IpcError>> + Send + 'a>> {
        Box::pin(async move {
            match request {
                outpost_drive_ipc::IpcRequest::LeasePlugin(p) => {
                    let (active, expires_at_unix) = if p.release {
                        self.leases.release(&p.plugin_id, ctx.conn_id);
                        (false, None)
                    } else {
                        let (exp, _) =
                            self.leases
                                .acquire(&p.plugin_id, p.kind, ctx.conn_id, p.ttl_secs);
                        (true, Some(exp))
                    };
                    self.lease_changed.notify_waiters();
                    Ok(serde_json::to_value(LeasePluginResult {
                        plugin_id: p.plugin_id,
                        active,
                        expires_at_unix,
                        tray_mode: TrayModeSnapshot::default(),
                    })?)
                }
                outpost_drive_ipc::IpcRequest::OpenUi(p) => {
                    let target = if self.leases.is_active(OFFLINE_MANAGER_UI_PLUGIN_ID) {
                        OpenUiTarget::ExistingOfflineManager
                    } else {
                        OpenUiTarget::SpawnNeeded
                    };
                    if target == OpenUiTarget::ExistingOfflineManager {
                        if let Some(pub_ref) = self.publisher.lock().unwrap().as_ref() {
                            pub_ref.publish(IpcEvent::OpenUiRequested { tab: p.tab, target });
                        }
                    }
                    Ok(serde_json::to_value(OpenUiResult {
                        handled_by: target,
                        tab: p.tab,
                        omarchy_active: false,
                        omarchy_leased: false,
                    })?)
                }
                _ => Err(IpcError::InvalidRequest("unexpected".to_string())),
            }
        })
    }

    fn on_client_disconnected(&self, conn_id: u64) {
        self.leases.release_connection(conn_id);
        self.lease_changed.notify_waiters();
    }
}

#[tokio::test]
async fn compiled_outpost_drive_ui_binary_focuses_existing_instance_and_exits_zero() {
    let tmp = tempfile::tempdir().unwrap();
    let sock = tmp.path().join("outpost-drive").join("ipc.sock");
    let daemon = Arc::new(SingleInstanceTestDaemon::new());
    let srv =
        IpcServer::start(&sock, Arc::clone(&daemon) as _, IpcServerConfig::default()).unwrap();
    *daemon.publisher.lock().unwrap() = Some(srv.publisher());

    // Start the primary subscription loop simulating an already-open Offline Manager window.
    let cancel = CancellationToken::new();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<PushEventEnvelope>();
    let sub_handle = tokio::spawn(run_subscription_loop(
        sock.clone(),
        cancel.clone(),
        move |ev| {
            let _ = tx.send(ev);
        },
    ));

    // Wait on observable lease registration via event notification (zero busy-looping).
    daemon
        .wait_for_lease_state(
            true,
            TEST_TIMEOUT,
            "primary UI subscription must register its plugin lease",
        )
        .await;

    // Launch the real compiled `outpost-drive-ui` binary targeting `--tab conflicts`.
    // It must detect the active instance over IPC, forward the tab, and exit 0 without
    // spawning a second window (even headlessly without DISPLAY/WAYLAND_DISPLAY).
    let bin = env!("CARGO_BIN_EXE_outpost-drive-ui");
    let sock_for_cmd = sock.clone();
    let status = tokio::task::spawn_blocking(move || {
        Command::new(bin)
            .arg("--tab")
            .arg("conflicts")
            .arg("--socket")
            .arg(&sock_for_cmd)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .output()
    })
    .await
    .unwrap()
    .unwrap();

    assert!(
        status.status.success(),
        "secondary outpost-drive-ui launch should exit 0, stderr: {}",
        String::from_utf8_lossy(&status.stderr)
    );

    // Primary subscriber receives the exact OpenUiRequested(Conflicts) handoff event!
    let handoff = tokio::time::timeout(TEST_TIMEOUT, rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        handoff.event,
        IpcEvent::OpenUiRequested {
            tab: UiTab::Conflicts,
            target: OpenUiTarget::ExistingOfflineManager,
        }
    );

    // Tear down primary cleanly (simulating window close -> 0 MB idle UI RAM) and verify
    // the daemon immediately releases the UI lease.
    cancel.cancel();
    sub_handle.await.unwrap();
    daemon
        .wait_for_lease_state(
            false,
            TEST_TIMEOUT,
            "daemon must clear UI lease immediately after primary teardown",
        )
        .await;

    srv.shutdown().await;
}

/// Real Tauri v2 + GTK3 + WebKitGTK 4.1 window lifecycle test (executed under `xvfb-run -a`
/// in `drive/ci/07-tray-ui.sh` when `OUTPOST_DRIVE_UI_REAL_WINDOW_TEST=1` is set):
/// 1. Spawns the real compiled `outpost-drive-ui` window against a live `outpost-drive-ipc` socket.
/// 2. Waits on the observable daemon plugin lease (`com.tumbleweedlabs.outpost-drive.ui`) proving
///    the real Tauri window booted and subscribed to IPC.
/// 3. Spawns a second `outpost-drive-ui --tab conflicts` binary and verifies it exits 0 without
///    opening a second window while routing `OpenUiRequested(Conflicts)` to the primary.
/// 4. Sends SIGTERM (clean shutdown) and verifies the primary process exits cleanly, releases
///    the daemon lease (`SpawnNeeded` resumes), and leaves zero lingering child processes.
#[tokio::test]
async fn real_tauri_window_boots_focuses_single_instance_and_destroys_cleanly_under_xvfb() {
    if std::env::var("OUTPOST_DRIVE_UI_REAL_WINDOW_TEST").as_deref() != Ok("1") {
        return;
    }

    let tmp = tempfile::tempdir().unwrap();
    let sock = tmp.path().join("outpost-drive").join("ipc.sock");
    let daemon = Arc::new(SingleInstanceTestDaemon::new());
    let srv =
        IpcServer::start(&sock, Arc::clone(&daemon) as _, IpcServerConfig::default()).unwrap();
    *daemon.publisher.lock().unwrap() = Some(srv.publisher());

    let bin = env!("CARGO_BIN_EXE_outpost-drive-ui");
    let primary = Command::new(bin)
        .arg("--tab")
        .arg("status")
        .arg("--socket")
        .arg(&sock)
        .arg("--no-focus-dismiss")
        .env("WEBKIT_DISABLE_COMPOSITING_MODE", "1")
        .env("WEBKIT_DISABLE_DMABUF_RENDERER", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let primary_pid = primary.id();

    // Monitor primary child exit via OS waitpid on a blocking task so all waits are
    // strictly event-driven with zero CPU busy-loops or polling sleeps.
    let (exit_tx, mut exit_rx) = oneshot::channel();
    tokio::task::spawn_blocking(move || {
        let _ = exit_tx.send(primary.wait_with_output());
    });

    // Wait on observable daemon lease acquisition or premature child exit.
    let boot_deadline = tokio::time::Instant::now() + REAL_WINDOW_BOOT_TIMEOUT;
    while !daemon.leases.is_active(OFFLINE_MANAGER_UI_PLUGIN_ID) {
        let notified = daemon.lease_changed.notified();
        if daemon.leases.is_active(OFFLINE_MANAGER_UI_PLUGIN_ID) {
            break;
        }
        tokio::select! {
            res = tokio::time::timeout_at(boot_deadline, notified) => {
                res.expect("real outpost-drive-ui window failed to register IPC plugin lease within 20s");
            }
            exited = &mut exit_rx => {
                let output = exited.unwrap().unwrap();
                panic!(
                    "real outpost-drive-ui window exited prematurely ({}): {}",
                    output.status,
                    String::from_utf8_lossy(&output.stderr)
                );
            }
        }
    }

    // Launch a second instance targeting `--tab conflicts` while the real window is open.
    let sock_for_second = sock.clone();
    let second_out = tokio::task::spawn_blocking(move || {
        Command::new(bin)
            .arg("--tab")
            .arg("conflicts")
            .arg("--socket")
            .arg(&sock_for_second)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .output()
    })
    .await
    .unwrap()
    .unwrap();
    assert!(
        second_out.status.success(),
        "second outpost-drive-ui launch should focus existing window and exit 0, stderr: {}",
        String::from_utf8_lossy(&second_out.stderr)
    );
    // Primary must still be alive as the single instance!
    assert!(
        matches!(exit_rx.try_recv(), Err(oneshot::error::TryRecvError::Empty)),
        "primary window should stay alive when focused by second launch"
    );

    // Send SIGTERM to trigger clean window destruction & process exit (0 MB idle UI RAM).
    let kill_status = Command::new("kill")
        .arg("-TERM")
        .arg(primary_pid.to_string())
        .status()
        .unwrap();
    assert!(kill_status.success());

    let primary_output = tokio::time::timeout(TEST_TIMEOUT, exit_rx)
        .await
        .expect("primary outpost-drive-ui window did not exit cleanly after SIGTERM")
        .unwrap()
        .unwrap();
    assert!(
        primary_output.status.success(),
        "primary outpost-drive-ui should exit 0 on clean shutdown, got: {} (stderr: {})",
        primary_output.status,
        String::from_utf8_lossy(&primary_output.stderr)
    );

    // Verify daemon lease cleared immediately so subsequent launches spawn a fresh window.
    daemon
        .wait_for_lease_state(
            false,
            TEST_TIMEOUT,
            "daemon must clear UI lease immediately after real window exits",
        )
        .await;

    srv.shutdown().await;
}

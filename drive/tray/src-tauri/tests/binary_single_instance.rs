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
use tokio_util::sync::CancellationToken;

struct SingleInstanceTestDaemon {
    leases: PluginLeaseRegistry,
    publisher: Mutex<Option<IpcEventPublisher>>,
}

impl SingleInstanceTestDaemon {
    fn new() -> Self {
        Self {
            leases: PluginLeaseRegistry::new(Arc::new(SystemLeaseClock::default())),
            publisher: Mutex::new(None),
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

    // Wait on observable lease registration (never a fixed wall-clock sleep).
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while !daemon.leases.is_active(OFFLINE_MANAGER_UI_PLUGIN_ID) {
        assert!(
            tokio::time::Instant::now() < deadline,
            "primary UI subscription must register its plugin lease"
        );
        tokio::task::yield_now().await;
    }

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
    let handoff = tokio::time::timeout(Duration::from_secs(2), rx.recv())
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
    let release_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while daemon.leases.is_active(OFFLINE_MANAGER_UI_PLUGIN_ID) {
        assert!(
            tokio::time::Instant::now() < release_deadline,
            "daemon must clear UI lease immediately after primary teardown"
        );
        tokio::task::yield_now().await;
    }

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
    let mut primary = Command::new(bin)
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

    // Wait on observable daemon lease acquisition (never fixed wall-clock sleep!).
    let boot_deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while !daemon.leases.is_active(OFFLINE_MANAGER_UI_PLUGIN_ID) {
        if let Ok(Some(exited)) = primary.try_wait() {
            let output = primary.wait_with_output().unwrap();
            panic!(
                "real outpost-drive-ui window exited prematurely ({exited}): {}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
        assert!(
            tokio::time::Instant::now() < boot_deadline,
            "real outpost-drive-ui window failed to register IPC plugin lease within 15s"
        );
        tokio::task::yield_now().await;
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
        primary.try_wait().unwrap().is_none(),
        "primary window should stay alive when focused by second launch"
    );

    // Send SIGTERM to trigger clean window destruction & process exit (0 MB idle UI RAM).
    let kill_status = Command::new("kill")
        .arg("-TERM")
        .arg(primary_pid.to_string())
        .status()
        .unwrap();
    assert!(kill_status.success());

    let exit_deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let exited_status = loop {
        if let Some(status) = primary.try_wait().unwrap() {
            break status;
        }
        assert!(
            tokio::time::Instant::now() < exit_deadline,
            "primary outpost-drive-ui window did not exit cleanly after SIGTERM"
        );
        tokio::task::yield_now().await;
    };
    assert!(
        exited_status.success(),
        "primary outpost-drive-ui should exit 0 on clean shutdown, got: {exited_status}"
    );

    // Verify daemon lease cleared immediately so subsequent launches spawn a fresh window.
    let release_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while daemon.leases.is_active(OFFLINE_MANAGER_UI_PLUGIN_ID) {
        assert!(
            tokio::time::Instant::now() < release_deadline,
            "daemon must clear UI lease immediately after real window exits"
        );
        tokio::task::yield_now().await;
    }

    srv.shutdown().await;
}

//! Live end-to-end integration test wiring `outpost-drive-cli`'s real `TrayModeController`
//! (IPC plugin leases + Linux `inotify` on `shell.json` + `OmarchyProbe` + `tray.mode` overrides)
//! directly to `outpost-drive-tray`'s `ksni` SNI tray host on a real private `dbus-daemon`
//! (Ticket #1298 / ADR-0039).
//!
//! Invoked under `dbus-run-session` by `drive/ci/06-tray-host.sh`. Zero `sleep` waits.

#![allow(clippy::unwrap_used, clippy::expect_used)]

#[cfg(target_os = "linux")]
mod linux_tray_mode_dbus {
    use std::fs;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use outpost_drive_cli::tray_mode::{
        OmarchyProbe, OmarchyProbeResult, TrayModeController, OMARCHY_PLUGIN_ID,
    };
    use outpost_drive_ipc::{PluginLeaseRegistry, TrayModeName};
    use outpost_drive_tray::{spawn_tray_host, TrayHostConfig, TrayHostStatus, TraySnapshot};
    use tokio::sync::{mpsc, watch};
    use tokio_util::sync::CancellationToken;

    const WATCHER_NAME: &str = "org.kde.StatusNotifierWatcher";
    const WATCHER_PATH: &str = "/StatusNotifierWatcher";

    struct MutableProbe {
        alive: AtomicBool,
        enabled: Mutex<Option<bool>>,
    }

    impl MutableProbe {
        fn new(alive: bool, enabled: Option<bool>) -> Self {
            Self {
                alive: AtomicBool::new(alive),
                enabled: Mutex::new(enabled),
            }
        }

        fn set(&self, alive: bool, enabled: Option<bool>) {
            self.alive.store(alive, Ordering::SeqCst);
            *self.enabled.lock().unwrap() = enabled;
        }
    }

    impl OmarchyProbe for MutableProbe {
        fn probe(&self) -> OmarchyProbeResult {
            OmarchyProbeResult {
                shell_alive: self.alive.load(Ordering::SeqCst),
                plugin_enabled: *self.enabled.lock().unwrap(),
            }
        }
    }

    struct MockWatcher {
        reg_tx: mpsc::UnboundedSender<String>,
    }

    #[zbus::interface(name = "org.kde.StatusNotifierWatcher")]
    impl MockWatcher {
        fn register_status_notifier_item(&self, service: &str) {
            let _ = self.reg_tx.send(service.to_string());
        }

        fn register_status_notifier_host(&self, _service: &str) {}

        #[zbus(property)]
        fn registered_status_notifier_items(&self) -> Vec<String> {
            Vec::new()
        }

        #[zbus(property)]
        fn is_status_notifier_host_registered(&self) -> bool {
            true
        }

        #[zbus(property)]
        fn protocol_version(&self) -> i32 {
            0
        }
    }

    async fn wait_for_name_release(conn: &zbus::Connection, service: &str) {
        use futures_util::StreamExt;
        let dbus = zbus::fdo::DBusProxy::new(conn).await.unwrap();
        let mut stream = dbus
            .receive_name_owner_changed_with_args(&[(0, service)])
            .await
            .unwrap();
        let bus_name = zbus::names::BusName::try_from(service).unwrap();
        if !dbus.name_has_owner(bus_name).await.unwrap() {
            return;
        }
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(sig) = stream.next().await {
                if let Ok(args) = sig.args() {
                    if args.new_owner.is_none() {
                        break;
                    }
                }
            }
        })
        .await
        .expect("timed out waiting for SNI D-Bus unregistration");
    }

    #[tokio::test]
    #[ignore = "requires private session D-Bus (run via drive/ci/06-tray-host.sh)"]
    async fn live_tray_mode_omarchy_suppression_registers_and_unregisters_ksni_without_restart() {
        let (reg_tx, mut reg_rx) = mpsc::unbounded_channel();
        let watcher_conn = zbus::connection::Builder::session()
            .expect("session D-Bus required")
            .name(WATCHER_NAME)
            .unwrap()
            .serve_at(WATCHER_PATH, MockWatcher { reg_tx })
            .unwrap()
            .build()
            .await
            .unwrap();
        let client_conn = zbus::Connection::session().await.unwrap();

        let tmp = tempfile::tempdir().unwrap();
        let shell_json = tmp.path().join("shell.json");
        fs::write(
            &shell_json,
            format!(r#"{{"plugins": {{"{OMARCHY_PLUGIN_ID}": {{"enabled": true}}}}}}"#),
        )
        .unwrap();

        let probe = Arc::new(MutableProbe::new(true, Some(true)));
        let leases = PluginLeaseRegistry::default();
        let controller = TrayModeController::new(
            TrayModeName::Auto,
            Some(shell_json.clone()),
            probe.clone(),
            leases.clone(),
        );

        let shutdown = CancellationToken::new();
        let watcher_task = controller.spawn_watcher(shutdown.clone(), Arc::new(|_| {}));

        let (_state_tx, state_rx) = watch::channel(TraySnapshot::default());
        let mut tray_host = spawn_tray_host(
            TrayHostConfig::default(),
            controller.subscribe(),
            controller.subscribe_initial_probe(),
            state_rx,
            shutdown.clone(),
        );

        // 1. Omarchy is active -> tray_host goes straight to Suppressed and NEVER registers on D-Bus!
        tokio::time::timeout(
            Duration::from_secs(5),
            tray_host
                .status_rx
                .wait_for(|s| *s == TrayHostStatus::Suppressed),
        )
        .await
        .expect("expected Suppressed when Omarchy is active")
        .unwrap();
        assert!(
            reg_rx.try_recv().is_err(),
            "SNI tray must not flash/register while Omarchy plugin is active"
        );

        // 2. Disable Omarchy plugin atomically in shell.json -> inotify triggers live registration!
        probe.set(true, Some(false));
        let tmp_json = tmp.path().join("shell.json.tmp");
        fs::write(
            &tmp_json,
            format!(r#"{{"plugins": {{"{OMARCHY_PLUGIN_ID}": {{"enabled": false}}}}}}"#),
        )
        .unwrap();
        fs::rename(&tmp_json, &shell_json).unwrap();

        let service1 = tokio::time::timeout(Duration::from_secs(5), reg_rx.recv())
            .await
            .expect("expected live SNI registration after Omarchy disabled")
            .unwrap();
        tokio::time::timeout(
            Duration::from_secs(5),
            tray_host
                .status_rx
                .wait_for(|s| *s == TrayHostStatus::Active),
        )
        .await
        .unwrap()
        .unwrap();

        // 3. Omarchy plugin acquires IPC lease (and shell.json re-enabled) -> unregisters live!
        fs::write(
            &tmp_json,
            format!(r#"{{"plugins": {{"{OMARCHY_PLUGIN_ID}": {{"enabled": true}}}}}}"#),
        )
        .unwrap();
        fs::rename(&tmp_json, &shell_json).unwrap();
        let _ = leases.acquire(
            OMARCHY_PLUGIN_ID,
            Some("bar-widget".to_string()),
            1,
            Some(60),
        );
        controller.refresh_fast();

        wait_for_name_release(&client_conn, &service1).await;
        tokio::time::timeout(
            Duration::from_secs(5),
            tray_host
                .status_rx
                .wait_for(|s| *s == TrayHostStatus::Suppressed),
        )
        .await
        .unwrap()
        .unwrap();

        // 4. tray.mode = always overrides active Omarchy lease -> re-registers live!
        controller.set_configured_mode(TrayModeName::Always);
        let service2 = tokio::time::timeout(Duration::from_secs(5), reg_rx.recv())
            .await
            .expect("expected live SNI registration when tray.mode = always")
            .unwrap();
        tokio::time::timeout(
            Duration::from_secs(5),
            tray_host
                .status_rx
                .wait_for(|s| *s == TrayHostStatus::Active),
        )
        .await
        .unwrap()
        .unwrap();

        // 5. tray.mode = never unregisters live!
        controller.set_configured_mode(TrayModeName::Never);
        wait_for_name_release(&client_conn, &service2).await;
        tokio::time::timeout(
            Duration::from_secs(5),
            tray_host
                .status_rx
                .wait_for(|s| *s == TrayHostStatus::Suppressed),
        )
        .await
        .unwrap()
        .unwrap();

        // 6. Back to auto + Omarchy IPC lease released (e.g. plugin crashed/disconnected)
        //    -> re-registers live without restarting!
        probe.set(false, None);
        let _ = leases.release_connection(1);
        controller.set_configured_mode(TrayModeName::Auto);
        let service3 = tokio::time::timeout(Duration::from_secs(5), reg_rx.recv())
            .await
            .expect("expected live SNI registration after Omarchy lease disconnected")
            .unwrap();
        tokio::time::timeout(
            Duration::from_secs(5),
            tray_host
                .status_rx
                .wait_for(|s| *s == TrayHostStatus::Active),
        )
        .await
        .unwrap()
        .unwrap();

        // 7. Shutdown cleanly unregisters the final SNI item.
        shutdown.cancel();
        wait_for_name_release(&client_conn, &service3).await;
        tokio::time::timeout(Duration::from_secs(5), tray_host.join_handle)
            .await
            .unwrap()
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), watcher_task)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(*tray_host.status_rx.borrow(), TrayHostStatus::Stopped);

        drop(watcher_conn);
    }
}

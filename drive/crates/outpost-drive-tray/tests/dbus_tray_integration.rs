//! Real private session D-Bus integration tests for `outpost-drive-tray`
//! (Ticket #1298 / ADR-0039).
//!
//! Run live D-Bus scenarios inside `dbus-run-session` via `drive/ci/06-tray-host.sh`:
//! `dbus-run-session -- cargo test --locked -p outpost-drive-tray --test dbus_tray_integration -- --ignored --test-threads=1`
//!
//! Synchronizes strictly on observable D-Bus signals and Tokio channels — ZERO `sleep` waits.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::path::PathBuf;
use std::time::Duration;

use outpost_drive_ipc::{TrayModeName, TrayModeSnapshot};
use outpost_drive_tray::{spawn_tray_host, TrayHostConfig, TrayHostStatus, TraySnapshot};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

#[tokio::test]
async fn headless_without_session_dbus_stays_healthy_and_shuts_down_cleanly() {
    // Only assert headless behavior when no session D-Bus address is set in the environment.
    if std::env::var_os("DBUS_SESSION_BUS_ADDRESS").is_some_and(|v| !v.is_empty()) {
        return;
    }

    let visible = TrayModeSnapshot {
        configured_mode: TrayModeName::Always,
        effective_show_generic_tray: true,
        ..TrayModeSnapshot::default()
    };
    let (_mode_tx, mode_rx) = watch::channel(visible);
    let (_probe_tx, probe_rx) = watch::channel(true);
    let (_state_tx, state_rx) = watch::channel(TraySnapshot::default());
    let shutdown = CancellationToken::new();

    let mut host = spawn_tray_host(
        TrayHostConfig::default(),
        mode_rx,
        probe_rx,
        state_rx,
        shutdown.clone(),
    );

    let st = *tokio::time::timeout(
        Duration::from_secs(5),
        host.status_rx
            .wait_for(|s| *s == TrayHostStatus::HeadlessUnavailable),
    )
    .await
    .expect("timed out waiting for HeadlessUnavailable")
    .unwrap();
    assert_eq!(st, TrayHostStatus::HeadlessUnavailable);

    shutdown.cancel();
    tokio::time::timeout(Duration::from_secs(5), host.join_handle)
        .await
        .expect("timed out waiting for headless tray host shutdown")
        .unwrap();
    assert_eq!(*host.status_rx.borrow(), TrayHostStatus::Stopped);
}

#[cfg(target_os = "linux")]
mod linux_dbus_tests {
    use super::*;

    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    use outpost_drive_ipc::UiTab;
    use outpost_drive_tray::{
        TrayCommand, EMBLEM_CONFLICT, TRAY_ICON_IDLE, TRAY_ICON_PAUSED, TRAY_ICON_WARNING,
    };
    use tokio::sync::mpsc;
    use zbus::zvariant::{OwnedValue, Value};

    const WATCHER_NAME: &str = "org.kde.StatusNotifierWatcher";
    const WATCHER_PATH: &str = "/StatusNotifierWatcher";
    const SNI_PATH: &str = "/StatusNotifierItem";
    const SNI_IFACE: &str = "org.kde.StatusNotifierItem";
    const MENU_PATH: &str = "/MenuBar";
    const MENU_IFACE: &str = "com.canonical.dbusmenu";

    #[zbus::proxy(
        interface = "org.kde.StatusNotifierItem",
        default_path = "/StatusNotifierItem"
    )]
    trait SniSignals {
        #[zbus(signal)]
        fn new_icon(&self) -> zbus::Result<()>;

        #[zbus(signal)]
        fn new_status(&self, status: String) -> zbus::Result<()>;
    }

    #[zbus::proxy(interface = "com.canonical.dbusmenu", default_path = "/MenuBar")]
    trait DbusMenuSignals {
        #[zbus(signal)]
        fn layout_updated(&self, revision: u32, parent: i32) -> zbus::Result<()>;
    }

    type MenuLayoutNode = (i32, HashMap<String, OwnedValue>, Vec<OwnedValue>);

    struct MockStatusNotifierWatcher {
        registered: Arc<Mutex<Vec<String>>>,
        reg_tx: mpsc::UnboundedSender<String>,
    }

    #[zbus::interface(name = "org.kde.StatusNotifierWatcher")]
    impl MockStatusNotifierWatcher {
        fn register_status_notifier_item(&self, service: &str) {
            self.registered.lock().unwrap().push(service.to_string());
            let _ = self.reg_tx.send(service.to_string());
        }

        fn register_status_notifier_host(&self, _service: &str) {}

        #[zbus(property)]
        fn registered_status_notifier_items(&self) -> Vec<String> {
            self.registered.lock().unwrap().clone()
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

    async fn start_mock_watcher() -> (zbus::Connection, mpsc::UnboundedReceiver<String>) {
        let (reg_tx, reg_rx) = mpsc::unbounded_channel();
        let watcher = MockStatusNotifierWatcher {
            registered: Arc::new(Mutex::new(Vec::new())),
            reg_tx,
        };
        let conn = zbus::connection::Builder::session()
            .expect("session bus required for ignored D-Bus test")
            .name(WATCHER_NAME)
            .unwrap()
            .serve_at(WATCHER_PATH, watcher)
            .unwrap()
            .build()
            .await
            .expect("failed to register mock StatusNotifierWatcher");
        (conn, reg_rx)
    }

    async fn get_sni_string_prop(conn: &zbus::Connection, service: &str, prop: &str) -> String {
        let reply = conn
            .call_method(
                Some(service),
                SNI_PATH,
                Some("org.freedesktop.DBus.Properties"),
                "Get",
                &(SNI_IFACE, prop),
            )
            .await
            .unwrap_or_else(|e| panic!("failed to read SNI property {prop}: {e}"));
        let val: OwnedValue = reply.body().deserialize().unwrap();
        String::try_from(val).unwrap()
    }

    async fn get_sni_bool_prop(conn: &zbus::Connection, service: &str, prop: &str) -> bool {
        let reply = conn
            .call_method(
                Some(service),
                SNI_PATH,
                Some("org.freedesktop.DBus.Properties"),
                "Get",
                &(SNI_IFACE, prop),
            )
            .await
            .unwrap_or_else(|e| panic!("failed to read SNI bool property {prop}: {e}"));
        let val: OwnedValue = reply.body().deserialize().unwrap();
        bool::try_from(val).unwrap()
    }

    #[derive(Debug, Clone)]
    struct FlatMenuItem {
        id: i32,
        item_type: String,
        label: String,
        enabled: bool,
        icon_name: String,
        disposition: String,
    }

    async fn fetch_dbusmenu_items(conn: &zbus::Connection, service: &str) -> Vec<FlatMenuItem> {
        let empty_props: Vec<&str> = Vec::new();
        let reply = conn
            .call_method(
                Some(service),
                MENU_PATH,
                Some(MENU_IFACE),
                "GetLayout",
                &(0_i32, -1_i32, empty_props),
            )
            .await
            .expect("com.canonical.dbusmenu.GetLayout failed");
        let (_revision, root): (u32, MenuLayoutNode) = reply.body().deserialize().unwrap();
        let mut out = Vec::new();
        for child_val in root.2 {
            let child: MenuLayoutNode = child_val.try_into().unwrap();
            let props = &child.1;
            let item_type = props
                .get("type")
                .and_then(|v| String::try_from(v.try_clone().ok()?).ok())
                .unwrap_or_else(|| "standard".to_string());
            let label = props
                .get("label")
                .and_then(|v| String::try_from(v.try_clone().ok()?).ok())
                .unwrap_or_default();
            let enabled = props
                .get("enabled")
                .and_then(|v| bool::try_from(v.try_clone().ok()?).ok())
                .unwrap_or(true);
            let icon_name = props
                .get("icon-name")
                .and_then(|v| String::try_from(v.try_clone().ok()?).ok())
                .unwrap_or_default();
            let disposition = props
                .get("disposition")
                .and_then(|v| String::try_from(v.try_clone().ok()?).ok())
                .unwrap_or_else(|| "normal".to_string());
            out.push(FlatMenuItem {
                id: child.0,
                item_type,
                label,
                enabled,
                icon_name,
                disposition,
            });
        }
        out
    }

    async fn click_dbusmenu_item(conn: &zbus::Connection, service: &str, id: i32) {
        let data = Value::from("");
        conn.call_method(
            Some(service),
            MENU_PATH,
            Some(MENU_IFACE),
            "Event",
            &(id, "clicked", data, 0_u32),
        )
        .await
        .expect("com.canonical.dbusmenu.Event failed");
    }

    async fn wait_for_name_release(conn: &zbus::Connection, service: &str) {
        use futures_util::StreamExt;
        let dbus = zbus::fdo::DBusProxy::new(conn).await.unwrap();
        let mut stream = dbus
            .receive_name_owner_changed_with_args(&[(0, service)])
            .await
            .unwrap();
        let bus_name = zbus::names::BusName::try_from(service).unwrap();
        if !dbus.name_has_owner(bus_name.clone()).await.unwrap() {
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
        .expect("timed out waiting for SNI D-Bus name release");
    }

    fn signed_in_idle_snapshot() -> TraySnapshot {
        TraySnapshot {
            signed_in: true,
            locked: false,
            lock_reason: None,
            sync_state: "idle".to_string(),
            online: true,
            paused: false,
            mounted: true,
            mountpoint: PathBuf::from("/tmp/outpost_test/Outpost Drive"),
            pending_changes_count: 0,
            active_transfers: 0,
            conflicts_count: 0,
            last_error: None,
            update_severity: None,
            update_headline: None,
            needs_update: false,
        }
    }

    #[tokio::test]
    #[ignore = "requires private session D-Bus (run via drive/ci/06-tray-host.sh)"]
    async fn ksni_sni_properties_activate_and_complete_dbusmenu_actions() {
        let (watcher_conn, mut reg_rx) = start_mock_watcher().await;
        let client_conn = zbus::Connection::session().await.unwrap();

        let visible_mode = TrayModeSnapshot {
            configured_mode: TrayModeName::Always,
            effective_show_generic_tray: true,
            ..TrayModeSnapshot::default()
        };
        let (_mode_tx, mode_rx) = watch::channel(visible_mode);
        let (_probe_tx, probe_rx) = watch::channel(true);
        let (state_tx, state_rx) = watch::channel(signed_in_idle_snapshot());
        let shutdown = CancellationToken::new();

        let mut host = spawn_tray_host(
            TrayHostConfig::default(),
            mode_rx,
            probe_rx,
            state_rx,
            shutdown.clone(),
        );

        let service = tokio::time::timeout(Duration::from_secs(5), reg_rx.recv())
            .await
            .expect("timed out waiting for RegisterStatusNotifierItem")
            .expect("watcher channel closed");
        tokio::time::timeout(
            Duration::from_secs(5),
            host.status_rx.wait_for(|s| *s == TrayHostStatus::Active),
        )
        .await
        .unwrap()
        .unwrap();

        // 1. Verify SNI properties (KDE left-click Activate enabled: ItemIsMenu == false).
        assert_eq!(
            get_sni_string_prop(&client_conn, &service, "Id").await,
            "outpost-drive"
        );
        assert_eq!(
            get_sni_string_prop(&client_conn, &service, "Title").await,
            "Outpost Drive"
        );
        assert_eq!(
            get_sni_string_prop(&client_conn, &service, "Status").await,
            "Active"
        );
        assert_eq!(
            get_sni_string_prop(&client_conn, &service, "IconName").await,
            TRAY_ICON_IDLE
        );
        assert!(!get_sni_bool_prop(&client_conn, &service, "ItemIsMenu").await);

        // 2. KDE left-click Activate dispatches OpenUi { tab: Status }.
        client_conn
            .call_method(
                Some(service.as_str()),
                SNI_PATH,
                Some(SNI_IFACE),
                "Activate",
                &(0_i32, 0_i32),
            )
            .await
            .unwrap();
        let cmd = tokio::time::timeout(Duration::from_secs(5), host.command_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(cmd, TrayCommand::OpenUi { tab: UiTab::Status });

        // 3. Inspect full dbusmenu layout (including separators) and verify underscore escaping.
        let items = fetch_dbusmenu_items(&client_conn, &service).await;
        let separator_count = items.iter().filter(|i| i.item_type == "separator").count();
        assert_eq!(separator_count, 3);
        let status_item = items.iter().find(|i| i.label == "Up to date").unwrap();
        assert!(!status_item.enabled);
        let pause_item = items.iter().find(|i| i.label == "Pause Sync").unwrap();
        assert!(pause_item.enabled);
        let open_ui_item = items
            .iter()
            .find(|i| i.label == "Open Offline Manager")
            .unwrap();
        assert!(open_ui_item.enabled);
        let open_folder_item = items
            .iter()
            .find(|i| i.label == "Open /tmp/outpost__test/Outpost Drive")
            .expect("mount path underscore must be escaped as __ in dbusmenu");
        assert!(open_folder_item.enabled);
        let quit_item = items.iter().find(|i| i.label == "Quit").unwrap();
        assert!(quit_item.enabled);

        // 4. Click Pause Sync, Open Offline Manager, Open Mount Folder.
        click_dbusmenu_item(&client_conn, &service, pause_item.id).await;
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(5), host.command_rx.recv())
                .await
                .unwrap()
                .unwrap(),
            TrayCommand::TogglePause { pause: true }
        );

        click_dbusmenu_item(&client_conn, &service, open_ui_item.id).await;
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(5), host.command_rx.recv())
                .await
                .unwrap()
                .unwrap(),
            TrayCommand::OpenUi { tab: UiTab::Status }
        );

        click_dbusmenu_item(&client_conn, &service, open_folder_item.id).await;
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(5), host.command_rx.recv())
                .await
                .unwrap()
                .unwrap(),
            TrayCommand::OpenMountFolder {
                mountpoint: PathBuf::from("/tmp/outpost_test/Outpost Drive")
            }
        );

        // 5. Push paused state -> wait on real org.kde.StatusNotifierItem.NewIcon signal
        //    (ksni emits ItemsPropertiesUpdated + NewIcon when menu labels & icon change in place).
        use futures_util::StreamExt;
        let sni_proxy = SniSignalsProxy::builder(&client_conn)
            .destination(service.as_str())
            .unwrap()
            .build()
            .await
            .unwrap();
        let mut icon_updates = sni_proxy.receive_new_icon().await.unwrap();
        let menu_proxy = DbusMenuSignalsProxy::builder(&client_conn)
            .destination(service.as_str())
            .unwrap()
            .build()
            .await
            .unwrap();
        let mut layout_updates = menu_proxy.receive_layout_updated().await.unwrap();

        let mut paused = signed_in_idle_snapshot();
        paused.paused = true;
        paused.sync_state = "paused".to_string();
        state_tx.send(paused).unwrap();

        tokio::time::timeout(Duration::from_secs(5), icon_updates.next())
            .await
            .expect("timed out waiting for SNI NewIcon on pause")
            .expect("NewIcon stream ended");
        let paused_items = fetch_dbusmenu_items(&client_conn, &service).await;
        let resume_id = paused_items
            .iter()
            .find(|i| i.label == "Resume Sync")
            .expect("Resume Sync missing after NewIcon")
            .id;
        assert_eq!(
            get_sni_string_prop(&client_conn, &service, "IconName").await,
            TRAY_ICON_PAUSED
        );

        click_dbusmenu_item(&client_conn, &service, resume_id).await;
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(5), host.command_rx.recv())
                .await
                .unwrap()
                .unwrap(),
            TrayCommand::TogglePause { pause: false }
        );

        // 6. Push conflicts state -> verify NeedsAttention, warning IconName AND AttentionIconName
        //    (required by GNOME AppIndicator!), and alert menu item -> Conflicts tab!
        let mut conflicted = signed_in_idle_snapshot();
        conflicted.conflicts_count = 2;
        state_tx.send(conflicted).unwrap();

        tokio::time::timeout(Duration::from_secs(5), layout_updates.next())
            .await
            .expect("timed out waiting for dbusmenu LayoutUpdated on conflicts")
            .expect("LayoutUpdated stream ended");
        let conflict_items = fetch_dbusmenu_items(&client_conn, &service).await;
        let conflict_item = conflict_items
            .into_iter()
            .find(|i| i.label == "2 Conflicts — Resolve")
            .expect("Conflicts menu item missing after LayoutUpdated");
        assert_eq!(conflict_item.icon_name, EMBLEM_CONFLICT);
        assert_eq!(conflict_item.disposition, "alert");
        assert_eq!(
            get_sni_string_prop(&client_conn, &service, "IconName").await,
            TRAY_ICON_WARNING
        );
        assert_eq!(
            get_sni_string_prop(&client_conn, &service, "AttentionIconName").await,
            TRAY_ICON_WARNING
        );
        assert_eq!(
            get_sni_string_prop(&client_conn, &service, "Status").await,
            "NeedsAttention"
        );

        click_dbusmenu_item(&client_conn, &service, conflict_item.id).await;
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(5), host.command_rx.recv())
                .await
                .unwrap()
                .unwrap(),
            TrayCommand::OpenUi {
                tab: UiTab::Conflicts
            }
        );

        // 7. Push locked state -> verify NeedsAttention, warning AttentionIconName,
        //    Locked summary, and disabled Pause/Open folder items.
        let mut locked = signed_in_idle_snapshot();
        locked.signed_in = false;
        locked.locked = true;
        locked.mounted = false;
        locked.sync_state = "locked".to_string();
        state_tx.send(locked).unwrap();

        tokio::time::timeout(Duration::from_secs(5), layout_updates.next())
            .await
            .expect("timed out waiting for dbusmenu LayoutUpdated on locked")
            .expect("LayoutUpdated stream ended");
        assert_eq!(
            get_sni_string_prop(&client_conn, &service, "Status").await,
            "NeedsAttention"
        );
        assert_eq!(
            get_sni_string_prop(&client_conn, &service, "AttentionIconName").await,
            TRAY_ICON_WARNING
        );
        let locked_items = fetch_dbusmenu_items(&client_conn, &service).await;
        assert!(locked_items
            .iter()
            .any(|i| i.label.starts_with("Locked") && !i.enabled));
        assert!(locked_items
            .iter()
            .any(|i| i.label == "Pause Sync" && !i.enabled));

        // 8. Click Quit and confirm clean D-Bus SNI unregistration on shutdown!
        let quit_now = locked_items.iter().find(|i| i.label == "Quit").unwrap();
        click_dbusmenu_item(&client_conn, &service, quit_now.id).await;
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(5), host.command_rx.recv())
                .await
                .unwrap()
                .unwrap(),
            TrayCommand::Quit
        );

        shutdown.cancel();
        wait_for_name_release(&client_conn, &service).await;
        tokio::time::timeout(Duration::from_secs(5), host.join_handle)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(*host.status_rx.borrow(), TrayHostStatus::Stopped);

        drop(watcher_conn);
    }

    #[tokio::test]
    #[ignore = "requires private session D-Bus (run via drive/ci/06-tray-host.sh)"]
    async fn ksni_survives_missing_watcher_and_auto_registers_when_watcher_appears() {
        let visible_mode = TrayModeSnapshot {
            configured_mode: TrayModeName::Always,
            effective_show_generic_tray: true,
            ..TrayModeSnapshot::default()
        };
        let (_mode_tx, mode_rx) = watch::channel(visible_mode);
        let (_probe_tx, probe_rx) = watch::channel(true);
        let (_state_tx, state_rx) = watch::channel(signed_in_idle_snapshot());
        let shutdown = CancellationToken::new();

        // Spawn BEFORE org.kde.StatusNotifierWatcher exists on the bus!
        let mut host = spawn_tray_host(
            TrayHostConfig::default(),
            mode_rx,
            probe_rx,
            state_rx,
            shutdown.clone(),
        );
        tokio::time::timeout(
            Duration::from_secs(5),
            host.status_rx.wait_for(|s| *s == TrayHostStatus::Active),
        )
        .await
        .expect("tray host should stay active waiting for StatusNotifierWatcher")
        .unwrap();

        // Now start the watcher late -> ksni must auto-register via NameOwnerChanged!
        let (watcher_conn, mut reg_rx) = start_mock_watcher().await;
        let service = tokio::time::timeout(Duration::from_secs(5), reg_rx.recv())
            .await
            .expect("ksni did not auto-register when StatusNotifierWatcher appeared")
            .unwrap();
        assert!(service.starts_with("org.kde.StatusNotifierItem-"));

        shutdown.cancel();
        tokio::time::timeout(Duration::from_secs(5), host.join_handle)
            .await
            .unwrap()
            .unwrap();
        drop(watcher_conn);
    }
}

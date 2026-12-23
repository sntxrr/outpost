//! Optional Linux session D-Bus well-known name (`com.tumbleweedlabs.OutpostDrive`)
//! for desktop activation and introspection (Ticket #1295 / ADR-0039).
//!
//! Strictly optional: when `$DBUS_SESSION_BUS_ADDRESS` is absent or the session bus
//! is unavailable (headless servers, SSH sessions, minimal containers), the daemon
//! logs a non-fatal notice and continues serving over its `0600` Unix IPC socket.

use std::sync::Arc;

use outpost_drive_ipc::{OpenUiTarget, UiTab};

/// Canonical session D-Bus well-known bus name.
pub const DBUS_WELL_KNOWN_NAME: &str = "com.tumbleweedlabs.OutpostDrive";

/// Canonical session D-Bus object path.
pub const DBUS_OBJECT_PATH: &str = "/com/tumbleweedlabs/OutpostDrive";

/// Callback hooks connecting D-Bus method calls into the running daemon.
pub trait DbusDaemonBridge: Send + Sync + 'static {
    fn open_ui(&self, tab: UiTab) -> OpenUiTarget;
    fn status_json(&self) -> String;
}

/// Active session D-Bus registration guard; dropping releases the bus connection and name.
pub struct DbusHandle {
    #[cfg(target_os = "linux")]
    _connection: zbus::Connection,
}

#[cfg(target_os = "linux")]
struct OutpostDriveDbusService {
    bridge: Arc<dyn DbusDaemonBridge>,
}

#[cfg(target_os = "linux")]
#[zbus::interface(name = "com.tumbleweedlabs.OutpostDrive")]
impl OutpostDriveDbusService {
    fn open_ui(&self, tab: &str) -> String {
        let parsed = match tab.trim().to_ascii_lowercase().as_str() {
            "offline" => UiTab::Offline,
            "conflicts" => UiTab::Conflicts,
            "shares" => UiTab::Shares,
            _ => UiTab::Status,
        };
        let target = self.bridge.open_ui(parsed);
        serde_json::to_string(&target).unwrap_or_else(|_| "\"spawn_needed\"".to_string())
    }

    fn get_status_json(&self) -> String {
        self.bridge.status_json()
    }
}

/// Attempts to register `bus_name` (default [`DBUS_WELL_KNOWN_NAME`]) on the
/// current user's session D-Bus. Returns `Ok(None)` when no session bus is available.
#[cfg(target_os = "linux")]
pub async fn try_register_session_dbus(
    bus_name: &str,
    bridge: Arc<dyn DbusDaemonBridge>,
) -> std::result::Result<Option<DbusHandle>, String> {
    if std::env::var_os("DBUS_SESSION_BUS_ADDRESS")
        .filter(|v| !v.is_empty())
        .is_none()
    {
        return Ok(None);
    }

    let service = OutpostDriveDbusService { bridge };
    let conn = zbus::connection::Builder::session()
        .map_err(|e| format!("failed to build session D-Bus connection: {e}"))?
        .name(bus_name)
        .map_err(|e| format!("invalid D-Bus name {bus_name}: {e}"))?
        .serve_at(DBUS_OBJECT_PATH, service)
        .map_err(|e| format!("failed to serve {DBUS_OBJECT_PATH}: {e}"))?
        .build()
        .await
        .map_err(|e| format!("failed to acquire D-Bus name {bus_name}: {e}"))?;

    Ok(Some(DbusHandle { _connection: conn }))
}

#[cfg(not(target_os = "linux"))]
pub async fn try_register_session_dbus(
    _bus_name: &str,
    _bridge: Arc<dyn DbusDaemonBridge>,
) -> std::result::Result<Option<DbusHandle>, String> {
    Ok(None)
}

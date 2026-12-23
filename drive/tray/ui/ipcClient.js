// Typed Tauri command + event client talking strictly to the Rust IPC bridge.

/**
 * Resolves the Tauri v2 global bridge (`window.__TAURI__`) when running inside the WebView.
 * @returns {{ invoke: (cmd: string, args?: Record<string, unknown>) => Promise<any>, listen: (event: string, cb: (ev: { payload: any }) => void) => Promise<() => void> }}
 */
export function defaultTauriBridge() {
  const tauri = typeof globalThis !== "undefined" ? globalThis.__TAURI__ : undefined;
  if (!tauri || !tauri.core || typeof tauri.core.invoke !== "function") {
    throw new Error("Tauri runtime bridge is unavailable");
  }
  const invoke = (cmd, args) => tauri.core.invoke(cmd, args ?? {});
  const listen = async (event, cb) => {
    if (tauri.event && typeof tauri.event.listen === "function") {
      return tauri.event.listen(event, cb);
    }
    return () => {};
  };
  return { invoke, listen };
}

/**
 * Creates the Offline Manager IPC client over an injectable Tauri bridge.
 * @param {{ invoke: Function, listen: Function }} [bridge]
 */
export function createIpcClient(bridge = defaultTauriBridge()) {
  const invoke = (cmd, args = {}) => bridge.invoke(cmd, args);

  return {
    getInitialState() {
      return invoke("get_initial_state");
    },
    setUiDialogOpen(open) {
      return invoke("set_ui_dialog_open", { open: Boolean(open) });
    },
    getStatus() {
      return invoke("get_status");
    },
    syncControl(action, path = null) {
      return invoke("sync_control", { action, path });
    },
    listOfflineItems() {
      return invoke("list_offline_items");
    },
    addOfflineFolder(path) {
      return invoke("add_offline_folder", { path });
    },
    freeUpSpace(path = null) {
      return invoke("free_up_space", { path });
    },
    listConflicts() {
      return invoke("list_conflicts");
    },
    openConflictVersion(conflictId, side) {
      return invoke("open_conflict_version", { conflictId, side });
    },
    resolveConflict({ conflictId = null, all = false, resolution }) {
      return invoke("resolve_conflict", { conflictId, all, resolution });
    },
    listShares(lifecycle = "current") {
      return invoke("list_shares", { lifecycle });
    },
    createShare({ path, label = null, expiresAt = null, password = null }) {
      return invoke("create_share", { path, label, expiresAt, password });
    },
    revokeShare(shareId) {
      return invoke("revoke_share", { shareId });
    },
    pickOfflineFolder() {
      return invoke("pick_offline_folder");
    },
    pickShareTarget() {
      return invoke("pick_share_target");
    },
    pickShareFolder() {
      return invoke("pick_share_folder");
    },
    pickCaCert() {
      return invoke("pick_ca_cert");
    },
    getPreferences() {
      return invoke("get_preferences");
    },
    setLaunchAtLogin(enabled) {
      return invoke("set_launch_at_login", { enabled });
    },
    setAutoCacheCap(cap) {
      return invoke("set_auto_cache_cap", { cap });
    },
    setCaCertPath(path) {
      return invoke("set_ca_cert_path", { path });
    },
    setUpdateCheckEnabled(enabled) {
      return invoke("set_update_check_enabled", { enabled });
    },
    openMountFolder() {
      return invoke("open_mount_folder");
    },
    openDriveInBrowser() {
      return invoke("open_drive_in_browser");
    },
    openReleaseUrl(url) {
      return invoke("open_release_url", { url });
    },
    signInWithBrowser(instanceUrl = null) {
      return invoke("sign_in_with_browser", { instanceUrl });
    },
    signOut(mode = "standard") {
      return invoke("sign_out", { mode });
    },
    copyText(text) {
      return invoke("copy_text", { text });
    },
    closeWindow() {
      return invoke("close_window");
    },
    onDriveEvent(handler) {
      return bridge.listen("drive://event", (ev) => {
        if (ev && ev.payload) {
          handler(ev.payload);
        }
      });
    },
    onFocusTab(handler) {
      return bridge.listen("drive://focus-tab", (ev) => {
        if (ev && typeof ev.payload === "string") {
          handler(ev.payload);
        }
      });
    },
    onLoginResult(handler) {
      return bridge.listen("drive://login-result", (ev) => {
        if (ev && ev.payload) {
          handler(ev.payload);
        }
      });
    },
  };
}

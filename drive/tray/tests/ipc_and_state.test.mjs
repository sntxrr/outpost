import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createIpcClient } from "../ui/ipcClient.js";
import { createAppStore, normalizeTab, VALID_TABS } from "../ui/state.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rustLibPath = path.resolve(__dirname, "../src-tauri/src/lib.rs");
const ipcClientPath = path.resolve(__dirname, "../ui/ipcClient.js");

test("every Tauri command invoked in ui/ipcClient.js is registered in src-tauri/src/lib.rs", () => {
  const clientSrc = fs.readFileSync(ipcClientPath, "utf8");
  const rustSrc = fs.readFileSync(rustLibPath, "utf8");

  const handlerMatch = rustSrc.match(/tauri::generate_handler!\[([\s\S]*?)\]/);
  assert.ok(handlerMatch, "expected tauri::generate_handler![...] in src-tauri/src/lib.rs");
  const registered = new Set(
    handlerMatch[1]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );

  const invoked = [...clientSrc.matchAll(/invoke\("([a-z0-9_]+)"/g)].map((m) => m[1]);
  assert.ok(invoked.length >= 25, "expected all Tauri commands to be invoked in ipcClient.js");

  for (const cmd of invoked) {
    assert.ok(
      registered.has(cmd),
      `command "${cmd}" invoked in ui/ipcClient.js is missing from tauri::generate_handler![] in lib.rs`
    );
  }
});

test("ipcClient forwards every command to Tauri invoke bridge and subscribes to push events", async () => {
  const calls = [];
  const listeners = new Map();

  const bridge = {
    async invoke(cmd, args) {
      calls.push({ cmd, args });
      if (cmd === "get_initial_state") {
        return { initial_tab: "conflicts", home_dir: "/home/alice" };
      }
      if (cmd === "get_status") {
        return { mounted: true, mountpoint: "/home/alice/Outpost Drive" };
      }
      if (cmd === "resolve_conflict") {
        return { resolved_count: 2, failed: [] };
      }
      return { ok: true };
    },
    async listen(eventName, cb) {
      listeners.set(eventName, cb);
      return () => {
        listeners.delete(eventName);
      };
    },
  };

  const client = createIpcClient(bridge);
  const init = await client.getInitialState();
  assert.equal(init.initial_tab, "conflicts");

  await client.setUiDialogOpen(true);
  await client.getStatus();
  await client.syncControl("pause");
  await client.syncControl("resume");
  await client.syncControl("sync_now", "/home/alice/Outpost Drive/Notes");
  await client.listOfflineItems();
  await client.addOfflineFolder("/home/alice/Outpost Drive/Projects");
  await client.freeUpSpace("/home/alice/Outpost Drive/Projects");
  await client.freeUpSpace(null);
  await client.listConflicts();
  await client.openConflictVersion("conf_1", "mine");
  await client.openConflictVersion("conf_1", "server");
  await client.resolveConflict({ conflictId: "conf_1", all: false, resolution: "keep_mine" });
  await client.resolveConflict({ conflictId: null, all: true, resolution: "keep_both" });
  await client.listShares("current");
  await client.createShare({
    path: "/home/alice/Outpost Drive/report.pdf",
    label: "Q4",
    expiresAt: "2027-01-01T00:00:00Z",
    password: "password123",
  });
  await client.revokeShare("shr_1");
  await client.pickOfflineFolder();
  await client.pickShareTarget();
  await client.pickShareFolder();
  await client.pickCaCert();
  await client.getPreferences();
  await client.setLaunchAtLogin(true);
  await client.setAutoCacheCap({ mode: "percent", percent: 25 });
  await client.setCaCertPath("/etc/ssl/custom-ca.pem");
  await client.setUpdateCheckEnabled(false);
  await client.openMountFolder();
  await client.openDriveInBrowser();
  await client.openReleaseUrl("https://github.com/tumbleweedlabs/outpost/releases");
  await client.signInWithBrowser("https://cloud.example.com");
  await client.signOut("export_unsaved");
  await client.copyText("https://cloud.example.com/s/abc");
  await client.closeWindow();

  const commandNames = calls.map((c) => c.cmd);
  assert.deepEqual(commandNames, [
    "get_initial_state",
    "set_ui_dialog_open",
    "get_status",
    "sync_control",
    "sync_control",
    "sync_control",
    "list_offline_items",
    "add_offline_folder",
    "free_up_space",
    "free_up_space",
    "list_conflicts",
    "open_conflict_version",
    "open_conflict_version",
    "resolve_conflict",
    "resolve_conflict",
    "list_shares",
    "create_share",
    "revoke_share",
    "pick_offline_folder",
    "pick_share_target",
    "pick_share_folder",
    "pick_ca_cert",
    "get_preferences",
    "set_launch_at_login",
    "set_auto_cache_cap",
    "set_ca_cert_path",
    "set_update_check_enabled",
    "open_mount_folder",
    "open_drive_in_browser",
    "open_release_url",
    "sign_in_with_browser",
    "sign_out",
    "copy_text",
    "close_window",
  ]);

  const received = [];
  const unsub = await client.onDriveEvent((ev) => received.push(ev));
  listeners.get("drive://event")({ payload: { event: "status_changed", seq: 3 } });
  assert.equal(received.length, 1);
  assert.equal(received[0].event, "status_changed");
  unsub();
  assert.equal(listeners.has("drive://event"), false);
});

test("app store normalizes tabs, tracks daemon push events, and applies theme preferences", () => {
  assert.deepEqual(VALID_TABS, ["status", "offline", "conflicts", "shares", "preferences"]);
  assert.equal(normalizeTab("conflicts"), "conflicts");
  assert.equal(normalizeTab("unknown"), "status");

  const store = createAppStore({ initialTab: "offline" });
  const snapshots = [];
  store.subscribe((s) => snapshots.push(s));

  assert.equal(store.getState().activeTab, "offline");
  store.setActiveTab("shares");
  assert.equal(store.getState().activeTab, "shares");

  store.applyDaemonEvent({
    seq: 10,
    event: "open_ui_requested",
    data: { tab: "conflicts", target: "existing_offline_manager" },
  });
  assert.equal(store.getState().activeTab, "conflicts");

  store.applyDaemonEvent({
    seq: 11,
    event: "revocation",
    data: { action: "lock", reason: "password_changed", unmounted: true },
  });
  assert.equal(store.getState().lastRevocation?.action, "lock");
  assert.equal(store.getState().lastRevocation?.reason, "password_changed");

  store.setThemeMode("dark");
  assert.equal(store.getState().themeMode, "dark");
  store.setThemeMode("system");
  assert.equal(store.getState().themeMode, "system");
  assert.ok(snapshots.length >= 4);
});

import assert from "node:assert/strict";
import test from "node:test";

import { createFakeDocument } from "./dom_shim.mjs";
import { createOfflineManagerApp } from "../ui/app.js";

function buildHostDom(doc) {
  const root = doc.createElement("div");
  root.id = "app";

  const tablist = doc.createElement("div");
  tablist.id = "tablist";
  tablist.setAttribute("role", "tablist");

  const tabs = ["status", "offline", "conflicts", "shares", "preferences"];
  for (const t of tabs) {
    const btn = doc.createElement("button");
    btn.id = `tab-${t}`;
    btn.setAttribute("role", "tab");
    btn.setAttribute("data-tab", t);
    btn.setAttribute("aria-selected", t === "status" ? "true" : "false");
    btn.tabIndex = t === "status" ? 0 : -1;
    btn.textContent = t;
    tablist.appendChild(btn);
  }

  const panelHost = doc.createElement("main");
  panelHost.id = "panel-host";
  for (const t of tabs) {
    const panel = doc.createElement("div");
    panel.id = `panel-${t}`;
    panel.setAttribute("role", "tabpanel");
    panel.setAttribute("data-panel", t);
    panel.setAttribute("aria-labelledby", `tab-${t}`);
    if (t !== "status") panel.setAttribute("hidden", "");
    panelHost.appendChild(panel);
  }

  const noticeEl = doc.createElement("div");
  noticeEl.id = "toast-notice";

  const closeBtn = doc.createElement("button");
  closeBtn.id = "close-window-btn";

  const dialogHost = doc.createElement("div");
  dialogHost.id = "dialog-host";

  root.append(tablist, panelHost, noticeEl, closeBtn, dialogHost);
  doc.body.appendChild(root);
  return { root, tablist, panelHost, noticeEl, closeBtn, dialogHost };
}

function makeFakeBridge() {
  const calls = [];
  const listeners = new Map();
  let signOutMode = "needs_confirmation";

  const statusPayload = {
    daemon_pid: 1001,
    version: "0.1.0",
    mountpoint: "/home/alice/Outpost Drive",
    mounted: true,
    account: {
      signed_in: true,
      instance_url: "https://cloud.example.com",
      user_id: "usr_alice",
      locked: false,
      lock_reason: null,
    },
    sync: {
      state: "idle",
      online: true,
      paused: false,
      cursor_seq: 12,
      pending_changes_count: 2,
      active_transfers: 0,
      conflicts_count: 1,
      state_token: 4,
      last_error: null,
    },
    tray_mode: {
      configured_mode: "auto",
      effective_show_generic_tray: true,
      omarchy_active: false,
      omarchy_shell_alive: false,
      leased_plugins: [],
    },
    cache: {
      auto_cache_bytes: 1024 * 1024,
      available_offline_bytes: 2048 * 1024,
      effective_cap_bytes: 10 * 1024 * 1024,
      raw_cap_bytes: 10 * 1024 * 1024,
      filesystem_free_bytes: 50 * 1024 * 1024,
      auto_cache_paused: false,
      offline_items_count: 1,
    },
    updates: null,
  };

  const bridge = {
    calls,
    listeners,
    setSignOutBehavior(b) {
      signOutMode = b;
    },
    async invoke(cmd, args = {}) {
      calls.push({ cmd, args });
      switch (cmd) {
        case "get_initial_state":
          return { initial_tab: "status", home_dir: "/home/alice" };
        case "get_status":
          return statusPayload;
        case "list_offline_items":
          return { cache: statusPayload.cache, items: [] };
        case "list_conflicts":
          return { conflicts: [] };
        case "list_shares":
          return { shares: [] };
        case "get_preferences":
          return {
            launch_at_login: false,
            launch_at_login_available: true,
            auto_cache_cap: { mode: "percent", percent: 20, bytes: null },
            ca_cert_path: null,
            update_check_enabled: true,
            instance_url: "https://cloud.example.com",
            mountpoint: "/home/alice/Outpost Drive",
          };
        case "pick_offline_folder":
          return { path: "/home/alice/Outpost Drive/Projects" };
        case "add_offline_folder":
          return { action: "make_available_offline", affected: 1 };
        case "pick_share_target":
          return { path: "/home/alice/Outpost Drive/Specs/plan.md" };
        case "create_share":
          return {
            share: { id: "shr_new", status: "active", item_name: "plan.md" },
            copyable_url: "https://cloud.example.com/s/newtoken",
          };
        case "sign_out":
          if (args.mode === "standard" && signOutMode === "needs_confirmation") {
            return {
              status: "needs_confirmation",
              pending_changes_count: 2,
              conflicts_count: 1,
              default_export_dir: "/home/alice/Outpost Drive (Unsaved Backup)",
            };
          }
          return { status: "signed_out", message: "Signed out cleanly" };
        default:
          return { ok: true };
      }
    },
    async listen(eventName, cb) {
      listeners.set(eventName, cb);
      return () => listeners.delete(eventName);
    },
  };
  return bridge;
}

test("App controller handles keyboard tab navigation, Escape dismissal, and focus-tab routing", async () => {
  const doc = createFakeDocument();
  const dom = buildHostDom(doc);
  const bridge = makeFakeBridge();

  const app = createOfflineManagerApp({ doc, bridge, storage: null });
  await app.start();

  assert.equal(app.store.getState().activeTab, "status");
  assert.equal(doc.querySelector("#tab-status").getAttribute("aria-selected"), "true");
  assert.equal(doc.querySelector("#panel-status").hasAttribute("hidden"), false);
  assert.equal(doc.querySelector("#panel-offline").hasAttribute("hidden"), true);

  // ArrowRight moves from status -> offline
  dom.tablist.dispatchEvent({ type: "keydown", key: "ArrowRight" });
  assert.equal(app.store.getState().activeTab, "offline");
  assert.equal(doc.querySelector("#tab-offline").getAttribute("aria-selected"), "true");

  // End jumps to preferences
  dom.tablist.dispatchEvent({ type: "keydown", key: "End" });
  assert.equal(app.store.getState().activeTab, "preferences");

  // Home jumps back to status
  dom.tablist.dispatchEvent({ type: "keydown", key: "Home" });
  assert.equal(app.store.getState().activeTab, "status");

  // Single-instance focus-tab event switches directly to conflicts
  bridge.listeners.get("drive://focus-tab")({ payload: "conflicts" });
  assert.equal(app.store.getState().activeTab, "conflicts");
  assert.equal(doc.querySelector("#panel-conflicts").hasAttribute("hidden"), false);

  // Escape when no dialog is open closes the window
  app.handleGlobalKeydown({ key: "Escape" });
  assert.ok(bridge.calls.some((c) => c.cmd === "close_window"));
});

test("App controller blocks Escape window close while modal dialog is open and supports 3-choice sign-out safety warning", async () => {
  const doc = createFakeDocument();
  buildHostDom(doc);
  const bridge = makeFakeBridge();

  const app = createOfflineManagerApp({ doc, bridge, storage: null });
  await app.start();

  app.store.setActiveTab("preferences");
  const signOutBtn = doc.querySelector('[data-action="sign-out"]');
  assert.ok(signOutBtn);
  signOutBtn.click();
  await app.flushPending();

  // Unsaved-changes modal dialog is now open with all 3 ADR-0039 choices
  const dialog = doc.querySelector("dialog[open]");
  assert.ok(dialog, "expected unsaved-changes <dialog> to open");
  assert.ok(dialog.textContent.includes("2 Pending Changes"));
  assert.ok(dialog.textContent.includes("1 unresolved conflict"));

  // Pressing Escape while dialog is open must NOT invoke close_window
  const closeBefore = bridge.calls.filter((c) => c.cmd === "close_window").length;
  app.handleGlobalKeydown({ key: "Escape" });
  const closeAfter = bridge.calls.filter((c) => c.cmd === "close_window").length;
  assert.equal(closeAfter, closeBefore);

  // Click "Export unsaved copies & sign out"
  const exportBtn = dialog.querySelector('[data-action="sign-out-export"]');
  assert.ok(exportBtn);
  exportBtn.click();
  await app.flushPending();

  assert.ok(
    bridge.calls.some((c) => c.cmd === "sign_out" && c.args.mode === "export_unsaved"),
    "expected export_unsaved sign_out call"
  );
});

test("App controller supports Add folder picker and Create Share Link modal with copyable URL", async () => {
  const doc = createFakeDocument();
  buildHostDom(doc);
  const bridge = makeFakeBridge();

  const app = createOfflineManagerApp({ doc, bridge, storage: null });
  await app.start();

  // Offline Manager -> Add folder
  app.store.setActiveTab("offline");
  doc.querySelector('[data-action="add-offline-folder"]').click();
  await app.flushPending();
  assert.ok(
    bridge.calls.some(
      (c) => c.cmd === "add_offline_folder" && c.args.path === "/home/alice/Outpost Drive/Projects"
    )
  );

  // Share Links -> New Share Link dialog
  app.store.setActiveTab("shares");
  doc.querySelector('[data-action="new-share-link"]').click();
  const dialog = doc.querySelector("dialog[open]");
  assert.ok(dialog, "expected Create Share Link <dialog> to open");

  // Accessible name (Finding #17): aria-labelledby must point to a real heading with matching id
  const labelledBy = dialog.getAttribute("aria-labelledby");
  assert.ok(labelledBy && dialog.querySelector(`#${labelledBy}`), "dialog must have accessible title id");

  // Opening a modal dialog must notify Rust to suppress focus-dismissal (Finding #18)
  assert.ok(
    bridge.calls.some((c) => c.cmd === "set_ui_dialog_open" && c.args.open === true),
    "opening HTML dialog must suppress focus dismissal"
  );

  // Pick file via native dialog
  dialog.querySelector('[data-action="pick-share-target"]').click();
  await app.flushPending();

  // Fill label and submit
  dialog.querySelector('[data-field="share-label"]').value = "Design review";
  dialog.querySelector('[data-action="submit-create-share"]').click();
  await app.flushPending();

  const createCall = bridge.calls.find((c) => c.cmd === "create_share");
  assert.ok(createCall, "expected create_share call");
  assert.equal(createCall.args.path, "/home/alice/Outpost Drive/Specs/plan.md");
  assert.equal(createCall.args.label, "Design review");
  assert.ok(
    bridge.calls.some(
      (c) => c.cmd === "copy_text" && c.args.text === "https://cloud.example.com/s/newtoken"
    ),
    "expected created Share Link URL to be copied"
  );
  assert.ok(
    bridge.calls.some((c) => c.cmd === "set_ui_dialog_open" && c.args.open === false),
    "closing HTML dialog must re-enable focus dismissal"
  );
});

test("App controller preserves load errors instead of all-clear, coalesces events without hammering list_shares, and confirms Keep server's", async () => {
  const doc = createFakeDocument();
  buildHostDom(doc);
  const bridge = makeFakeBridge();
  const origInvoke = bridge.invoke;
  let failConflicts = false;

  bridge.invoke = async (cmd, args = {}) => {
    if (cmd === "list_conflicts") {
      bridge.calls.push({ cmd, args });
      if (failConflicts) throw new Error("IPC timeout");
      return {
        conflicts: [
          {
            id: "conf_1",
            item_id: "itm_1",
            local_path: "Notes/a.md",
            local_abs_path: "/home/alice/Outpost Drive/Notes/a.md",
            server_copy_abs_path: "/tmp/conf_1.md",
            local_modified_at: "1798012800",
            server_modified_at: "1798013100",
            reason: "412 version_conflict",
            created_at: 1798013100,
          },
        ],
      };
    }
    return origInvoke(cmd, args);
  };

  const app = createOfflineManagerApp({ doc, bridge, storage: null });
  await app.start();

  // Status burst must NOT trigger list_shares when on status tab (Finding #12)
  const sharesBefore = bridge.calls.filter((c) => c.cmd === "list_shares").length;
  bridge.listeners.get("drive://event")({ payload: { event: "status_changed", data: { state: "syncing" } } });
  bridge.listeners.get("drive://event")({ payload: { event: "status_changed", data: { state: "idle" } } });
  await app.flushPending();
  assert.equal(
    bridge.calls.filter((c) => c.cmd === "list_shares").length,
    sharesBefore,
    "status_changed must not refetch remote Share Links"
  );

  // Conflict load error must show error banner rather than "No sync conflicts" (Finding #9)
  app.store.setActiveTab("conflicts");
  failConflicts = true;
  bridge.listeners.get("drive://event")({ payload: { event: "conflicts_changed", data: { conflicts_count: 1 } } });
  await app.flushPending();
  const panelText = doc.querySelector("#panel-conflicts").textContent;
  assert.ok(panelText.includes("Could not load sync conflicts"));
  assert.ok(!panelText.includes("No sync conflicts"));

  // Destructive "Keep the server's" requires confirmation dialog before calling resolve_conflict (Finding #16)
  failConflicts = false;
  doc.querySelector('[data-action="resolve-keep_server"][data-conflict-id="conf_1"]').click();
  const confirmDialog = doc.querySelector("dialog[open]");
  assert.ok(confirmDialog, "Keep the server's must open a confirmation dialog");
  assert.equal(bridge.calls.filter((c) => c.cmd === "resolve_conflict").length, 0);
  confirmDialog.querySelector('[data-action="confirm-resolve-conflict"]').click();
  await app.flushPending();
  assert.equal(bridge.calls.filter((c) => c.cmd === "resolve_conflict").length, 1);
});

test("App controller dispatches confirm_trash_revoke_shares and cancel_trash_keep_file for trash_impact_hold conflicts", async () => {
  const doc = createFakeDocument();
  buildHostDom(doc);
  const bridge = makeFakeBridge();
  const origInvoke = bridge.invoke;

  bridge.invoke = async (cmd, args = {}) => {
    if (cmd === "list_conflicts") {
      bridge.calls.push({ cmd, args });
      return {
        conflicts: [
          {
            id: "conf_trash_1",
            item_id: "itm_shared_1",
            kind: "trash_impact_hold",
            local_path: "Client/Proposal.pdf",
            active_share_count: 3,
            affected_item_count: 1,
            reason: "trash_share_link_impact",
            created_at: 1798013200,
          },
        ],
      };
    }
    return origInvoke(cmd, args);
  };

  const app = createOfflineManagerApp({ doc, bridge, storage: null });
  await app.start();
  app.store.setActiveTab("conflicts");
  await app.flushPending();

  const confirmBtn = doc.querySelector(
    '[data-action="resolve-confirm_trash_revoke_shares"][data-conflict-id="conf_trash_1"]'
  );
  const keepBtn = doc.querySelector(
    '[data-action="resolve-cancel_trash_keep_file"][data-conflict-id="conf_trash_1"]'
  );
  assert.ok(confirmBtn);
  assert.ok(keepBtn);

  confirmBtn.click();
  await app.flushPending();

  keepBtn.click();
  await app.flushPending();

  const resolveCalls = bridge.calls.filter((c) => c.cmd === "resolve_conflict");
  assert.deepEqual(
    resolveCalls.map((c) => c.args),
    [
      {
        conflictId: "conf_trash_1",
        all: false,
        resolution: "confirm_trash_revoke_shares",
      },
      {
        conflictId: "conf_trash_1",
        all: false,
        resolution: "cancel_trash_keep_file",
      },
    ]
  );
});

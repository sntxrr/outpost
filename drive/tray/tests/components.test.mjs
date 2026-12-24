import assert from "node:assert/strict";
import test from "node:test";

import { createFakeDocument } from "./dom_shim.mjs";
import {
  renderConflictsTab,
  renderOfflineTab,
  renderPreferencesTab,
  renderSharesTab,
  renderStatusTab,
} from "../ui/components.js";

function sampleStatus(overrides = {}) {
  return {
    daemon_pid: 4242,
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
      state: "syncing",
      online: true,
      paused: false,
      cursor_seq: 42,
      pending_changes_count: 3,
      active_transfers: 2,
      conflicts_count: 1,
      state_token: 9,
      last_error: null,
    },
    tray_mode: {
      configured_mode: "auto",
      effective_show_generic_tray: true,
      omarchy_active: false,
      omarchy_shell_alive: false,
      leased_plugins: ["com.tumbleweedlabs.outpost-drive.ui"],
    },
    cache: {
      auto_cache_bytes: 512 * 1024 * 1024,
      available_offline_bytes: 2 * 1024 * 1024 * 1024,
      effective_cap_bytes: 4 * 1024 * 1024 * 1024,
      raw_cap_bytes: 4 * 1024 * 1024 * 1024,
      filesystem_free_bytes: 20 * 1024 * 1024 * 1024,
      auto_cache_paused: false,
      offline_items_count: 2,
    },
    updates: null,
    ...overrides,
  };
}

test("Status tab renders sync progress, pause/resume toggle, errors, and all 3 update/compatibility banner severities", () => {
  const doc = createFakeDocument();
  const root = doc.createElement("div");
  const actions = [];

  const status = sampleStatus({
    sync: {
      ...sampleStatus().sync,
      last_error: "Temporary network timeout",
    },
    updates: {
      compatibility: {
        state: "client_too_old",
        sync_paused: true,
        client_protocol_revision: 1,
        min_drive_protocol_revision: 2,
        headline: "Update Outpost Drive",
        detail: "This version is too old (HTTP 426 app_too_old). Local files are untouched.",
        missing_capabilities: [],
      },
      update: {
        state: "update_available",
        current_version: "0.1.0",
        latest_version: "0.2.0",
        release_tag: "drive-v0.2.0",
        release_url: "https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.2.0",
        check_enabled_locally: true,
      },
      severity: "blocking",
      banner_headline: "Update Outpost Drive",
      banner_detail: "This version is too old (HTTP 426 app_too_old). Local files are untouched.",
      action_url: "https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.2.0",
    },
  });

  renderStatusTab(
    doc,
    root,
    { status, homeDir: "/home/alice", daemonConnected: true, daemonError: null, busyAction: null },
    {
      onTogglePause: (pause) => actions.push({ type: "pause", pause }),
      onSyncNow: () => actions.push({ type: "sync_now" }),
      onOpenMount: () => actions.push({ type: "open_mount" }),
      onOpenConflicts: () => actions.push({ type: "open_conflicts" }),
      onOpenReleaseUrl: (url) => actions.push({ type: "release", url }),
      onSignIn: () => actions.push({ type: "sign_in" }),
    }
  );

  const text = root.textContent;
  assert.ok(text.includes("Syncing"));
  assert.ok(text.includes("2 active transfers"));
  assert.ok(text.includes("3 Pending Changes"));
  assert.ok(text.includes("Temporary network timeout"));
  assert.ok(text.includes("Update Outpost Drive"));
  assert.ok(text.includes("426 app_too_old"));
  assert.ok(!text.includes("outbound queue"), "must never use forbidden vocabulary");

  const pauseBtn = root.querySelector('[data-action="toggle-pause"]');
  assert.ok(pauseBtn);
  pauseBtn.click();
  assert.deepEqual(actions[0], { type: "pause", pause: true });

  const releaseBtn = root.querySelector('[data-action="open-release"]');
  assert.ok(releaseBtn);
  releaseBtn.click();
  assert.deepEqual(actions[1], {
    type: "release",
    url: "https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.2.0",
  });

  // Also test warning severity (warn_drive_protocol_revision) and info severity (opt-out GitHub update)
  const warnStatus = sampleStatus({
    updates: {
      compatibility: { state: "update_recommended", sync_paused: false, missing_capabilities: [] },
      update: { state: "up_to_date", current_version: "0.1.0", check_enabled_locally: true },
      severity: "warning",
      banner_headline: "Update Outpost Drive",
      banner_detail: "Server recommends protocol revision >= 2 soon.",
      action_url: "https://github.com/tumbleweedlabs/outpost/releases",
    },
  });
  renderStatusTab(doc, root, { status: warnStatus, homeDir: "/home/alice", daemonConnected: true }, {});
  assert.ok(root.querySelector(".banner-warning"));
  assert.ok(root.textContent.includes("protocol revision >= 2"));

  const infoStatus = sampleStatus({
    updates: {
      compatibility: { state: "compatible", sync_paused: false, missing_capabilities: [] },
      update: {
        state: "update_available",
        current_version: "0.1.0",
        latest_version: "0.2.0",
        check_enabled_locally: true,
      },
      severity: "info",
      banner_headline: "Update Outpost Drive",
      banner_detail: "Outpost Drive 0.2.0 is available (installed: 0.1.0). Update using your package manager.",
      action_url: "https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.2.0",
    },
  });
  renderStatusTab(doc, root, { status: infoStatus, homeDir: "/home/alice", daemonConnected: true }, {});
  assert.ok(root.querySelector(".banner-info"));
  assert.ok(root.textContent.includes("0.2.0 is available"));
});

test("Offline Manager tab renders Available Offline vs auto-cache breakdown, Add folder picker, and per-item/global Free Up Space", () => {
  const doc = createFakeDocument();
  const root = doc.createElement("div");
  const actions = [];

  const state = {
    status: sampleStatus(),
    cache: sampleStatus().cache,
    offlineItems: [
      {
        path: "/home/alice/Outpost Drive/Notes",
        rel_path: "Notes",
        kind: "folder",
        sync_state: "available_offline",
        display_label: "Available Offline",
        available_offline: true,
        has_pending_changes: false,
        size_bytes: 150 * 1024 * 1024,
      },
      {
        path: "/home/alice/Outpost Drive/<img src=x onerror=alert(1)>.md",
        rel_path: "<img src=x onerror=alert(1)>.md",
        kind: "file",
        sync_state: "pending_changes",
        display_label: "Pending Changes",
        available_offline: true,
        has_pending_changes: true,
        size_bytes: 4096,
      },
    ],
    busyAction: null,
  };

  renderOfflineTab(doc, root, state, {
    onAddFolder: () => actions.push({ type: "add_folder" }),
    onFreeUpSpaceItem: (p) => actions.push({ type: "free_item", path: p }),
    onFreeUpSpaceGlobal: () => actions.push({ type: "free_global" }),
  });

  const text = root.textContent;
  assert.ok(text.includes("Available Offline"));
  assert.ok(text.includes("2.0 GiB"));
  assert.ok(text.includes("512.0 MiB"));
  assert.ok(text.includes("4.0 GiB"));
  assert.ok(text.includes("Add folder"));
  assert.ok(text.includes("Free Up Space"));
  // XSS check: malicious filename is literal text, never an <img> element!
  assert.equal(root.querySelectorAll("img").length, 0);
  assert.ok(text.includes("<img src=x onerror=alert(1)>.md"));
  assert.ok(!text.toLowerCase().includes("pinned"), "must never say pinned");

  const addBtn = root.querySelector('[data-action="add-offline-folder"]');
  addBtn.click();
  const globalFreeBtn = root.querySelector('[data-action="free-up-space-global"]');
  globalFreeBtn.click();

  const itemBtns = root.querySelectorAll('[data-action="free-up-space-item"]');
  assert.equal(itemBtns.length, 2);
  assert.equal(itemBtns[0].disabled, false);
  assert.equal(itemBtns[1].disabled, true, "item with Pending Changes must disable Free Up Space");
  itemBtns[0].click();

  assert.deepEqual(actions, [
    { type: "add_folder" },
    { type: "free_global" },
    { type: "free_item", path: "/home/alice/Outpost Drive/Notes" },
  ]);
});

test("Conflicts tab renders timestamps, device attribution, open mine/server buttons, and per-item + bulk resolutions", () => {
  const doc = createFakeDocument();
  const root = doc.createElement("div");
  const actions = [];

  const conflicts = [
    {
      id: "conf_1",
      item_id: "itm_1",
      local_path: "Specs/<script>alert(1)</script>.md",
      local_abs_path: "/home/alice/Outpost Drive/Specs/<script>alert(1)</script>.md",
      server_copy_path: "conflicts/conf_1.md",
      server_copy_abs_path: "/home/alice/.local/share/outpost-drive/acct/conflicts/conf_1.md",
      local_modified_at: "1798012800",
      server_modified_at: "1798013100",
      server_device_name: "ThinkPad X1",
      server_source: "drive",
      reason: "Modified on another device while offline",
      created_at: 1798013100,
    },
    {
      id: "conf_2",
      item_id: "itm_2",
      local_path: "Budget.xlsx",
      local_abs_path: "/home/alice/Outpost Drive/Budget.xlsx",
      server_copy_path: null,
      server_copy_abs_path: null,
      local_modified_at: "2026-12-23T09:00:00Z",
      server_modified_at: "2026-12-23T09:10:00Z",
      server_device_name: "Firefox",
      server_source: "web",
      reason: "Version conflict (412)",
      created_at: 1798017000,
    },
  ];

  renderConflictsTab(
    doc,
    root,
    { conflicts, status: sampleStatus(), busyAction: null },
    {
      onOpenVersion: (id, side) => actions.push({ type: "open", id, side }),
      onResolveOne: (id, resolution) => actions.push({ type: "resolve_one", id, resolution }),
      onResolveAll: (resolution) => actions.push({ type: "resolve_all", resolution }),
    }
  );

  // XSS safety: no <script> elements created
  assert.equal(root.querySelectorAll("script").length, 0);
  assert.ok(root.textContent.includes("<script>alert(1)</script>.md"));
  assert.ok(root.textContent.includes("ThinkPad X1 (Outpost Drive)"));
  assert.ok(root.textContent.includes("Firefox (Web)"));
  // Unix-seconds strings from daemon must NEVER render as raw digits!
  assert.ok(!root.textContent.includes("1798012800"));
  assert.ok(!root.textContent.includes("1798013100"));
  assert.ok(root.textContent.includes("2026"));

  // Open mine / server
  root.querySelector('[data-action="open-mine"][data-conflict-id="conf_1"]').click();
  root.querySelector('[data-action="open-server"][data-conflict-id="conf_1"]').click();
  const missingServerBtn = root.querySelector('[data-action="open-server"][data-conflict-id="conf_2"]');
  assert.equal(missingServerBtn.disabled, true);

  // Per-item resolution
  root.querySelector('[data-action="resolve-keep_mine"][data-conflict-id="conf_1"]').click();
  root.querySelector('[data-action="resolve-keep_server"][data-conflict-id="conf_1"]').click();
  root.querySelector('[data-action="resolve-keep_both"][data-conflict-id="conf_1"]').click();

  // Bulk resolution
  root.querySelector('[data-action="bulk-keep_mine"]').click();
  root.querySelector('[data-action="bulk-keep_server"]').click();
  root.querySelector('[data-action="bulk-keep_both"]').click();

  assert.deepEqual(actions, [
    { type: "open", id: "conf_1", side: "mine" },
    { type: "open", id: "conf_1", side: "server" },
    { type: "resolve_one", id: "conf_1", resolution: "keep_mine" },
    { type: "resolve_one", id: "conf_1", resolution: "keep_server" },
    { type: "resolve_one", id: "conf_1", resolution: "keep_both" },
    { type: "resolve_all", resolution: "keep_mine" },
    { type: "resolve_all", resolution: "keep_server" },
    { type: "resolve_all", resolution: "keep_both" },
  ]);
});

test("Conflicts tab renders Share-Link Trash-impact holds with danger confirm and keep-file buttons instead of Keep mine/server/both", () => {
  const doc = createFakeDocument();
  const root = doc.createElement("div");
  const actions = [];

  const trashHolds = [
    {
      id: "conf_trash_kind",
      item_id: "itm_trash_1",
      kind: "trash_impact_hold",
      local_path: "Shared/Quarterly Plan.pdf",
      active_share_count: 2,
      affected_item_count: 1,
      reason: "trash_share_link_impact",
      created_at: 1798017100,
    },
    {
      id: "conf_trash_reason",
      item_id: "itm_trash_2",
      local_path: "Shared/Team Folder",
      active_share_count: 1,
      affected_item_count: 4,
      reason: "trash_share_link_impact",
      created_at: 1798017200,
    },
  ];

  renderConflictsTab(
    doc,
    root,
    { conflicts: trashHolds, status: sampleStatus(), busyAction: null },
    {
      onResolveOne: (id, resolution, localPath) =>
        actions.push({ type: "resolve_one", id, resolution, localPath }),
      onResolveAll: (resolution) => actions.push({ type: "resolve_all", resolution }),
    }
  );

  // Bulk Keep mine / Keep server's / Keep both must NOT render when only trash-impact holds exist.
  assert.equal(root.querySelector('[data-action="bulk-keep_mine"]'), null);
  assert.equal(root.querySelector('[data-action="bulk-keep_server"]'), null);
  assert.equal(root.querySelector('[data-action="bulk-keep_both"]'), null);

  // Standard 3-way buttons must NOT render on trash-impact hold cards.
  assert.equal(root.querySelector('[data-action="resolve-keep_mine"]'), null);
  assert.equal(root.querySelector('[data-action="resolve-keep_server"]'), null);
  assert.equal(root.querySelector('[data-action="resolve-keep_both"]'), null);

  assert.ok(root.textContent.includes("2 active Share Links"));
  assert.ok(root.textContent.includes("1 active Share Link across 4 items"));

  const confirmBtn = root.querySelector(
    '[data-action="resolve-confirm_trash_revoke_shares"][data-conflict-id="conf_trash_kind"]'
  );
  const keepBtn = root.querySelector(
    '[data-action="resolve-cancel_trash_keep_file"][data-conflict-id="conf_trash_reason"]'
  );
  assert.ok(confirmBtn, "expected Move to Trash & revoke Share Links button");
  assert.equal(confirmBtn.textContent, "Move to Trash & revoke Share Links");
  assert.ok(confirmBtn.className.includes("btn-danger"), "confirm trash button must be danger-toned");
  assert.ok(keepBtn, "expected Keep file button");
  assert.equal(keepBtn.textContent, "Keep file");

  confirmBtn.click();
  keepBtn.click();

  assert.deepEqual(actions, [
    {
      type: "resolve_one",
      id: "conf_trash_kind",
      resolution: "confirm_trash_revoke_shares",
      localPath: "Shared/Quarterly Plan.pdf",
    },
    {
      type: "resolve_one",
      id: "conf_trash_reason",
      resolution: "cancel_trash_keep_file",
      localPath: "Shared/Team Folder",
    },
  ]);
});

test("Share Links tab renders active shares with copy & revoke and new Share Link trigger", () => {
  const doc = createFakeDocument();
  const root = doc.createElement("div");
  const actions = [];

  const shares = [
    {
      id: "shr_1",
      item_id: "itm_1",
      item_name: "Quarterly Report.pdf",
      item_path: "Docs/Quarterly Report.pdf",
      label: "Board preview",
      status: "active",
      url: "/s/opaqueToken123",
      can_copy: true,
      password_protected: true,
      view_count: 5,
      download_count: 2,
      expires_at: "2027-01-01T00:00:00Z",
      created_at: "2026-12-20T00:00:00Z",
    },
  ];

  renderSharesTab(
    doc,
    root,
    { shares, sharesLifecycle: "current", status: sampleStatus(), busyAction: null },
    {
      onCreateShareDialog: () => actions.push({ type: "open_create" }),
      onCopyShareUrl: (url) => actions.push({ type: "copy", url }),
      onRevokeShare: (share) => actions.push({ type: "revoke", id: share.id }),
      onSwitchLifecycle: (lc) => actions.push({ type: "lifecycle", lc }),
    }
  );

  assert.ok(root.textContent.includes("Quarterly Report.pdf"));
  assert.ok(root.textContent.includes("Board preview"));
  assert.ok(root.textContent.includes("Password protected"));

  root.querySelector('[data-action="new-share-link"]').click();
  root.querySelector('[data-action="copy-share"]').click();
  root.querySelector('[data-action="revoke-share"]').click();

  assert.deepEqual(actions, [
    { type: "open_create" },
    { type: "copy", url: "https://cloud.example.com/s/opaqueToken123" },
    { type: "revoke", id: "shr_1" },
  ]);
});

test("Preferences tab exposes launch-at-login, auto-cache cap, custom CA cert pin, open mount/browser, and browser OAuth sign-in/sign-out without password form", () => {
  const doc = createFakeDocument();
  const root = doc.createElement("div");
  const actions = [];

  const preferences = {
    launch_at_login: true,
    launch_at_login_available: true,
    auto_cache_cap: { mode: "percent", percent: 20, bytes: null },
    ca_cert_path: "/etc/ssl/outpost-ca.pem",
    update_check_enabled: true,
    instance_url: "https://cloud.example.com",
    mountpoint: "/home/alice/Outpost Drive",
  };

  renderPreferencesTab(
    doc,
    root,
    { preferences, status: sampleStatus(), themeMode: "system", homeDir: "/home/alice", busyAction: null },
    {
      onToggleLaunchAtLogin: (v) => actions.push({ type: "launch_at_login", v }),
      onSaveAutoCacheCap: (cap) => actions.push({ type: "cap", cap }),
      onPickCaCert: () => actions.push({ type: "pick_ca" }),
      onClearCaCert: () => actions.push({ type: "clear_ca" }),
      onToggleUpdateCheck: (v) => actions.push({ type: "updates", v }),
      onSetThemeMode: (mode) => actions.push({ type: "theme", mode }),
      onOpenMount: () => actions.push({ type: "open_mount" }),
      onOpenBrowser: () => actions.push({ type: "open_browser" }),
      onSignIn: () => actions.push({ type: "sign_in" }),
      onSignOut: () => actions.push({ type: "sign_out" }),
    }
  );

  // Must NEVER render a custom password login input or an ignore-TLS toggle!
  const passwordInputs = root.querySelectorAll('input[type="password"]');
  assert.equal(passwordInputs.length, 0, "Preferences must never include a custom password login form");
  assert.ok(!root.textContent.toLowerCase().includes("ignore tls"));

  assert.ok(root.textContent.includes("/etc/ssl/outpost-ca.pem"));
  assert.ok(root.textContent.includes("~/Outpost Drive"));

  root.querySelector('[data-action="pick-ca-cert"]').click();
  root.querySelector('[data-action="clear-ca-cert"]').click();
  root.querySelector('[data-action="open-mount"]').click();
  root.querySelector('[data-action="open-browser"]').click();
  root.querySelector('[data-action="sign-out"]').click();

  assert.deepEqual(actions, [
    { type: "pick_ca" },
    { type: "clear_ca" },
    { type: "open_mount" },
    { type: "open_browser" },
    { type: "sign_out" },
  ]);

  // Signed-out state shows browser OAuth sign-in button (still zero password inputs)
  const signedOutStatus = sampleStatus({
    account: { signed_in: false, instance_url: null, user_id: null, locked: false, lock_reason: null },
    sync: { ...sampleStatus().sync, state: "signed_out" },
  });
  renderPreferencesTab(
    doc,
    root,
    { preferences, status: signedOutStatus, themeMode: "dark", homeDir: "/home/alice", busyAction: null },
    { onSignIn: () => actions.push({ type: "sign_in_oauth" }) }
  );
  assert.equal(root.querySelectorAll('input[type="password"]').length, 0);
  root.querySelector('[data-action="sign-in"]').click();
  assert.deepEqual(actions[actions.length - 1], { type: "sign_in_oauth" });

  // Locked account state exposes BOTH Sign in with browser AND Sign out (for Export/Discard recovery!)
  const lockedStatus = sampleStatus({
    account: {
      signed_in: false,
      instance_url: "https://cloud.example.com",
      user_id: "usr_alice",
      locked: true,
      lock_reason: "password_changed",
    },
    sync: { ...sampleStatus().sync, state: "locked" },
  });
  renderPreferencesTab(
    doc,
    root,
    { preferences, status: lockedStatus, themeMode: "dark", homeDir: "/home/alice", busyAction: null },
    {
      onSignIn: () => actions.push({ type: "locked_sign_in" }),
      onSignOut: () => actions.push({ type: "locked_sign_out" }),
    }
  );
  assert.ok(root.querySelector('[data-action="sign-in"]'), "locked account must offer Sign in");
  assert.ok(root.querySelector('[data-action="sign-out"]'), "locked account must offer Sign out");
});

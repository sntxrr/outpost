// Application controller & native <dialog> modals for Outpost Drive Offline Manager.

import {
  renderConflictsTab,
  renderOfflineTab,
  renderPreferencesTab,
  renderSharesTab,
  renderStatusTab,
} from "./components.js";
import { computeExpiryIso, formatBytes } from "./format.js";
import { createIpcClient } from "./ipcClient.js";
import { applyThemeToDocument, createAppStore, normalizeTab, VALID_TABS } from "./state.js";

function makeEl(doc, tag, opts = {}, children = []) {
  const node = doc.createElement(tag);
  if (opts.className) node.className = opts.className;
  if (opts.type) node.setAttribute("type", opts.type);
  if (opts.text !== undefined && opts.text !== null) node.textContent = String(opts.text);
  if (opts.attrs) {
    for (const [k, v] of Object.entries(opts.attrs)) {
      if (v !== undefined && v !== null) node.setAttribute(k, String(v));
    }
  }
  if (opts.value !== undefined) node.value = String(opts.value);
  if (opts.onClick) node.addEventListener("click", opts.onClick);
  for (const c of children) {
    if (c !== null && c !== undefined && c !== false) {
      node.appendChild(typeof c === "string" ? doc.createTextNode(c) : c);
    }
  }
  return node;
}

/**
 * Creates and wires the Offline Manager UI application controller.
 * @param {{ doc: Document, bridge?: any, storage?: Storage | null }} opts
 */
export function createOfflineManagerApp({ doc, bridge, storage = null }) {
  const client = createIpcClient(bridge);
  let initialTheme = "system";
  if (storage) {
    try {
      const stored = storage.getItem("outpost-drive-color-scheme");
      if (stored === "light" || stored === "dark") {
        initialTheme = stored;
      }
    } catch {
      // Ignore storage access errors.
    }
  }

  const store = createAppStore({ initialTab: "status", themeMode: initialTheme });
  const unsubscribers = [];
  const pendingPromises = new Set();

  function track(promise) {
    const wrapped = Promise.resolve(promise).finally(() => {
      pendingPromises.delete(wrapped);
    });
    pendingPromises.add(wrapped);
    return wrapped;
  }

  async function flushPending() {
    while (pendingPromises.size > 0) {
      await Promise.all([...pendingPromises]);
    }
  }

  function errorMessage(err) {
    if (!err) return "Unexpected error";
    if (typeof err === "string") return err;
    if (typeof err.message === "string" && err.message) return err.message;
    return String(err);
  }

  function clearDialogs() {
    const host = doc.querySelector("#dialog-host");
    if (!host) return;
    for (const dlg of host.querySelectorAll("dialog[open]")) {
      dlg.close?.("");
    }
    host.replaceChildren();
  }

  function openModalDialog(dialogEl) {
    const host = doc.querySelector("#dialog-host");
    if (!host) return;
    clearDialogs();
    host.appendChild(dialogEl);
    dialogEl.addEventListener("close", () => {
      dialogEl.returnValue = "";
      host.replaceChildren();
    });
    dialogEl.showModal();
  }

  async function refreshAll() {
    try {
      const status = await client.getStatus();
      store.patch({
        daemonConnected: true,
        daemonError: null,
        status,
        cache: status.cache ?? store.getState().cache,
      });
    } catch (err) {
      store.patch({
        daemonConnected: false,
        daemonError: errorMessage(err),
      });
    }

    await Promise.all([refreshOffline(), refreshConflicts(), refreshShares(), refreshPreferences()]);
  }

  async function refreshOffline() {
    try {
      const res = await client.listOfflineItems();
      store.patch({
        cache: res.cache ?? store.getState().cache,
        offlineItems: Array.isArray(res.items) ? res.items : [],
      });
    } catch {
      // Daemon may be signed out or unreachable; Status banner surfaces the reason.
    }
  }

  async function refreshConflicts() {
    try {
      const res = await client.listConflicts();
      store.patch({
        conflicts: Array.isArray(res.conflicts) ? res.conflicts : [],
      });
    } catch {
      store.patch({ conflicts: [] });
    }
  }

  async function refreshShares(lifecycle = store.getState().sharesLifecycle) {
    try {
      const res = await client.listShares(lifecycle);
      store.patch({
        sharesLifecycle: lifecycle,
        shares: Array.isArray(res.shares) ? res.shares : [],
      });
    } catch {
      store.patch({ sharesLifecycle: lifecycle, shares: [] });
    }
  }

  async function refreshPreferences() {
    try {
      const preferences = await client.getPreferences();
      store.patch({ preferences });
    } catch {
      // Ignore if preferences cannot be read yet.
    }
  }

  async function runBusyAction(name, fn) {
    store.patch({ busyAction: name });
    try {
      return await fn();
    } catch (err) {
      store.setNotice("err", errorMessage(err));
      return null;
    } finally {
      store.patch({ busyAction: null });
    }
  }

  function openCreateShareDialog() {
    let selectedPath = "";
    const pathDisplay = makeEl(doc, "p", {
      className: "mono-path truncate",
      text: "No file or folder chosen yet",
      attrs: { "data-field": "share-path-display" },
    });
    const labelInput = makeEl(doc, "input", {
      type: "text",
      className: "text-input",
      attrs: {
        "data-field": "share-label",
        maxlength: "128",
        placeholder: "Optional label (e.g. Client review)",
      },
    });
    const expirySelect = makeEl(
      doc,
      "select",
      {
        className: "select-input",
        value: "never",
        attrs: { "data-field": "share-expiry", "aria-label": "Link expiration" },
      },
      [
        makeEl(doc, "option", { value: "never", text: "Never expires" }),
        makeEl(doc, "option", { value: "24h", text: "Expires in 24 hours" }),
        makeEl(doc, "option", { value: "7d", text: "Expires in 7 days" }),
        makeEl(doc, "option", { value: "30d", text: "Expires in 30 days" }),
      ]
    );
    expirySelect.value = "never";

    const passwordInput = makeEl(doc, "input", {
      type: "password",
      className: "text-input",
      attrs: {
        "data-field": "share-password",
        autocomplete: "new-password",
        placeholder: "Optional link password (min 8 chars)",
      },
    });

    const validationEl = makeEl(doc, "p", { className: "inline-error", text: "" });

    const dialog = makeEl(
      doc,
      "dialog",
      { className: "modal-dialog", attrs: { "aria-labelledby": "create-share-title" } },
      [
        makeEl(doc, "h1", { id: "create-share-title", className: "dialog-title", text: "New Share Link" }),
        makeEl(doc, "div", { className: "dialog-body" }, [
          makeEl(doc, "div", { className: "field-group" }, [
            makeEl(doc, "span", { className: "field-label", text: "File or folder in Outpost Drive" }),
            pathDisplay,
            makeEl(doc, "div", { className: "action-row" }, [
              makeEl(doc, "button", {
                type: "button",
                className: "btn btn-sm btn-secondary",
                text: "Choose file…",
                attrs: { "data-action": "pick-share-target", autofocus: "" },
                onClick: () =>
                  track(
                    (async () => {
                      const picked = await client.pickShareTarget();
                      if (picked && picked.path) {
                        selectedPath = picked.path;
                        pathDisplay.textContent = picked.path;
                        validationEl.textContent = "";
                      }
                    })()
                  ),
              }),
              makeEl(doc, "button", {
                type: "button",
                className: "btn btn-sm btn-secondary",
                text: "Choose folder…",
                attrs: { "data-action": "pick-share-folder" },
                onClick: () =>
                  track(
                    (async () => {
                      const picked = await client.pickShareFolder();
                      if (picked && picked.path) {
                        selectedPath = picked.path;
                        pathDisplay.textContent = picked.path;
                        validationEl.textContent = "";
                      }
                    })()
                  ),
              }),
            ]),
          ]),
          makeEl(doc, "label", { className: "field-group" }, [
            makeEl(doc, "span", { className: "field-label", text: "Label" }),
            labelInput,
          ]),
          makeEl(doc, "label", { className: "field-group" }, [
            makeEl(doc, "span", { className: "field-label", text: "Expiration" }),
            expirySelect,
          ]),
          makeEl(doc, "label", { className: "field-group" }, [
            makeEl(doc, "span", { className: "field-label", text: "Optional password" }),
            passwordInput,
          ]),
          validationEl,
        ]),
        makeEl(doc, "div", { className: "dialog-actions" }, [
          makeEl(doc, "button", {
            type: "button",
            className: "btn btn-sm btn-ghost",
            text: "Cancel",
            onClick: () => dialog.close("cancel"),
          }),
          makeEl(doc, "button", {
            type: "button",
            className: "btn btn-sm btn-primary",
            text: "Create & copy link",
            attrs: { "data-action": "submit-create-share" },
            onClick: () =>
              track(
                (async () => {
                  if (!selectedPath) {
                    validationEl.textContent = "Choose a file or folder inside Outpost Drive first.";
                    return;
                  }
                  const pw = passwordInput.value;
                  if (pw && pw.length < 8) {
                    validationEl.textContent = "Share Link password must be at least 8 characters.";
                    return;
                  }
                  const res = await runBusyAction("create_share", () =>
                    client.createShare({
                      path: selectedPath,
                      label: labelInput.value.trim() || null,
                      expiresAt: computeExpiryIso(expirySelect.value),
                      password: pw || null,
                    })
                  );
                  if (res) {
                    dialog.close("created");
                    if (res.copyable_url) {
                      try {
                        await client.copyText(res.copyable_url);
                        store.setNotice("ok", "Share Link created and copied to clipboard.");
                      } catch {
                        store.setNotice("ok", "Share Link created.");
                      }
                    } else {
                      store.setNotice("ok", "Share Link created.");
                    }
                    await refreshShares();
                  }
                })()
              ),
          }),
        ]),
      ]
    );

    openModalDialog(dialog);
  }

  function openRevokeShareDialog(share) {
    const dialog = makeEl(
      doc,
      "dialog",
      { className: "modal-dialog", attrs: { "aria-labelledby": "revoke-share-title" } },
      [
        makeEl(doc, "h1", { id: "revoke-share-title", className: "dialog-title", text: "Revoke Share Link?" }),
        makeEl(doc, "p", {
          className: "muted",
          text: `Anyone with this link to "${share.item_name || share.item_path || share.id}" will immediately lose access.`,
        }),
        makeEl(doc, "div", { className: "dialog-actions" }, [
          makeEl(doc, "button", {
            type: "button",
            className: "btn btn-sm btn-secondary",
            text: "Cancel",
            attrs: { autofocus: "" },
            onClick: () => dialog.close("cancel"),
          }),
          makeEl(doc, "button", {
            type: "button",
            className: "btn btn-sm btn-danger",
            text: "Revoke link",
            attrs: { "data-action": "confirm-revoke-share" },
            onClick: () =>
              track(
                (async () => {
                  const res = await runBusyAction("revoke_share", () =>
                    client.revokeShare(share.id)
                  );
                  if (res) {
                    dialog.close("revoked");
                    store.setNotice("ok", "Share Link revoked.");
                    await refreshShares();
                  }
                })()
              ),
          }),
        ]),
      ]
    );
    openModalDialog(dialog);
  }

  function openSignOutSafetyDialog(details) {
    const parts = [];
    if (details.pending_changes_count > 0) {
      parts.push(
        details.pending_changes_count === 1
          ? "1 Pending Change"
          : `${details.pending_changes_count} Pending Changes`
      );
    }
    if (details.conflicts_count > 0) {
      parts.push(
        details.conflicts_count === 1
          ? "1 unresolved conflict"
          : `${details.conflicts_count} unresolved conflicts`
      );
    }
    const exportDir = details.default_export_dir || "~/Outpost Drive (Unsaved Backup)";

    const dialog = makeEl(
      doc,
      "dialog",
      { className: "modal-dialog", attrs: { "aria-labelledby": "sign-out-safety-title" } },
      [
        makeEl(doc, "h1", {
          id: "sign-out-safety-title",
          className: "dialog-title",
          text: "Unsaved changes in Outpost Drive",
        }),
        makeEl(doc, "p", {
          className: "muted",
          text: `You have ${parts.join(" and ")} that have not finished syncing. Choose how to proceed:`,
        }),
        makeEl(doc, "p", {
          className: "muted-sm",
          text: `Export saves copies to ${exportDir} before signing out and wiping local Drive caches.`,
        }),
        makeEl(doc, "div", { className: "dialog-actions dialog-actions-stack" }, [
          makeEl(doc, "button", {
            type: "button",
            className: "btn btn-sm btn-primary",
            text: "Wait to sync",
            attrs: { "data-action": "sign-out-wait", autofocus: "" },
            onClick: () => {
              dialog.close("wait");
              track(
                runBusyAction("sync_control", () => client.syncControl("sync_now")).then(() =>
                  refreshAll()
                )
              );
            },
          }),
          makeEl(doc, "button", {
            type: "button",
            className: "btn btn-sm btn-secondary",
            text: "Export unsaved copies & sign out",
            attrs: { "data-action": "sign-out-export" },
            onClick: () =>
              track(
                (async () => {
                  const res = await runBusyAction("sign_out", () =>
                    client.signOut("export_unsaved")
                  );
                  if (res) {
                    dialog.close("exported");
                    store.setNotice("ok", res.message || "Exported unsaved copies and signed out.");
                    await refreshAll();
                  }
                })()
              ),
          }),
          makeEl(doc, "button", {
            type: "button",
            className: "btn btn-sm btn-danger",
            text: "Discard & sign out",
            attrs: { "data-action": "sign-out-discard" },
            onClick: () =>
              track(
                (async () => {
                  const res = await runBusyAction("sign_out", () => client.signOut("discard"));
                  if (res) {
                    dialog.close("discarded");
                    store.setNotice("ok", res.message || "Signed out.");
                    await refreshAll();
                  }
                })()
              ),
          }),
        ]),
      ]
    );
    openModalDialog(dialog);
  }

  function openBrowserSignInDialog() {
    const existingUrl =
      store.getState().preferences?.instance_url ||
      store.getState().status?.account?.instance_url ||
      "";
    const urlInput = makeEl(doc, "input", {
      type: "url",
      className: "text-input",
      value: existingUrl,
      attrs: {
        "data-field": "signin-instance-url",
        placeholder: "https://outpost.example.com",
        autofocus: "",
      },
    });
    const errEl = makeEl(doc, "p", { className: "inline-error", text: "" });

    const dialog = makeEl(
      doc,
      "dialog",
      { className: "modal-dialog", attrs: { "aria-labelledby": "signin-title" } },
      [
        makeEl(doc, "h1", { id: "signin-title", className: "dialog-title", text: "Sign in with browser" }),
        makeEl(doc, "p", {
          className: "muted",
          text: "Outpost Drive opens your browser using OAuth/PKCE. Your password is never entered in this app.",
        }),
        makeEl(doc, "label", { className: "field-group" }, [
          makeEl(doc, "span", { className: "field-label", text: "Outpost Instance URL" }),
          urlInput,
        ]),
        errEl,
        makeEl(doc, "div", { className: "dialog-actions" }, [
          makeEl(doc, "button", {
            type: "button",
            className: "btn btn-sm btn-ghost",
            text: "Cancel",
            onClick: () => dialog.close("cancel"),
          }),
          makeEl(doc, "button", {
            type: "button",
            className: "btn btn-sm btn-primary",
            text: "Continue in browser",
            attrs: { "data-action": "confirm-browser-signin" },
            onClick: () =>
              track(
                (async () => {
                  const trimmed = urlInput.value.trim();
                  if (!trimmed) {
                    errEl.textContent = "Enter your Outpost Instance URL (https://…).";
                    return;
                  }
                  const res = await runBusyAction("sign_in", () =>
                    client.signInWithBrowser(trimmed)
                  );
                  if (res) {
                    dialog.close("started");
                    store.setNotice("info", res.message || "Browser sign-in started.");
                  }
                })()
              ),
          }),
        ]),
      ]
    );
    openModalDialog(dialog);
  }

  const handlers = {
    onTogglePause(pause) {
      track(
        runBusyAction("sync_control", () => client.syncControl(pause ? "pause" : "resume")).then(
          async (res) => {
            if (res) {
              store.setNotice("info", res.message || (pause ? "Sync paused" : "Sync resumed"));
              await refreshAll();
            }
          }
        )
      );
    },
    onSyncNow() {
      track(
        runBusyAction("sync_control", () => client.syncControl("sync_now")).then(async (res) => {
          if (res) {
            store.setNotice("info", res.message || "Sync triggered");
            await refreshAll();
          }
        })
      );
    },
    onOpenMount() {
      track(runBusyAction("open_mount", () => client.openMountFolder()));
    },
    onOpenBrowser() {
      track(runBusyAction("open_browser", () => client.openDriveInBrowser()));
    },
    onOpenConflicts() {
      store.setActiveTab("conflicts");
      track(refreshConflicts());
    },
    onOpenReleaseUrl(url) {
      track(runBusyAction("open_release", () => client.openReleaseUrl(url)));
    },
    onAddFolder() {
      track(
        (async () => {
          const picked = await client.pickOfflineFolder();
          if (!picked || !picked.path) return;
          const res = await runBusyAction("add_offline_folder", () =>
            client.addOfflineFolder(picked.path)
          );
          if (res) {
            store.setNotice("ok", "Folder marked Available Offline.");
            await refreshAll();
          }
        })()
      );
    },
    onFreeUpSpaceItem(itemPath) {
      track(
        runBusyAction("free_up_space", () => client.freeUpSpace(itemPath)).then(async (res) => {
          if (res) {
            store.setNotice("ok", `Freed ${formatBytes(res.freed_bytes)} and removed Available Offline.`);
            await refreshAll();
          }
        })
      );
    },
    onFreeUpSpaceGlobal() {
      track(
        runBusyAction("free_up_space", () => client.freeUpSpace(null)).then(async (res) => {
          if (res) {
            store.setNotice(
              "ok",
              `Freed ${formatBytes(res.freed_bytes)} of auto-cache (Available Offline kept).`
            );
            await refreshAll();
          }
        })
      );
    },
    onOpenVersion(conflictId, side) {
      track(runBusyAction("open_conflict", () => client.openConflictVersion(conflictId, side)));
    },
    onResolveOne(conflictId, resolution) {
      track(
        runBusyAction("resolve_conflict", () =>
          client.resolveConflict({ conflictId, all: false, resolution })
        ).then(async (res) => {
          if (res) {
            store.setNotice("ok", "Conflict resolved.");
            await refreshAll();
          }
        })
      );
    },
    onResolveAll(resolution) {
      track(
        runBusyAction("resolve_conflict", () =>
          client.resolveConflict({ conflictId: null, all: true, resolution })
        ).then(async (res) => {
          if (res) {
            const failedCount = Array.isArray(res.failed) ? res.failed.length : 0;
            if (failedCount > 0) {
              store.setNotice(
                "warn",
                `Resolved ${res.resolved_count}; ${failedCount} could not be resolved.`
              );
            } else {
              store.setNotice("ok", `Resolved ${res.resolved_count} conflict(s).`);
            }
            await refreshAll();
          }
        })
      );
    },
    onCreateShareDialog() {
      openCreateShareDialog();
    },
    onCopyShareUrl(url) {
      track(
        runBusyAction("copy_share", () => client.copyText(url)).then((res) => {
          if (res) {
            store.setNotice("ok", "Share Link copied to clipboard.");
          }
        })
      );
    },
    onRevokeShare(share) {
      openRevokeShareDialog(share);
    },
    onSwitchLifecycle(lifecycle) {
      track(refreshShares(lifecycle));
    },
    onToggleLaunchAtLogin(enabled) {
      track(
        runBusyAction("launch_at_login", () => client.setLaunchAtLogin(enabled)).then(
          async (res) => {
            if (res) {
              store.setNotice(
                "ok",
                enabled ? "Launch at login enabled." : "Launch at login disabled."
              );
              await refreshPreferences();
            }
          }
        )
      );
    },
    onSaveAutoCacheCap(cap) {
      track(
        runBusyAction("save_cap", () => client.setAutoCacheCap(cap)).then(async (res) => {
          if (res) {
            store.setNotice("ok", "Auto-cache cap saved.");
            await refreshPreferences();
          }
        })
      );
    },
    onPickCaCert() {
      track(
        (async () => {
          const picked = await client.pickCaCert();
          if (!picked || !picked.path) return;
          const res = await runBusyAction("ca_cert", () => client.setCaCertPath(picked.path));
          if (res) {
            store.setNotice("ok", "Custom CA certificate pin saved.");
            await refreshPreferences();
          }
        })()
      );
    },
    onClearCaCert() {
      track(
        runBusyAction("ca_cert", () => client.setCaCertPath(null)).then(async (res) => {
          if (res) {
            store.setNotice("ok", "Custom CA certificate pin cleared.");
            await refreshPreferences();
          }
        })
      );
    },
    onToggleUpdateCheck(enabled) {
      track(
        runBusyAction("update_check", () => client.setUpdateCheckEnabled(enabled)).then(
          async (res) => {
            if (res) {
              store.setNotice(
                "ok",
                enabled ? "Passive update notices enabled." : "Passive update notices disabled."
              );
              await refreshPreferences();
            }
          }
        )
      );
    },
    onSetThemeMode(mode) {
      store.setThemeMode(mode);
      applyThemeToDocument(mode, { document: doc, storage });
    },
    onSignIn() {
      openBrowserSignInDialog();
    },
    onSignOut() {
      track(
        runBusyAction("sign_out", () => client.signOut("standard")).then(async (res) => {
          if (!res) return;
          if (res.status === "needs_confirmation") {
            openSignOutSafetyDialog(res);
          } else {
            store.setNotice("ok", res.message || "Signed out.");
            await refreshAll();
          }
        })
      );
    },
  };

  function syncTabsAndRender(state) {
    const tablist = doc.querySelector("#tablist");
    if (tablist) {
      for (const tabBtn of tablist.querySelectorAll('[role="tab"]')) {
        const id = tabBtn.getAttribute("data-tab");
        const selected = id === state.activeTab;
        tabBtn.setAttribute("aria-selected", selected ? "true" : "false");
        tabBtn.tabIndex = selected ? 0 : -1;

        // Update conflicts count badge if present
        const badge = tabBtn.querySelector(".tab-badge");
        if (badge && id === "conflicts") {
          const count = state.status?.sync?.conflicts_count ?? state.conflicts.length ?? 0;
          badge.textContent = count > 0 ? String(count) : "";
          badge.hidden = count <= 0;
        }
      }
    }

    for (const tabId of VALID_TABS) {
      const panel = doc.querySelector(`#panel-${tabId}`);
      if (!panel) continue;
      if (tabId === state.activeTab) {
        panel.removeAttribute("hidden");
      } else {
        panel.setAttribute("hidden", "");
      }
    }

    const activePanel = doc.querySelector(`#panel-${state.activeTab}`);
    if (activePanel) {
      switch (state.activeTab) {
        case "status":
          renderStatusTab(doc, activePanel, state, handlers);
          break;
        case "offline":
          renderOfflineTab(doc, activePanel, state, handlers);
          break;
        case "conflicts":
          renderConflictsTab(doc, activePanel, state, handlers);
          break;
        case "shares":
          renderSharesTab(doc, activePanel, state, handlers);
          break;
        case "preferences":
          renderPreferencesTab(doc, activePanel, state, handlers);
          break;
      }
    }

    const noticeEl = doc.querySelector("#toast-notice");
    if (noticeEl) {
      if (state.notice && state.notice.message) {
        noticeEl.className = `toast toast-${state.notice.tone}`;
        noticeEl.textContent = state.notice.message;
        noticeEl.removeAttribute("hidden");
      } else {
        noticeEl.textContent = "";
        noticeEl.setAttribute("hidden", "");
      }
    }
  }

  function handleTablistKeydown(ev) {
    const currentIdx = VALID_TABS.indexOf(store.getState().activeTab);
    let nextIdx = currentIdx;
    switch (ev.key) {
      case "ArrowRight":
        nextIdx = (currentIdx + 1) % VALID_TABS.length;
        break;
      case "ArrowLeft":
        nextIdx = (currentIdx - 1 + VALID_TABS.length) % VALID_TABS.length;
        break;
      case "Home":
        nextIdx = 0;
        break;
      case "End":
        nextIdx = VALID_TABS.length - 1;
        break;
      default:
        return;
    }
    ev.preventDefault?.();
    const nextTab = VALID_TABS[nextIdx];
    store.setActiveTab(nextTab);
    doc.querySelector(`#tab-${nextTab}`)?.focus();
  }

  function handleGlobalKeydown(ev) {
    if (ev.key !== "Escape") return;
    const openDialog = doc.querySelector("dialog[open]");
    if (openDialog) {
      // Let native <dialog> handle Escape dismissal first.
      return;
    }
    ev.preventDefault?.();
    track(client.closeWindow());
  }

  async function start() {
    applyThemeToDocument(store.getState().themeMode, { document: doc, storage });

    const tablist = doc.querySelector("#tablist");
    if (tablist) {
      tablist.addEventListener("keydown", handleTablistKeydown);
      for (const tabBtn of tablist.querySelectorAll('[role="tab"]')) {
        tabBtn.addEventListener("click", () => {
          const target = normalizeTab(tabBtn.getAttribute("data-tab"));
          store.setActiveTab(target);
        });
      }
    }

    const closeBtn = doc.querySelector("#close-window-btn");
    if (closeBtn) {
      closeBtn.addEventListener("click", () => {
        track(client.closeWindow());
      });
    }

    unsubscribers.push(store.subscribe((s) => syncTabsAndRender(s)));

    try {
      const initial = await client.getInitialState();
      if (initial) {
        store.patch({
          activeTab: normalizeTab(initial.initial_tab),
          homeDir: initial.home_dir ?? null,
        });
      }
    } catch {
      // Fallback to default status tab if getInitialState fails.
    }

    try {
      const unsubEvents = await client.onDriveEvent((envelope) => {
        store.applyDaemonEvent(envelope);
        if (
          envelope.event === "status_changed" ||
          envelope.event === "item_status_changed" ||
          envelope.event === "conflicts_changed" ||
          envelope.event === "revocation" ||
          envelope.event === "resync_required"
        ) {
          track(refreshAll());
        }
      });
      unsubscribers.push(unsubEvents);

      const unsubFocus = await client.onFocusTab((tab) => {
        store.setActiveTab(normalizeTab(tab));
        track(refreshAll());
      });
      unsubscribers.push(unsubFocus);
    } catch {
      // Ignore listener setup errors outside Tauri runtime.
    }

    syncTabsAndRender(store.getState());
    await refreshAll();
  }

  function destroy() {
    for (const u of unsubscribers.splice(0)) {
      try {
        u();
      } catch {
        // Ignore cleanup errors.
      }
    }
  }

  return {
    store,
    client,
    start,
    destroy,
    refreshAll,
    flushPending,
    handleGlobalKeydown,
  };
}

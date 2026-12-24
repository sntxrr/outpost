// Pure, XSS-safe DOM renderers for all 5 tabs of the Outpost Drive Offline Manager.
// Strictly uses `createElement` + `textContent` (never raw HTML string injection) so arbitrary
// filenames, device names, Share Link labels, or server errors can never inject markup.

import {
  formatBytes,
  formatDeviceAttribution,
  formatSyncStateLabel,
  formatTimestamp,
  resolveShareCopyUrl,
  shortMountPath,
} from "./format.js";

function el(doc, tag, opts = {}, children = []) {
  const node = doc.createElement(tag);
  if (opts.className) node.className = opts.className;
  if (opts.id) node.id = opts.id;
  if (opts.type) node.setAttribute("type", opts.type);
  if (opts.text !== undefined && opts.text !== null) {
    node.textContent = String(opts.text);
  }
  if (opts.attrs) {
    for (const [k, v] of Object.entries(opts.attrs)) {
      if (v !== undefined && v !== null) {
        node.setAttribute(k, String(v));
      }
    }
  }
  if (opts.disabled) {
    node.disabled = true;
    node.setAttribute("disabled", "");
  }
  if (opts.checked !== undefined) {
    node.checked = Boolean(opts.checked);
  }
  if (opts.value !== undefined) {
    node.value = String(opts.value);
  }
  if (opts.onClick) {
    node.addEventListener("click", opts.onClick);
  }
  if (opts.onChange) {
    node.addEventListener("change", opts.onChange);
  }
  for (const child of children) {
    if (child !== null && child !== undefined && child !== false) {
      node.appendChild(typeof child === "string" ? doc.createTextNode(child) : child);
    }
  }
  return node;
}

function renderSectionError(doc, title, message, onRetry) {
  if (!message) return null;
  return el(doc, "section", { className: "banner banner-err", attrs: { role: "alert" } }, [
    el(doc, "div", { className: "banner-body" }, [
      el(doc, "strong", { className: "banner-title", text: title }),
      el(doc, "p", { className: "banner-detail", text: message }),
    ]),
    onRetry
      ? el(doc, "div", { className: "banner-actions" }, [
          el(doc, "button", {
            type: "button",
            className: "btn btn-sm btn-secondary",
            text: "Retry",
            attrs: { "data-action": "retry-section" },
            onClick: () => onRetry(),
          }),
        ])
      : null,
  ]);
}

function renderUpdateBanner(doc, updates, handlers = {}) {
  if (!updates || updates.severity === "none" || !updates.banner_headline) {
    return null;
  }

  const severity = updates.severity;
  const cls =
    severity === "blocking"
      ? "banner banner-blocking"
      : severity === "warning"
        ? "banner banner-warning"
        : "banner banner-info";

  const actionRow = [];
  if (updates.action_url) {
    actionRow.push(
      el(doc, "button", {
        type: "button",
        className: "btn btn-sm btn-secondary",
        text: "View release notes",
        attrs: { "data-action": "open-release" },
        onClick: () => handlers.onOpenReleaseUrl?.(updates.action_url),
      })
    );
  }

  return el(doc, "section", { className: cls, attrs: { role: "status" } }, [
    el(doc, "div", { className: "banner-body" }, [
      el(doc, "strong", { className: "banner-title", text: updates.banner_headline }),
      updates.banner_detail
        ? el(doc, "p", { className: "banner-detail", text: updates.banner_detail })
        : null,
    ]),
    actionRow.length > 0 ? el(doc, "div", { className: "banner-actions" }, actionRow) : null,
  ]);
}

function syncBadgeTone(state, locked) {
  if (locked || state === "error") return "badge-err";
  if (state === "paused" || state === "offline" || state === "signed_out") return "badge-warn";
  if (state === "syncing" || state === "verifying_revocation") return "badge-accent";
  return "badge-ok";
}

/**
 * Renders Tab 1: Status & Activity.
 */
export function renderStatusTab(doc, container, state, handlers = {}) {
  const nodes = [];
  const { status, homeDir, daemonConnected, daemonError, busyAction } = state;

  if (!daemonConnected || daemonError) {
    nodes.push(
      el(doc, "section", { className: "banner banner-blocking", attrs: { role: "alert" } }, [
        el(doc, "div", { className: "banner-body" }, [
          el(doc, "strong", { className: "banner-title", text: "Outpost Drive daemon unavailable" }),
          el(doc, "p", {
            className: "banner-detail",
            text:
              daemonError ||
              "Start the background service with `systemctl --user start outpost-drive.service`.",
          }),
        ]),
      ])
    );
  }

  if (!status) {
    nodes.push(
      el(doc, "div", { className: "empty-card" }, [
        el(doc, "p", { className: "muted", text: "Connecting to Outpost Drive…" }),
      ])
    );
    container.replaceChildren(...nodes);
    return;
  }

  const updateBanner = renderUpdateBanner(doc, status.updates, handlers);
  if (updateBanner) {
    nodes.push(updateBanner);
  }

  if (status.account?.locked) {
    nodes.push(
      el(doc, "section", { className: "banner banner-blocking", attrs: { role: "alert" } }, [
        el(doc, "div", { className: "banner-body" }, [
          el(doc, "strong", { className: "banner-title", text: "Outpost Drive is locked" }),
          el(doc, "p", {
            className: "banner-detail",
            text:
              status.account.lock_reason ||
              "Sign in again to unlock and resume syncing, or sign out to export or discard unsent Pending Changes.",
          }),
        ]),
        el(doc, "div", { className: "banner-actions" }, [
          el(doc, "button", {
            type: "button",
            className: "btn btn-sm btn-primary",
            text: "Sign in with browser",
            attrs: { "data-action": "sign-in" },
            onClick: () => handlers.onSignIn?.(),
          }),
          el(doc, "button", {
            type: "button",
            className: "btn btn-sm btn-secondary",
            text: "Sign out…",
            attrs: { "data-action": "sign-out" },
            onClick: () => handlers.onSignOut?.(),
          }),
        ]),
      ])
    );
  }

  if (status.sync?.last_error) {
    nodes.push(
      el(doc, "section", { className: "banner banner-err", attrs: { role: "alert" } }, [
        el(doc, "div", { className: "banner-body" }, [
          el(doc, "strong", { className: "banner-title", text: "Sync issue" }),
          el(doc, "p", { className: "banner-detail", text: status.sync.last_error }),
        ]),
      ])
    );
  }

  const syncState = status.sync?.state ?? "signed_out";
  const online = Boolean(status.sync?.online);
  const paused = Boolean(status.sync?.paused);
  const signedIn = Boolean(status.account?.signed_in);
  const locked = Boolean(status.account?.locked);
  const activeTransfers = status.sync?.active_transfers ?? 0;
  const pendingChanges = status.sync?.pending_changes_count ?? 0;
  const conflictsCount = status.sync?.conflicts_count ?? 0;
  const mountLabel = shortMountPath(status.mountpoint, homeDir);

  const summaryHeader = el(doc, "div", { className: "card-header" }, [
    el(doc, "div", { className: "status-title-group" }, [
      el(doc, "span", {
        className: `status-pill ${syncBadgeTone(syncState, locked)}`,
        text: formatSyncStateLabel(syncState, online),
      }),
      el(doc, "span", {
        className: "muted-sm",
        text: status.mounted ? `Mounted at ${mountLabel}` : `${mountLabel} (not mounted)`,
      }),
    ]),
    signedIn && !locked
      ? el(doc, "button", {
          type: "button",
          className: "btn btn-sm btn-secondary",
          text: paused ? "Resume Sync" : "Pause Sync",
          disabled: busyAction === "sync_control",
          attrs: { "data-action": "toggle-pause" },
          onClick: () => handlers.onTogglePause?.(!paused),
        })
      : !signedIn && !locked
        ? el(doc, "button", {
            type: "button",
            className: "btn btn-sm btn-primary",
            text: "Sign in with browser",
            attrs: { "data-action": "sign-in" },
            onClick: () => handlers.onSignIn?.(),
          })
        : null,
  ]);

  const metrics = [];
  if (activeTransfers > 0) {
    metrics.push(
      el(doc, "div", { className: "activity-row" }, [
        el(doc, "span", {
          className: "activity-label",
          text:
            activeTransfers === 1
              ? "1 active transfer in progress"
              : `${activeTransfers} active transfers in progress`,
        }),
        el(
          doc,
          "div",
          { className: "progress-track progress-indeterminate", attrs: { role: "progressbar" } },
          [el(doc, "div", { className: "progress-fill progress-fill-accent" })]
        ),
      ])
    );
  }

  metrics.push(
    el(doc, "dl", { className: "kv-grid" }, [
      el(doc, "div", { className: "kv-cell" }, [
        el(doc, "dt", { text: "Pending Changes" }),
        el(doc, "dd", {
          className: "tabular",
          text:
            pendingChanges === 0
              ? "None"
              : pendingChanges === 1
                ? "1 Pending Change"
                : `${pendingChanges} Pending Changes`,
        }),
      ]),
      el(doc, "div", { className: "kv-cell" }, [
        el(doc, "dt", { text: "Conflicts" }),
        el(doc, "dd", {
          className: conflictsCount > 0 ? "tabular text-warn" : "tabular",
          text: String(conflictsCount),
        }),
      ]),
      el(doc, "div", { className: "kv-cell" }, [
        el(doc, "dt", { text: "Instance" }),
        el(doc, "dd", {
          className: "truncate",
          text: status.account?.instance_url || "Not signed in",
        }),
      ]),
      el(doc, "div", { className: "kv-cell" }, [
        el(doc, "dt", { text: "Version" }),
        el(doc, "dd", { className: "mono tabular", text: `v${status.version || "0.1.0"}` }),
      ]),
    ])
  );

  const quickActions = el(doc, "div", { className: "action-row" }, [
    el(doc, "button", {
      type: "button",
      className: "btn btn-secondary",
      text: `Open ${mountLabel}`,
      disabled: !status.mounted,
      attrs: { "data-action": "open-mount" },
      onClick: () => handlers.onOpenMount?.(),
    }),
    signedIn && !locked
      ? el(doc, "button", {
          type: "button",
          className: "btn btn-ghost",
          text: "Sync Now",
          disabled: busyAction === "sync_control",
          attrs: { "data-action": "sync-now" },
          onClick: () => handlers.onSyncNow?.(),
        })
      : null,
  ]);

  nodes.push(el(doc, "section", { className: "card" }, [summaryHeader, ...metrics, quickActions]));

  if (conflictsCount > 0) {
    nodes.push(
      el(doc, "section", { className: "card card-attention" }, [
        el(doc, "div", { className: "row-between" }, [
          el(doc, "div", {}, [
            el(doc, "strong", {
              text:
                conflictsCount === 1
                  ? "1 sync conflict needs your decision"
                  : `${conflictsCount} sync conflicts need your decision`,
            }),
            el(doc, "p", {
              className: "muted-sm",
              text: "Your local copy stays live until you compare and choose.",
            }),
          ]),
          el(doc, "button", {
            type: "button",
            className: "btn btn-sm btn-primary",
            text: "Resolve",
            attrs: { "data-action": "open-conflicts" },
            onClick: () => handlers.onOpenConflicts?.(),
          }),
        ]),
      ])
    );
  }

  container.replaceChildren(...nodes);
}

/**
 * Renders Tab 2: Offline Manager.
 */
export function renderOfflineTab(doc, container, state, handlers = {}) {
  const nodes = [];
  const cache = state.cache ?? state.status?.cache ?? null;
  const offlineItems = Array.isArray(state.offlineItems) ? state.offlineItems : [];
  const busy = Boolean(state.busyAction);
  const signedIn = Boolean(state.status?.account?.signed_in);

  const errBanner = renderSectionError(
    doc,
    "Could not load Available Offline items",
    state.offlineError,
    handlers.onRetryOffline
  );
  if (errBanner) {
    nodes.push(errBanner);
  }

  const autoBytes = cache?.auto_cache_bytes ?? 0;
  const offlineBytes = cache?.available_offline_bytes ?? 0;
  const effectiveCap = cache?.effective_cap_bytes ?? 0;
  const freeBytes = cache?.filesystem_free_bytes ?? 0;
  const autoPaused = Boolean(cache?.auto_cache_paused);
  const pctUsed =
    effectiveCap > 0 ? Math.min(100, Math.round((autoBytes / effectiveCap) * 100)) : 0;

  const progressFill = el(doc, "div", { className: "progress-fill progress-fill-accent" });
  progressFill.style.width = `${pctUsed}%`;

  const diskCard = el(doc, "section", { className: "card" }, [
    el(doc, "div", { className: "row-between" }, [
      el(doc, "h2", { className: "section-heading", text: "Storage Breakdown" }),
      el(doc, "span", {
        className: "muted-sm tabular",
        text: `${formatBytes(freeBytes)} free on disk`,
      }),
    ]),
    el(doc, "dl", { className: "storage-breakdown" }, [
      el(doc, "div", { className: "storage-stat" }, [
        el(doc, "dt", { text: "Available Offline" }),
        el(doc, "dd", { className: "tabular strong", text: formatBytes(offlineBytes) }),
      ]),
      el(doc, "div", { className: "storage-stat" }, [
        el(doc, "dt", { text: "Auto-cache" }),
        el(doc, "dd", {
          className: "tabular strong",
          text: `${formatBytes(autoBytes)} / ${formatBytes(effectiveCap)}`,
        }),
      ]),
    ]),
    el(
      doc,
      "div",
      {
        className: "progress-track",
        attrs: {
          role: "progressbar",
          "aria-label": "Auto-cache usage",
          "aria-valuemin": "0",
          "aria-valuemax": "100",
          "aria-valuenow": String(pctUsed),
        },
      },
      [progressFill]
    ),
    autoPaused
      ? el(doc, "p", {
          className: "muted-sm text-warn",
          text: "Auto-caching is paused while free disk space is at or below the 1 GiB safety floor.",
        })
      : el(doc, "p", {
          className: "muted-sm",
          text: "Available Offline items never count toward the dynamic auto-cache cap.",
        }),
    el(doc, "div", { className: "action-row" }, [
      el(doc, "button", {
        type: "button",
        className: "btn btn-primary",
        text: "Add folder",
        disabled: busy || !signedIn,
        attrs: { "data-action": "add-offline-folder" },
        onClick: () => handlers.onAddFolder?.(),
      }),
      el(doc, "button", {
        type: "button",
        className: "btn btn-secondary",
        text: "Free Up Space",
        disabled: busy || !signedIn,
        attrs: {
          "data-action": "free-up-space-global",
          title: "Clears disposable auto-cache only; keeps Available Offline items intact.",
        },
        onClick: () => handlers.onFreeUpSpaceGlobal?.(),
      }),
    ]),
  ]);

  nodes.push(diskCard);

  const listHeader = el(doc, "div", { className: "list-header" }, [
    el(doc, "h2", { className: "section-heading", text: "Available Offline" }),
    el(doc, "span", {
      className: "badge tabular",
      text: String(Math.max(offlineItems.length, cache?.offline_items_count ?? 0)),
    }),
  ]);

  if (offlineItems.length === 0) {
    nodes.push(
      el(doc, "section", { className: "card" }, [
        listHeader,
        el(doc, "p", {
          className: "muted empty-copy",
          text: state.offlineError
            ? "Unable to refresh Available Offline items right now."
            : 'No folders or files are marked Available Offline yet. Click "Add folder" to choose one from Outpost Drive.',
        }),
      ])
    );
  } else {
    const list = el(
      doc,
      "ul",
      { className: "item-list" },
      offlineItems.map((item) => {
        const blocked = Boolean(item.has_pending_changes) || item.sync_state === "pending_changes";
        return el(doc, "li", { className: "item-row" }, [
          el(doc, "div", { className: "item-meta" }, [
            el(doc, "span", {
              className: "item-title truncate",
              text: item.rel_path || item.path,
            }),
            el(doc, "span", {
              className: "muted-sm",
              text: [
                item.kind === "folder" ? "Folder" : "File",
                item.display_label || "Available Offline",
                typeof item.size_bytes === "number" ? formatBytes(item.size_bytes) : null,
              ]
                .filter(Boolean)
                .join(" · "),
            }),
          ]),
          el(doc, "button", {
            type: "button",
            className: "btn btn-sm btn-ghost",
            text: "Free Up Space",
            disabled: busy || blocked,
            attrs: {
              "data-action": "free-up-space-item",
              title: blocked
                ? "Wait for Pending Changes to finish syncing first"
                : "Remove Available Offline mark and evict cached bytes",
            },
            onClick: () => handlers.onFreeUpSpaceItem?.(item.path),
          }),
        ]);
      })
    );
    nodes.push(el(doc, "section", { className: "card" }, [listHeader, list]));
  }

  container.replaceChildren(...nodes);
}

/**
 * Returns `true` when a conflict record represents a Share-Link Trash-impact hold
 * requiring explicit **Move to Trash & revoke Share Links** vs **Keep file** confirmation.
 */
export function isTrashImpactHoldConflict(conflict) {
  if (!conflict || typeof conflict !== "object") return false;
  return (
    conflict.kind === "trash_impact_hold" ||
    conflict.reason === "trash_share_link_impact" ||
    conflict.reason === "trash_impact_hold"
  );
}

/**
 * Renders Tab 3: Conflicts.
 */
export function renderConflictsTab(doc, container, state, handlers = {}) {
  const conflicts = Array.isArray(state.conflicts) ? state.conflicts : [];
  const standardConflicts = conflicts.filter((c) => !isTrashImpactHoldConflict(c));
  const busy = Boolean(state.busyAction);
  const nodes = [];

  const errBanner = renderSectionError(
    doc,
    "Could not load sync conflicts",
    state.conflictsError,
    handlers.onRetryConflicts
  );
  if (errBanner) {
    nodes.push(errBanner);
  }

  if (conflicts.length === 0) {
    if (!state.conflictsError) {
      nodes.push(
        el(doc, "section", { className: "card empty-card" }, [
          el(doc, "h2", { className: "section-heading", text: "No sync conflicts" }),
          el(doc, "p", {
            className: "muted",
            text: "Everything in Outpost Drive is reconciled cleanly.",
          }),
        ])
      );
    }
    container.replaceChildren(...nodes);
    return;
  }

  if (standardConflicts.length > 0) {
    nodes.push(
      el(doc, "section", { className: "card bulk-bar" }, [
        el(doc, "div", { className: "row-between" }, [
          el(doc, "strong", {
            text:
              standardConflicts.length === 1
                ? "1 unresolved conflict"
                : `${standardConflicts.length} unresolved conflicts`,
          }),
          el(doc, "span", { className: "muted-sm", text: "Bulk actions" }),
        ]),
        el(doc, "div", { className: "action-row" }, [
          el(doc, "button", {
            type: "button",
            className: "btn btn-sm btn-secondary",
            text: "Keep mine (all)",
            disabled: busy,
            attrs: { "data-action": "bulk-keep_mine" },
            onClick: () => handlers.onResolveAll?.("keep_mine"),
          }),
          el(doc, "button", {
            type: "button",
            className: "btn btn-sm btn-secondary",
            text: "Keep server's (all)",
            disabled: busy,
            attrs: { "data-action": "bulk-keep_server" },
            onClick: () => handlers.onResolveAll?.("keep_server"),
          }),
          el(doc, "button", {
            type: "button",
            className: "btn btn-sm btn-secondary",
            text: "Keep both (all)",
            disabled: busy,
            attrs: { "data-action": "bulk-keep_both" },
            onClick: () => handlers.onResolveAll?.("keep_both"),
          }),
        ]),
      ])
    );
  }

  for (const conflict of conflicts) {
    if (isTrashImpactHoldConflict(conflict)) {
      const shareCount = Number(conflict.active_share_count || 0);
      const itemCount = Number(conflict.affected_item_count || 0);
      const sharePhrase =
        shareCount === 1 ? "1 active Share Link" : `${shareCount} active Share Links`;
      const impactDetail =
        shareCount > 0
          ? itemCount > 1
            ? `Moving this item to Trash will revoke ${sharePhrase} across ${itemCount} items.`
            : `Moving this item to Trash will revoke ${sharePhrase}.`
          : "Moving this item to Trash will revoke its active Share Links.";

      nodes.push(
        el(doc, "article", { className: "card conflict-card card-attention" }, [
          el(doc, "div", { className: "conflict-head" }, [
            el(doc, "div", { className: "row-between" }, [
              el(doc, "strong", { className: "item-title truncate", text: conflict.local_path }),
              el(doc, "span", { className: "badge badge-warn", text: "Share Link impact" }),
            ]),
            el(doc, "p", { className: "muted-sm", text: impactDetail }),
          ]),
          el(doc, "div", { className: "action-row" }, [
            el(doc, "button", {
              type: "button",
              className: "btn btn-sm btn-danger",
              text: "Move to Trash & revoke Share Links",
              disabled: busy,
              attrs: {
                "data-action": "resolve-confirm_trash_revoke_shares",
                "data-conflict-id": conflict.id,
              },
              onClick: () =>
                handlers.onResolveOne?.(
                  conflict.id,
                  "confirm_trash_revoke_shares",
                  conflict.local_path
                ),
            }),
            el(doc, "button", {
              type: "button",
              className: "btn btn-sm btn-secondary",
              text: "Keep file",
              disabled: busy,
              attrs: {
                "data-action": "resolve-cancel_trash_keep_file",
                "data-conflict-id": conflict.id,
              },
              onClick: () =>
                handlers.onResolveOne?.(conflict.id, "cancel_trash_keep_file", conflict.local_path),
            }),
          ]),
        ])
      );
      continue;
    }

    const hasLocalAbs = Boolean(conflict.local_abs_path);
    const hasServerCopy = Boolean(conflict.server_copy_abs_path);
    const serverAttr = formatDeviceAttribution(conflict.server_device_name, conflict.server_source);

    nodes.push(
      el(doc, "article", { className: "card conflict-card" }, [
        el(doc, "div", { className: "conflict-head" }, [
          el(doc, "strong", { className: "item-title truncate", text: conflict.local_path }),
          el(doc, "p", { className: "muted-sm", text: conflict.reason }),
        ]),
        el(doc, "div", { className: "conflict-versions" }, [
          el(doc, "div", { className: "version-box" }, [
            el(doc, "span", { className: "version-label", text: "Your version (live)" }),
            el(doc, "span", {
              className: "muted-sm tabular",
              text: formatTimestamp(conflict.local_modified_at),
            }),
            el(doc, "span", { className: "muted-sm", text: "This device" }),
            el(doc, "button", {
              type: "button",
              className: "btn btn-sm btn-ghost",
              text: "Open mine",
              disabled: busy || !hasLocalAbs,
              attrs: {
                "data-action": "open-mine",
                "data-conflict-id": conflict.id,
                title: hasLocalAbs
                  ? "Open your local file to compare"
                  : "Local file path unavailable",
              },
              onClick: () => handlers.onOpenVersion?.(conflict.id, "mine"),
            }),
          ]),
          el(doc, "div", { className: "version-box" }, [
            el(doc, "span", { className: "version-label", text: "Server version" }),
            el(doc, "span", {
              className: "muted-sm tabular",
              text: formatTimestamp(conflict.server_modified_at),
            }),
            el(doc, "span", { className: "muted-sm", text: serverAttr }),
            el(doc, "button", {
              type: "button",
              className: "btn btn-sm btn-ghost",
              text: "Open server's",
              disabled: busy || !hasServerCopy,
              attrs: {
                "data-action": "open-server",
                "data-conflict-id": conflict.id,
                title: hasServerCopy
                  ? "Open read-only server copy to compare"
                  : "Server copy not staged locally",
              },
              onClick: () => handlers.onOpenVersion?.(conflict.id, "server"),
            }),
          ]),
        ]),
        el(doc, "div", { className: "action-row" }, [
          el(doc, "button", {
            type: "button",
            className: "btn btn-sm btn-primary",
            text: "Keep mine",
            disabled: busy,
            attrs: { "data-action": "resolve-keep_mine", "data-conflict-id": conflict.id },
            onClick: () => handlers.onResolveOne?.(conflict.id, "keep_mine", conflict.local_path),
          }),
          el(doc, "button", {
            type: "button",
            className: "btn btn-sm btn-secondary",
            text: "Keep the server's",
            disabled: busy,
            attrs: { "data-action": "resolve-keep_server", "data-conflict-id": conflict.id },
            onClick: () => handlers.onResolveOne?.(conflict.id, "keep_server", conflict.local_path),
          }),
          el(doc, "button", {
            type: "button",
            className: "btn btn-sm btn-secondary",
            text: "Keep both",
            disabled: busy,
            attrs: { "data-action": "resolve-keep_both", "data-conflict-id": conflict.id },
            onClick: () => handlers.onResolveOne?.(conflict.id, "keep_both", conflict.local_path),
          }),
        ]),
      ])
    );
  }

  container.replaceChildren(...nodes);
}

/**
 * Renders Tab 4: Share Links.
 */
export function renderSharesTab(doc, container, state, handlers = {}) {
  const shares = Array.isArray(state.shares) ? state.shares : [];
  const lifecycle = state.sharesLifecycle ?? "current";
  const instanceUrl = state.status?.account?.instance_url ?? null;
  const signedIn = Boolean(state.status?.account?.signed_in);
  const busy = Boolean(state.busyAction);
  const nodes = [];

  nodes.push(
    el(doc, "section", { className: "card" }, [
      el(doc, "div", { className: "row-between" }, [
        el(doc, "div", { className: "segmented" }, [
          el(doc, "button", {
            type: "button",
            className: lifecycle === "current" ? "seg-btn seg-active" : "seg-btn",
            text: "Active",
            attrs: { "data-action": "lifecycle-current" },
            onClick: () => handlers.onSwitchLifecycle?.("current"),
          }),
          el(doc, "button", {
            type: "button",
            className: lifecycle === "archived" ? "seg-btn seg-active" : "seg-btn",
            text: "Archived",
            attrs: { "data-action": "lifecycle-archived" },
            onClick: () => handlers.onSwitchLifecycle?.("archived"),
          }),
        ]),
        el(doc, "button", {
          type: "button",
          className: "btn btn-sm btn-primary",
          text: "New Share Link",
          disabled: busy || !signedIn,
          attrs: { "data-action": "new-share-link" },
          onClick: () => handlers.onCreateShareDialog?.(),
        }),
      ]),
    ])
  );

  const errBanner = renderSectionError(
    doc,
    "Could not load Share Links",
    state.sharesError,
    handlers.onRetryShares
  );
  if (errBanner) {
    nodes.push(errBanner);
  }

  if (shares.length === 0) {
    if (!state.sharesError) {
      nodes.push(
        el(doc, "section", { className: "card empty-card" }, [
          el(doc, "p", {
            className: "muted",
            text:
              lifecycle === "current"
                ? 'No active Share Links. Click "New Share Link" to share a file or folder from Outpost Drive.'
                : "No archived Share Links.",
          }),
        ])
      );
    }
    container.replaceChildren(...nodes);
    return;
  }

  const list = el(
    doc,
    "ul",
    { className: "item-list" },
    shares.map((share) => {
      const copyUrl = resolveShareCopyUrl(share, instanceUrl);
      const isActive =
        share.status === "active" ||
        share.status === "paused" ||
        share.status === "target_missing";
      const metaBits = [
        share.label || null,
        share.password_protected ? "Password protected" : null,
        share.expires_at ? `Expires ${formatTimestamp(share.expires_at)}` : "No expiration",
        `${share.view_count ?? 0} views`,
      ].filter(Boolean);

      return el(doc, "li", { className: "item-row item-row-col" }, [
        el(doc, "div", { className: "row-between" }, [
          el(doc, "div", { className: "item-meta" }, [
            el(doc, "span", {
              className: "item-title truncate",
              text: share.item_name || share.item_path || share.item_id,
            }),
            el(doc, "span", { className: "muted-sm", text: metaBits.join(" · ") }),
          ]),
          el(doc, "span", {
            className: `badge ${share.status === "active" ? "badge-ok" : "badge-muted"}`,
            text: share.status || "active",
          }),
        ]),
        el(doc, "div", { className: "action-row" }, [
          el(doc, "button", {
            type: "button",
            className: "btn btn-sm btn-secondary",
            text: "Copy link",
            disabled: busy || !copyUrl,
            attrs: { "data-action": "copy-share", "data-share-id": share.id },
            onClick: () => copyUrl && handlers.onCopyShareUrl?.(copyUrl),
          }),
          isActive
            ? el(doc, "button", {
                type: "button",
                className: "btn btn-sm btn-danger-ghost",
                text: "Revoke",
                disabled: busy,
                attrs: { "data-action": "revoke-share", "data-share-id": share.id },
                onClick: () => handlers.onRevokeShare?.(share),
              })
            : null,
        ]),
      ]);
    })
  );

  nodes.push(el(doc, "section", { className: "card" }, [list]));
  container.replaceChildren(...nodes);
}

/**
 * Renders Tab 5: Preferences.
 * Intentionally has ZERO custom password login forms and always enforces TLS verification (ADR-0039).
 */
export function renderPreferencesTab(doc, container, state, handlers = {}) {
  const prefs = state.preferences ?? {};
  const status = state.status;
  const signedIn = Boolean(status?.account?.signed_in);
  const locked = Boolean(status?.account?.locked);
  const busy = Boolean(state.busyAction);
  const mountLabel = shortMountPath(prefs.mountpoint || status?.mountpoint, state.homeDir);
  const cap = prefs.auto_cache_cap ?? { mode: "percent", percent: 20, bytes: null };

  const nodes = [];

  const launchToggle = el(doc, "input", {
    type: "checkbox",
    checked: Boolean(prefs.launch_at_login),
    disabled: busy || prefs.launch_at_login_available === false,
    attrs: {
      "data-action": "toggle-launch-at-login",
      "aria-label": "Launch Outpost Drive at login",
    },
    onChange: (ev) => handlers.onToggleLaunchAtLogin?.(Boolean(ev.target.checked)),
  });

  const updateToggle = el(doc, "input", {
    type: "checkbox",
    checked: prefs.update_check_enabled !== false,
    disabled: busy,
    attrs: {
      "data-action": "toggle-update-check",
      "aria-label": "Check for Outpost Drive updates",
    },
    onChange: (ev) => handlers.onToggleUpdateCheck?.(Boolean(ev.target.checked)),
  });

  const themeSelect = el(
    doc,
    "select",
    {
      className: "select-input",
      value: state.themeMode || "system",
      attrs: { "data-action": "theme-select", "aria-label": "Appearance theme" },
      onChange: (ev) => handlers.onSetThemeMode?.(ev.target.value),
    },
    [
      el(doc, "option", { value: "system", text: "System" }),
      el(doc, "option", { value: "light", text: "Light" }),
      el(doc, "option", { value: "dark", text: "Dark" }),
    ]
  );
  themeSelect.value = state.themeMode || "system";

  nodes.push(
    el(doc, "section", { className: "card" }, [
      el(doc, "h2", { className: "section-heading", text: "General" }),
      el(doc, "label", { className: "pref-row" }, [
        el(doc, "div", { className: "pref-copy" }, [
          el(doc, "span", { className: "pref-label", text: "Launch at login" }),
          el(doc, "span", {
            className: "muted-sm",
            text:
              prefs.launch_at_login_available === false
                ? "systemd user service is unavailable on this host"
                : "Starts outpost-drive.service automatically when you sign in",
          }),
        ]),
        launchToggle,
      ]),
      el(doc, "label", { className: "pref-row" }, [
        el(doc, "div", { className: "pref-copy" }, [
          el(doc, "span", { className: "pref-label", text: "Check for updates" }),
          el(doc, "span", {
            className: "muted-sm",
            text: "Daily zero-telemetry GitHub Releases notice (honors Instance setting)",
          }),
        ]),
        updateToggle,
      ]),
      el(doc, "div", { className: "pref-row" }, [
        el(doc, "div", { className: "pref-copy" }, [
          el(doc, "span", { className: "pref-label", text: "Theme" }),
          el(doc, "span", {
            className: "muted-sm",
            text: "Follows desktop Light/Dark mode by default",
          }),
        ]),
        themeSelect,
      ]),
    ])
  );

  const capModeSelect = el(
    doc,
    "select",
    {
      className: "select-input",
      value: cap.mode || "percent",
      attrs: { "data-action": "cap-mode", "aria-label": "Auto-cache cap mode" },
    },
    [
      el(doc, "option", { value: "percent", text: "Percent of free disk" }),
      el(doc, "option", { value: "bytes", text: "Fixed limit (GiB)" }),
    ]
  );
  capModeSelect.value = cap.mode || "percent";

  const initialCapNumber =
    cap.mode === "bytes" && typeof cap.bytes === "number"
      ? Math.max(1, Math.round(cap.bytes / (1024 * 1024 * 1024)))
      : cap.percent ?? 20;

  const capNumberInput = el(doc, "input", {
    type: "number",
    className: "number-input",
    value: String(initialCapNumber),
    attrs: {
      min: "1",
      max: cap.mode === "bytes" ? "10240" : "100",
      "aria-label": "Auto-cache cap value",
    },
  });

  const saveCapBtn = el(doc, "button", {
    type: "button",
    className: "btn btn-sm btn-secondary",
    text: "Save cap",
    disabled: busy,
    attrs: { "data-action": "save-cap" },
    onClick: () => {
      const n = Number(capNumberInput.value);
      if (!Number.isFinite(n) || n < 1) return;
      if (capModeSelect.value === "bytes") {
        handlers.onSaveAutoCacheCap?.({
          mode: "bytes",
          bytes: Math.round(n * 1024 * 1024 * 1024),
        });
      } else {
        handlers.onSaveAutoCacheCap?.({
          mode: "percent",
          percent: Math.min(100, Math.max(1, Math.round(n))),
        });
      }
    },
  });

  nodes.push(
    el(doc, "section", { className: "card" }, [
      el(doc, "h2", { className: "section-heading", text: "Auto-cache Cap" }),
      el(doc, "p", {
        className: "muted-sm",
        text: "Default is 20% of available disk space with a 1 GiB host safety floor.",
      }),
      el(doc, "div", { className: "inline-form" }, [capModeSelect, capNumberInput, saveCapBtn]),
    ])
  );

  nodes.push(
    el(doc, "section", { className: "card" }, [
      el(doc, "h2", { className: "section-heading", text: "Custom CA Certificate Pin" }),
      el(doc, "p", {
        className: "muted-sm",
        text: "Optional PEM root certificate for self-hosted private PKIs. TLS verification is always enforced.",
      }),
      el(doc, "p", {
        className: "mono-path truncate",
        text: prefs.ca_cert_path || "Using system root certificates only",
      }),
      el(doc, "div", { className: "action-row" }, [
        el(doc, "button", {
          type: "button",
          className: "btn btn-sm btn-secondary",
          text: "Choose PEM file…",
          disabled: busy,
          attrs: { "data-action": "pick-ca-cert" },
          onClick: () => handlers.onPickCaCert?.(),
        }),
        prefs.ca_cert_path
          ? el(doc, "button", {
              type: "button",
              className: "btn btn-sm btn-ghost",
              text: "Clear",
              disabled: busy,
              attrs: { "data-action": "clear-ca-cert" },
              onClick: () => handlers.onClearCaCert?.(),
            })
          : null,
      ]),
    ])
  );

  const accountButtons = [];
  if (!signedIn) {
    accountButtons.push(
      el(doc, "button", {
        type: "button",
        className: "btn btn-sm btn-primary",
        text: "Sign in with browser",
        disabled: busy,
        attrs: { "data-action": "sign-in" },
        onClick: () => handlers.onSignIn?.(),
      })
    );
  }
  if (signedIn || locked) {
    accountButtons.push(
      el(doc, "button", {
        type: "button",
        className: "btn btn-sm btn-danger-ghost",
        text: "Sign out…",
        disabled: busy,
        attrs: { "data-action": "sign-out" },
        onClick: () => handlers.onSignOut?.(),
      })
    );
  }

  nodes.push(
    el(doc, "section", { className: "card" }, [
      el(doc, "h2", { className: "section-heading", text: "Drive & Account" }),
      el(doc, "div", { className: "action-row" }, [
        el(doc, "button", {
          type: "button",
          className: "btn btn-sm btn-secondary",
          text: `Open ${mountLabel}`,
          disabled: !status?.mounted,
          attrs: { "data-action": "open-mount" },
          onClick: () => handlers.onOpenMount?.(),
        }),
        el(doc, "button", {
          type: "button",
          className: "btn btn-sm btn-secondary",
          text: "Open Drive in browser",
          disabled: !(prefs.instance_url || status?.account?.instance_url),
          attrs: { "data-action": "open-browser" },
          onClick: () => handlers.onOpenBrowser?.(),
        }),
      ]),
      el(doc, "div", { className: "account-footer" }, [
        el(doc, "span", {
          className: "muted-sm truncate",
          text: signedIn
            ? `Signed in to ${status.account.instance_url}`
            : locked
              ? "Session locked — sign in via browser or sign out"
              : "Not signed in",
        }),
        el(doc, "div", { className: "action-row" }, accountButtons),
      ]),
    ])
  );

  container.replaceChildren(...nodes);
}

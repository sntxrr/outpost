// Reactive state store for Outpost Drive Offline Manager.

export const VALID_TABS = Object.freeze([
  "status",
  "offline",
  "conflicts",
  "shares",
  "preferences",
]);

export const THEME_MODES = Object.freeze(["system", "light", "dark"]);

/**
 * Normalizes any tab string to a valid Offline Manager tab ID.
 * @param {string | null | undefined} tab
 * @returns {"status" | "offline" | "conflicts" | "shares" | "preferences"}
 */
export function normalizeTab(tab) {
  const lowered = typeof tab === "string" ? tab.trim().toLowerCase() : "";
  return VALID_TABS.includes(lowered) ? lowered : "status";
}

/**
 * Normalizes a theme preference to `"system" | "light" | "dark"`.
 * @param {string | null | undefined} mode
 * @returns {"system" | "light" | "dark"}
 */
export function normalizeThemeMode(mode) {
  const lowered = typeof mode === "string" ? mode.trim().toLowerCase() : "";
  return THEME_MODES.includes(lowered) ? lowered : "system";
}

/**
 * Applies theme mode to `<meta name="color-scheme">`, `<html data-mode>`, and `localStorage`.
 * @param {"system" | "light" | "dark"} mode
 * @param {{ document?: Document, storage?: Storage }} [env]
 */
export function applyThemeToDocument(mode, env = {}) {
  const normalized = normalizeThemeMode(mode);
  const doc = env.document ?? (typeof document !== "undefined" ? document : null);
  const storage =
    env.storage ??
    (typeof window !== "undefined" && window.localStorage ? window.localStorage : null);

  if (doc) {
    const meta = doc.querySelector?.('meta[name="color-scheme"]');
    if (normalized === "system") {
      meta?.setAttribute("content", "light dark");
      if (doc.documentElement?.dataset) {
        delete doc.documentElement.dataset.mode;
      }
    } else {
      meta?.setAttribute("content", normalized);
      if (doc.documentElement?.dataset) {
        doc.documentElement.dataset.mode = normalized;
      }
    }
  }

  if (storage) {
    try {
      if (normalized === "system") {
        storage.removeItem("outpost-drive-color-scheme");
      } else {
        storage.setItem("outpost-drive-color-scheme", normalized);
      }
    } catch {
      // Ignore restricted storage errors.
    }
  }
}

/**
 * Creates a lightweight reactive store for the Offline Manager UI.
 * @param {{ initialTab?: string, themeMode?: string, homeDir?: string | null }} [opts]
 */
export function createAppStore(opts = {}) {
  let state = {
    activeTab: normalizeTab(opts.initialTab),
    themeMode: normalizeThemeMode(opts.themeMode),
    homeDir: opts.homeDir ?? null,
    daemonConnected: true,
    daemonError: null,
    loading: false,
    busyAction: null,
    notice: null, // { tone: "ok" | "warn" | "err" | "info", message: string }
    status: null,
    cache: null,
    offlineItems: [],
    offlineError: null,
    conflicts: [],
    conflictsError: null,
    shares: [],
    sharesError: null,
    sharesLifecycle: "current",
    sharesLoaded: false,
    preferences: null,
    preferencesError: null,
    lastRevocation: null,
  };

  const listeners = new Set();

  function notify() {
    for (const listener of listeners) {
      listener(state);
    }
  }

  function patch(partial) {
    state = { ...state, ...partial };
    notify();
  }

  return {
    getState() {
      return state;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    patch,
    setActiveTab(tab) {
      const next = normalizeTab(tab);
      if (next !== state.activeTab) {
        patch({ activeTab: next, notice: null });
      }
    },
    setThemeMode(mode) {
      const next = normalizeThemeMode(mode);
      patch({ themeMode: next });
    },
    setNotice(tone, message) {
      patch({ notice: message ? { tone, message } : null });
    },
    clearNotice() {
      if (state.notice !== null) {
        patch({ notice: null });
      }
    },
    applyDaemonEvent(envelope) {
      if (!envelope || typeof envelope.event !== "string") {
        return;
      }
      const data = envelope.data ?? {};
      switch (envelope.event) {
        case "open_ui_requested":
          if (data.tab) {
            patch({ activeTab: normalizeTab(data.tab) });
          }
          break;
        case "revocation":
          patch({
            lastRevocation: {
              action: data.action ?? "lock",
              reason: data.reason ?? null,
              unmounted: Boolean(data.unmounted),
            },
          });
          break;
        case "update_changed":
          if (state.status && data.status) {
            patch({
              status: { ...state.status, updates: data.status },
            });
          }
          break;
        case "status_changed":
          if (state.status) {
            patch({
              daemonConnected: true,
              daemonError: null,
              status: {
                ...state.status,
                mounted: typeof data.mounted === "boolean" ? data.mounted : state.status.mounted,
                sync: {
                  ...state.status.sync,
                  state: data.state ?? state.status.sync.state,
                  pending_changes_count:
                    typeof data.pending_changes_count === "number"
                      ? data.pending_changes_count
                      : state.status.sync.pending_changes_count,
                  conflicts_count:
                    typeof data.conflicts_count === "number"
                      ? data.conflicts_count
                      : state.status.sync.conflicts_count,
                  state_token:
                    typeof data.state_token === "number"
                      ? data.state_token
                      : state.status.sync.state_token,
                },
              },
            });
          }
          break;
        default:
          break;
      }
    },
  };
}

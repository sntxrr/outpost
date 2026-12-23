// Pure presentation formatters for Outpost Drive Offline Manager (ADR-0039).

const BYTE_UNITS = ["B", "KiB", "MiB", "GiB", "TiB"];

/**
 * Formats a non-negative byte count into a human-readable binary unit string.
 * @param {number | null | undefined} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < BYTE_UNITS.length - 1) {
    value /= 1024;
    idx += 1;
  }
  if (idx === 0) {
    return `${Math.round(value)} B`;
  }
  return `${value.toFixed(1)} ${BYTE_UNITS[idx]}`;
}

const SOURCE_LABELS = {
  drive: "Outpost Drive",
  mobile: "Mobile",
  desktop: "Desktop",
  web: "Web",
  mcp: "MCP",
  server: "Outpost server",
  external: "External edit",
};

/**
 * Formats server conflict attribution from `last_modified_device_name` and `last_modified_source`.
 * @param {string | null | undefined} deviceName
 * @param {string | null | undefined} source
 * @returns {string}
 */
export function formatDeviceAttribution(deviceName, source) {
  const cleanName = typeof deviceName === "string" ? deviceName.trim() : "";
  const cleanSource = typeof source === "string" ? source.trim().toLowerCase() : "";
  const sourceLabel = SOURCE_LABELS[cleanSource] ?? (cleanSource || "");

  if (cleanName && sourceLabel) {
    return `${cleanName} (${sourceLabel})`;
  }
  if (cleanName) {
    return cleanName;
  }
  if (sourceLabel) {
    return sourceLabel;
  }
  return "Unknown device";
}

/**
 * Maps daemon sync state wire strings to canonical Outpost Drive display labels.
 * @param {string | null | undefined} state
 * @param {boolean} online
 * @returns {string}
 */
export function formatSyncStateLabel(state, online) {
  switch (state) {
    case "idle":
      return online ? "Up to date" : "Offline";
    case "syncing":
      return "Syncing";
    case "verifying_revocation":
      return "Verifying session";
    case "paused":
      return "Paused";
    case "offline":
      return "Offline";
    case "locked":
      return "Locked";
    case "signed_out":
      return "Signed out";
    case "error":
      return "Sync Error";
    default:
      return "Unknown";
  }
}

/**
 * Parses and formats an RFC 3339 string, numeric Unix-seconds string (e.g. `"1798013100"`
 * as emitted by the daemon for conflict timestamps), or Unix-seconds number in local time.
 * @param {string | number | null | undefined} raw
 * @returns {string}
 */
export function formatTimestamp(raw) {
  if (raw == null || raw === "") {
    return "Unknown time";
  }

  let date;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return "Unknown time";
    date = new Date(raw * 1000);
  } else {
    const trimmed = String(raw).trim();
    if (!trimmed) return "Unknown time";
    if (/^-?\d+$/.test(trimmed)) {
      const secs = Number(trimmed);
      date = new Date(secs * 1000);
    } else {
      date = new Date(trimmed);
    }
  }

  if (Number.isNaN(date.getTime())) {
    return String(raw);
  }

  try {
    return new Intl.DateTimeFormat(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(date);
  } catch {
    return date.toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
  }
}

const CURRENT_SHARE_STATUSES = new Set(["active", "paused", "target_missing"]);

/**
 * Resolves a safe copyable URL for a Drive `Share Link`.
 * Mirrors `ShareLink::copyable_url` in `outpost-drive-core`.
 * @param {{ url?: string | null, can_copy?: boolean, status?: string }} share
 * @param {string | null | undefined} instanceUrl
 * @returns {string | null}
 */
export function resolveShareCopyUrl(share, instanceUrl) {
  if (!share || !share.can_copy || !CURRENT_SHARE_STATUSES.has(share.status ?? "")) {
    return null;
  }
  const raw = typeof share.url === "string" ? share.url.trim() : "";
  if (!raw) {
    return null;
  }
  if (raw.startsWith("/")) {
    const base = typeof instanceUrl === "string" ? instanceUrl.trim().replace(/\/+$/, "") : "";
    if (!base) {
      return null;
    }
    return `${base}${raw}`;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return raw;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Converts a Share Link expiry preset to a UTC RFC 3339 timestamp string.
 * @param {"never" | "24h" | "7d" | "30d" | string} preset
 * @param {number} [nowMs]
 * @returns {string | null}
 */
export function computeExpiryIso(preset, nowMs = Date.now()) {
  const durationsMs = {
    "24h": 24 * 60 * 60 * 1000,
    "7d": 7 * 24 * 60 * 60 * 1000,
    "30d": 30 * 24 * 60 * 60 * 1000,
  };
  if (!preset || preset === "never") {
    return null;
  }
  const delta = durationsMs[preset];
  if (delta) {
    return new Date(nowMs + delta).toISOString();
  }
  const parsed = new Date(preset);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return parsed.toISOString();
}

/**
 * Replaces a leading home directory prefix with `~` for clean display.
 * @param {string | null | undefined} fullPath
 * @param {string | null | undefined} homeDir
 * @returns {string}
 */
export function shortMountPath(fullPath, homeDir) {
  const clean = typeof fullPath === "string" ? fullPath : "";
  if (!clean) {
    return "~/Outpost Drive";
  }
  const home = typeof homeDir === "string" ? homeDir.replace(/\/+$/, "") : "";
  if (home && (clean === home || clean.startsWith(`${home}/`))) {
    return `~${clean.slice(home.length)}`;
  }
  return clean;
}

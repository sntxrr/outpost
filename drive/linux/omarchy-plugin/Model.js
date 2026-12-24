// Pure-JS state reducers, IPC wire builders/parsers, markup neutralization,
// URL validation, and argv-array command builders for the Outpost Drive
// Omarchy 4.6+ omarchy-shell plugin (Ticket #1299 / ADR-0039).
//
// Loaded both by QML (`import "Model.js" as Model`) and Node.js tests.

var PLUGIN_ID = "com.tumbleweedlabs.outpost-drive"
var IPC_PROTOCOL_VERSION = 1
var DEFAULT_LEASE_TTL_SECS = 60
var MAX_IPC_LINE_CHARS = 1024 * 1024
var MAX_LIST_ITEMS = 500
var MAX_TEXT_LEN = 512
var MAX_URL_LEN = 4096

var VALID_TABS = {
  status: true,
  offline: true,
  conflicts: true,
  shares: true
}

var BAR_ICON_GLYPHS = {
  idle: "\udb80\udd5f",
  syncing: "\udb81\ude3f",
  paused: "\udb80\udd64",
  conflict: "\udb82\udde0"
}

var SUPPORTED_FILE_MANAGERS = [
  { key: "folio", name: "Folio" },
  { key: "strata", name: "Strata" },
  { key: "nautilus", name: "Files" },
  { key: "dolphin", name: "Dolphin" },
  { key: "nemo", name: "Nemo" },
  { key: "caja", name: "Caja" }
]

var SUBSCRIBE_EVENTS = [
  "status_changed",
  "item_status_changed",
  "conflicts_changed",
  "revocation",
  "update_changed",
  "tray_mode_changed",
  "open_ui_requested",
  "resync_required"
]

function boundedString(value, maxLen) {
  var limit = (typeof maxLen === "number" && maxLen > 0) ? maxLen : MAX_TEXT_LEN
  var text = value === undefined || value === null ? "" : String(value)
  return text.length > limit ? text.slice(0, limit) : text
}

// Single-pass template formatter for "%1", "%2", ... placeholders.
// Uses a replacement callback so "$" sequences (e.g. "$&", "$1") and literal
// "%2" inside user-supplied filenames can never corrupt substituted text.
function formatTemplate(template, args) {
  var src = String(template || "")
  var values = Array.isArray(args) ? args : []
  return src.replace(/%([1-9])/g, function(match, digit) {
    var idx = parseInt(digit, 10) - 1
    if (idx < 0 || idx >= values.length) return match
    return String(values[idx] === undefined || values[idx] === null ? "" : values[idx])
  })
}

// Neutralizes angle-bracket markup, Unicode bidirectional override/isolate
// controls, and ASCII control characters for Omarchy-owned tooltip or
// notification sinks. All plugin-owned Text elements additionally enforce
// Text.PlainText.
function neutralizeMarkup(raw, maxLen) {
  var text = boundedString(raw, maxLen || MAX_TEXT_LEN)
  text = text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "")
  text = text.replace(/[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/g, "")
  text = text.replace(/[\r\n\t]+/g, " ")
  text = text.replace(/</g, "\u2039").replace(/>/g, "\u203a")
  text = text.replace(/\s{2,}/g, " ").trim()
  var limit = (typeof maxLen === "number" && maxLen > 0) ? maxLen : MAX_TEXT_LEN
  return text.length > limit ? text.slice(0, limit) : text
}

function safeHttpsUrl(raw) {
  if (typeof raw !== "string") return ""
  var text = raw.trim()
  if (!text || text.length > MAX_URL_LEN) return ""
  if (/[\x00-\x20\x7f-\x9f\\<>"']/.test(text)) return ""
  if (/^[a-z]+:\/\/[^/?#]*@/i.test(text)) return ""
  var match = text.match(/^(https?):\/\/([^/?#]+)([\s\S]*)$/i)
  if (!match) return ""
  var scheme = match[1].toLowerCase()
  var authority = match[2]
  var rest = match[3] || ""
  var hostOnly = authority
  if (hostOnly.charAt(0) === "[") {
    var closeIdx = hostOnly.indexOf("]")
    if (closeIdx === -1) return ""
    hostOnly = hostOnly.slice(0, closeIdx + 1).toLowerCase()
  } else {
    hostOnly = hostOnly.split(":")[0].toLowerCase()
  }
  if (!hostOnly) return ""
  var isLoopback = hostOnly === "localhost" || hostOnly === "127.0.0.1" || hostOnly === "[::1]"
  if (scheme === "http" && !isLoopback) return ""
  if (scheme === "https" && !/^[a-z0-9.\-\[\]:]+$/.test(hostOnly)) return ""
  return scheme + "://" + authority + rest
}

function isSafeAbsPath(raw) {
  if (typeof raw !== "string") return false
  if (raw.length === 0 || raw.length > MAX_URL_LEN) return false
  if (raw.charAt(0) !== "/") return false
  if (/[\x00-\x1f\x7f]/.test(raw)) return false
  return true
}

function isSafeNonEmptyPath(raw) {
  if (typeof raw !== "string") return false
  if (raw.length === 0 || raw.length > MAX_URL_LEN) return false
  if (/^\s+$/.test(raw)) return false
  if (/[\x00-\x1f\x7f]/.test(raw)) return false
  return true
}

function isSafeNonEmptyToken(raw) {
  if (typeof raw !== "string") return false
  if (raw.length === 0 || raw.length > 512) return false
  if (/[\x00-\x1f\x7f]/.test(raw)) return false
  return true
}

// Strips only trailing line endings from picker stdout while preserving valid
// leading/trailing spaces in filenames and directory names.
function stripTrailingNewlines(raw) {
  if (typeof raw !== "string") return ""
  return raw.replace(/[\r\n]+$/, "")
}

function normalizeTab(raw) {
  var key = String(raw || "").trim().toLowerCase()
  return VALID_TABS[key] ? key : "status"
}

function parentDirOf(absPath, fallbackDir) {
  if (!isSafeAbsPath(absPath)) {
    return isSafeAbsPath(fallbackDir) ? fallbackDir : ""
  }
  var trimmed = absPath.replace(/\/+$/, "")
  if (!trimmed) return "/"
  var slash = trimmed.lastIndexOf("/")
  if (slash <= 0) return "/"
  return trimmed.slice(0, slash)
}

function resolveSocketPath(envSocket, xdgRuntimeDir, uidFallback) {
  var explicit = stripTrailingNewlines(String(envSocket || ""))
  if (isSafeAbsPath(explicit)) return explicit
  var runtime = stripTrailingNewlines(String(xdgRuntimeDir || "")).replace(/\/+$/, "")
  if (isSafeAbsPath(runtime)) return runtime + "/outpost-drive/ipc.sock"
  var uid = String(uidFallback || "").trim()
  if (/^[0-9]+$/.test(uid)) return "/run/user/" + uid + "/outpost-drive/ipc.sock"
  return ""
}

// ----------------------------------------------------------------- IPC Wire

function buildRpcRequest(id, method, params) {
  var envelope = {
    v: IPC_PROTOCOL_VERSION,
    id: String(id || ""),
    method: String(method || "")
  }
  if (params !== undefined && params !== null) {
    envelope.params = params
  }
  return JSON.stringify(envelope)
}

function buildLeaseRequest(id, ttlSecs, release) {
  var isRelease = release === true
  var params = {
    plugin_id: PLUGIN_ID,
    release: isRelease
  }
  if (!isRelease) {
    var ttl = Number(ttlSecs || DEFAULT_LEASE_TTL_SECS)
    if (!isFinite(ttl) || ttl < 5) ttl = DEFAULT_LEASE_TTL_SECS
    if (ttl > 300) ttl = 300
    params.kind = "omarchy_shell"
    params.ttl_secs = Math.round(ttl)
  }
  return buildRpcRequest(id, "lease_plugin", params)
}

function buildSubscribeRequest(id) {
  return buildRpcRequest(id, "subscribe", {
    events: SUBSCRIBE_EVENTS.slice()
  })
}

function parseIpcMessage(rawLine) {
  var text = typeof rawLine === "string" ? rawLine.trim() : ""
  if (!text || text.length > MAX_IPC_LINE_CHARS) {
    return { kind: "invalid", reason: "empty_or_oversized" }
  }
  var parsed
  try {
    parsed = JSON.parse(text)
  } catch (e) {
    return { kind: "invalid", reason: "json_error" }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "invalid", reason: "not_object" }
  }
  if (typeof parsed.ok === "boolean") {
    return {
      kind: "response",
      id: parsed.id === undefined || parsed.id === null ? "" : String(parsed.id),
      ok: parsed.ok,
      result: parsed.result !== undefined ? parsed.result : null,
      error: parsed.error && typeof parsed.error === "object"
        ? {
            code: boundedString(parsed.error.code, 128),
            message: boundedString(parsed.error.message, MAX_TEXT_LEN)
          }
        : null
    }
  }
  if (typeof parsed.event === "string") {
    return {
      kind: "event",
      seq: Number(parsed.seq || 0),
      event: parsed.event,
      data: parsed.data !== undefined ? parsed.data : null
    }
  }
  return { kind: "invalid", reason: "unknown_envelope" }
}

// ------------------------------------------------------------ Argv Builders

function buildOpenUiArgv(tab) {
  return ["outpost-drive", "open-ui", "--tab", normalizeTab(tab)]
}

function buildConflictOpenArgv(conflictId, side) {
  var id = String(conflictId || "").trim()
  if (!isSafeNonEmptyToken(id)) return []
  var flag = side === "server" ? "--server" : (side === "mine" ? "--mine" : "")
  if (!flag) return []
  return ["outpost-drive", "conflicts", "open", flag, "--", id]
}

function buildOpenFolderArgv(absPath) {
  if (!isSafeAbsPath(absPath)) return []
  return ["xdg-open", absPath]
}

function buildFolioOpenArgv(absPath) {
  return buildOpenFolderArgv(absPath)
}

function buildDetectFileManagerArgv() {
  return ["xdg-mime", "query", "default", "inode/directory"]
}

function classifyFileManagerDesktopId(rawDesktopId) {
  var clean = stripTrailingNewlines(String(rawDesktopId || "")).trim()
  if (!clean) {
    return { desktopId: "", name: "", supported: true }
  }
  var lower = clean.toLowerCase()
  for (var i = 0; i < SUPPORTED_FILE_MANAGERS.length; i++) {
    if (lower.indexOf(SUPPORTED_FILE_MANAGERS[i].key) !== -1) {
      return {
        desktopId: boundedString(clean, 128),
        name: SUPPORTED_FILE_MANAGERS[i].name,
        supported: true
      }
    }
  }
  var base = clean.replace(/\.desktop$/i, "")
  var dotIdx = base.lastIndexOf(".")
  if (dotIdx !== -1 && dotIdx + 1 < base.length) {
    base = base.slice(dotIdx + 1)
  }
  base = neutralizeMarkup(base, 64)
  if (base.length > 0) {
    base = base.charAt(0).toUpperCase() + base.slice(1)
  }
  return {
    desktopId: boundedString(clean, 128),
    name: base || boundedString(clean, 64),
    supported: false
  }
}

function buildWlCopyArgv(text) {
  var value = String(text || "")
  if (!value || value.length > MAX_URL_LEN || value.indexOf("\x00") !== -1) return []
  return ["wl-copy", "--", value]
}

function buildFolderPickerArgv(tool, startDir, title) {
  var safeTitle = neutralizeMarkup(title || "Choose folder", 120)
  var safeDir = isSafeAbsPath(startDir) ? startDir : "/"
  var dirSlash = safeDir.charAt(safeDir.length - 1) === "/" ? safeDir : safeDir + "/"
  if (tool === "kdialog") {
    return ["kdialog", "--getexistingdirectory", safeDir, "--title", safeTitle]
  }
  return [
    "zenity",
    "--file-selection",
    "--directory",
    "--title=" + safeTitle,
    "--filename=" + dirSlash
  ]
}

function buildFilePickerArgv(tool, startDir, title) {
  var safeTitle = neutralizeMarkup(title || "Choose file", 120)
  var safeDir = isSafeAbsPath(startDir) ? startDir : "/"
  var dirSlash = safeDir.charAt(safeDir.length - 1) === "/" ? safeDir : safeDir + "/"
  if (tool === "kdialog") {
    return ["kdialog", "--getopenfilename", safeDir, "--title", safeTitle]
  }
  return [
    "zenity",
    "--file-selection",
    "--title=" + safeTitle,
    "--filename=" + dirSlash
  ]
}

function formatConflictAttribution(deviceName, source) {
  var dev = boundedString(deviceName, 128).trim()
  var src = boundedString(source, 64).trim()
  if (dev && src) return dev + " via " + src
  if (dev) return dev
  if (src) return src
  return ""
}

function buildConflictNotificationArgv(conflict, totalCount, mountpoint, labels) {
  var l = labels || {}
  var count = Math.max(1, Number(totalCount || 1))
  var headlineRaw = count === 1
    ? (l.headlineOne || "Outpost Drive Sync Conflict")
    : formatTemplate(l.headlineOther || "Outpost Drive — %1 Sync Conflicts", [String(count)])
  var safeHeadline = neutralizeMarkup(headlineRaw, 160)
  if (!safeHeadline || safeHeadline.charAt(0) === "-") {
    safeHeadline = "Outpost Drive Sync Conflict"
  }

  var safePath = neutralizeMarkup((conflict && (conflict.localPath || conflict.local_path)) || "File", 180)
  var attr = formatConflictAttribution(
    conflict && (conflict.serverDeviceName || conflict.server_device_name),
    conflict && (conflict.serverSource || conflict.server_source)
  )
  var safeAttr = neutralizeMarkup(attr, 120)

  var bodyRaw = safeAttr
    ? formatTemplate(l.bodyWithDevice || "%1 changed on %2 while you had local edits.", [safePath, safeAttr])
    : formatTemplate(l.bodyNoDevice || "%1 changed on the server while you had local edits.", [safePath])
  var safeBody = neutralizeMarkup(bodyRaw, 320)

  var resolveLabel = neutralizeMarkup(l.actionResolve || "Resolve Conflict", 64) || "Resolve Conflict"
  var folderLabel = neutralizeMarkup(l.actionOpenFolder || l.actionFolio || "Open folder", 64) || "Open folder"

  var absPath = conflict && (conflict.localAbsPath || conflict.local_abs_path)
  var targetDir = parentDirOf(absPath, mountpoint)

  var argv = [
    "omarchy-notification-send",
    "--app-name", "Outpost Drive",
    "-u", "normal",
    "-g", "\udb80\udc26",
    "--body-text", safeBody,
    safeHeadline,
    "--action", resolveLabel, "outpost-drive", "open-ui", "--tab", "conflicts"
  ]

  if (isSafeAbsPath(targetDir)) {
    argv.push("--action", folderLabel, "xdg-open", targetDir)
  }
  return argv
}

// Standalone CLI fallback argv builders (used ONLY under a service-less replacement bar).
function buildCliStatusArgv() {
  return ["outpost-drive", "--json", "status"]
}

function buildCliOfflineListArgv() {
  return ["outpost-drive", "--json", "offline", "list"]
}

function buildCliMarkOfflineArgv(path) {
  var p = typeof path === "string" ? path : ""
  if (!isSafeNonEmptyPath(p)) return []
  return ["outpost-drive", "--json", "offline", "--", p]
}

function buildCliFreeAutoCacheArgv() {
  return ["outpost-drive", "--json", "free-up-space"]
}

function buildCliFreeItemArgv(path) {
  var p = typeof path === "string" ? path : ""
  if (!isSafeNonEmptyPath(p)) return []
  return ["outpost-drive", "--json", "free-up-space", "--", p]
}

function buildCliConflictsListArgv() {
  return ["outpost-drive", "--json", "conflicts", "list"]
}

var VALID_CONFLICT_RESOLUTIONS = {
  keep_mine: true,
  keep_server: true,
  keep_both: true,
  confirm_trash_revoke_shares: true,
  cancel_trash_keep_file: true
}

var VALID_BULK_CONFLICT_RESOLUTIONS = {
  keep_mine: true,
  keep_server: true,
  keep_both: true
}

function isValidConflictResolution(choice, bulk) {
  var key = String(choice || "").trim()
  return bulk === true
    ? VALID_BULK_CONFLICT_RESOLUTIONS[key] === true
    : VALID_CONFLICT_RESOLUTIONS[key] === true
}

function isTrashImpactHoldConflict(conflict) {
  if (!conflict || typeof conflict !== "object") return false
  return conflict.kind === "trash_impact_hold" ||
    conflict.reason === "trash_share_link_impact" ||
    conflict.reason === "trash_impact_hold"
}

function hasStandardConflicts(conflicts) {
  if (!Array.isArray(conflicts)) return false
  for (var i = 0; i < conflicts.length; i++) {
    var c = conflicts[i]
    if (c && !c.isTrashImpactHold && !isTrashImpactHoldConflict(c)) return true
  }
  return false
}

function buildCliResolveConflictArgv(conflictId, all, choice) {
  var flag = ""
  if (choice === "keep_mine") flag = "--keep-mine"
  else if (choice === "keep_server") flag = "--keep-server"
  else if (choice === "keep_both") flag = "--keep-both"
  else if (choice === "confirm_trash_revoke_shares") flag = "--confirm-trash"
  else if (choice === "cancel_trash_keep_file") flag = "--keep-file"
  if (!flag) return []
  if (all === true) {
    if (!isValidConflictResolution(choice, true)) return []
    return ["outpost-drive", "--json", "conflicts", "resolve", "--all", flag]
  }
  var id = String(conflictId || "").trim()
  if (!isSafeNonEmptyToken(id)) return []
  return ["outpost-drive", "--json", "conflicts", "resolve", flag, "--", id]
}

function buildCliSharesListArgv() {
  return ["outpost-drive", "--json", "share", "list"]
}

function buildCliCreateShareArgv(path, label, expiresIso, usePasswordStdin) {
  var p = typeof path === "string" ? path : ""
  if (!isSafeNonEmptyPath(p)) return []
  var argv = ["outpost-drive", "--json", "share", "create"]
  var lbl = String(label || "").trim()
  if (lbl && isSafeNonEmptyToken(lbl)) {
    argv.push("--label", lbl)
  }
  var exp = String(expiresIso || "").trim()
  if (exp && isSafeNonEmptyToken(exp)) {
    argv.push("--expires", exp)
  }
  if (usePasswordStdin === true) {
    argv.push("--password-stdin")
  }
  argv.push("--", p)
  return argv
}

function buildCliRevokeShareArgv(shareId) {
  var id = String(shareId || "").trim()
  if (!isSafeNonEmptyToken(id)) return []
  return ["outpost-drive", "--json", "share", "revoke", "--", id]
}

function buildCliSyncArgv(action) {
  if (action !== "pause" && action !== "resume" && action !== "now") return []
  return ["outpost-drive", "--json", "sync", action]
}

function buildCliLoginArgv(serverUrl) {
  var safe = safeHttpsUrl(serverUrl)
  if (!safe) return []
  return ["outpost-drive", "--json", "login", "--server", safe]
}

function buildCliLogoutArgv(mode) {
  var m = String(mode || "normal").trim().toLowerCase()
  if (m === "" || m === "normal") return ["outpost-drive", "--json", "logout"]
  if (m === "export") return ["outpost-drive", "--json", "logout", "--export-unsaved"]
  if (m === "discard") return ["outpost-drive", "--json", "logout", "--discard"]
  return []
}

// Parses shorthand durations ("30m", "24h", "7d") or UTC RFC 3339 strings into
// canonical ISO-8601 UTC string for CreateShareParams.expires_at.
function parseShareExpiresToIso(raw, nowMs) {
  var text = String(raw || "").trim()
  if (!text) return { ok: true, iso: null, error: "" }

  var rel = text.match(/^([1-9][0-9]*)([mhd])$/i)
  if (rel) {
    var qty = parseInt(rel[1], 10)
    var unit = rel[2].toLowerCase()
    var mult = unit === "m" ? 60 * 1000 : (unit === "h" ? 3600 * 1000 : 86400 * 1000)
    var maxMs = 3650 * 86400 * 1000
    var delta = qty * mult
    if (!isFinite(delta) || delta <= 0 || delta > maxMs) {
      return { ok: false, iso: null, error: "Expiry duration out of range" }
    }
    var base = (typeof nowMs === "number" && isFinite(nowMs)) ? nowMs : Date.now()
    return { ok: true, iso: new Date(base + delta).toISOString().replace(/\.\d{3}Z$/, "Z"), error: "" }
  }

  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(text)) {
    var parsed = Date.parse(text)
    if (isFinite(parsed)) {
      return { ok: true, iso: new Date(parsed).toISOString().replace(/\.\d{3}Z$/, "Z"), error: "" }
    }
  }
  return { ok: false, iso: null, error: "Use a duration like 24h or 7d, or a UTC timestamp" }
}

// Summarizes ResolveConflictResult accurately without hiding partial or total failures.
function summarizeResolveResult(raw) {
  var resolvedCount = raw && typeof raw === "object" ? Math.max(0, Number(raw.resolved_count || 0)) : 0
  var failedList = []
  if (raw && Array.isArray(raw.failed)) {
    for (var i = 0; i < Math.min(raw.failed.length, 20); i++) {
      var entry = boundedString(raw.failed[i], 180).trim()
      if (entry) failedList.push(entry)
    }
  }
  return {
    resolvedCount: resolvedCount,
    failedCount: failedList.length,
    failedDetail: failedList.slice(0, 3).join("; "),
    allSucceeded: resolvedCount > 0 && failedList.length === 0,
    partialFailure: resolvedCount > 0 && failedList.length > 0,
    totalFailure: resolvedCount === 0 && failedList.length > 0
  }
}

// ------------------------------------------------------------ State Reducers

function defaultStatus() {
  return {
    daemonPid: 0,
    version: "",
    mountpoint: "",
    mounted: false,
    account: {
      signedIn: false,
      instanceUrl: "",
      userId: "",
      locked: false,
      lockReason: ""
    },
    sync: {
      state: "stopped",
      online: false,
      paused: false,
      cursorSeq: 0,
      pendingChangesCount: 0,
      activeTransfers: 0,
      conflictsCount: 0,
      stateToken: 0,
      lastError: ""
    },
    cache: {
      autoCacheBytes: 0,
      availableOfflineBytes: 0,
      effectiveCapBytes: 0,
      filesystemFreeBytes: 0,
      autoCachePaused: false,
      offlineItemsCount: 0,
      autoCacheRatio: 0
    },
    compatibility: {
      state: "unknown",
      showBanner: false,
      blocking: false,
      syncPaused: false,
      headline: "",
      detail: "",
      actionUrl: "",
      missingCapabilities: []
    },
    update: {
      available: false,
      state: "not_checked_yet",
      currentVersion: "",
      latestVersion: "",
      headline: "",
      detail: "",
      releaseUrl: ""
    }
  }
}

function reduceDaemonStatus(raw) {
  var out = defaultStatus()
  if (!raw || typeof raw !== "object") return out

  out.daemonPid = Number(raw.daemon_pid || 0)
  out.version = boundedString(raw.version, 64)
  out.mountpoint = boundedString(raw.mountpoint, MAX_URL_LEN)
  out.mounted = raw.mounted === true

  var acc = raw.account && typeof raw.account === "object" ? raw.account : {}
  out.account = {
    signedIn: acc.signed_in === true,
    instanceUrl: boundedString(acc.instance_url, MAX_URL_LEN),
    userId: boundedString(acc.user_id, 128),
    locked: acc.locked === true,
    lockReason: boundedString(acc.lock_reason, 128)
  }

  var sy = raw.sync && typeof raw.sync === "object" ? raw.sync : {}
  out.sync = {
    state: boundedString(sy.state || "stopped", 32),
    online: sy.online === true,
    paused: sy.paused === true,
    cursorSeq: Number(sy.cursor_seq || 0),
    pendingChangesCount: Math.max(0, Number(sy.pending_changes_count || 0)),
    activeTransfers: Math.max(0, Number(sy.active_transfers || 0)),
    conflictsCount: Math.max(0, Number(sy.conflicts_count || 0)),
    stateToken: Number(sy.state_token || 0),
    lastError: boundedString(sy.last_error, MAX_TEXT_LEN)
  }

  var ca = raw.cache && typeof raw.cache === "object" ? raw.cache : null
  if (ca) {
    var autoBytes = Math.max(0, Number(ca.auto_cache_bytes || 0))
    var capBytes = Math.max(0, Number(ca.effective_cap_bytes || 0))
    out.cache = {
      autoCacheBytes: autoBytes,
      availableOfflineBytes: Math.max(0, Number(ca.available_offline_bytes || 0)),
      effectiveCapBytes: capBytes,
      filesystemFreeBytes: Math.max(0, Number(ca.filesystem_free_bytes || 0)),
      autoCachePaused: ca.auto_cache_paused === true,
      offlineItemsCount: Math.max(0, Number(ca.offline_items_count || 0)),
      autoCacheRatio: capBytes > 0 ? Math.min(1, autoBytes / capBytes) : 0
    }
  }

  var upd = raw.updates && typeof raw.updates === "object" ? raw.updates : null
  if (upd) {
    var compat = upd.compatibility && typeof upd.compatibility === "object" ? upd.compatibility : {}
    var compatState = boundedString(compat.state || "unknown", 40)
    var blocking = compatState === "client_too_old" || compatState === "server_too_old"
    var warnCompat = compatState === "update_recommended"
    var missing = []
    if (Array.isArray(compat.missing_capabilities)) {
      for (var i = 0; i < Math.min(compat.missing_capabilities.length, 16); i++) {
        var mc = compat.missing_capabilities[i]
        if (mc && typeof mc === "object") {
          missing.push({
            capability: boundedString(mc.capability, 64),
            message: boundedString(mc.message, 256)
          })
        }
      }
    }
    var actionUrl = safeHttpsUrl(upd.action_url || "")
    out.compatibility = {
      state: compatState,
      showBanner: blocking || warnCompat || missing.length > 0,
      blocking: blocking,
      syncPaused: compat.sync_paused === true,
      headline: boundedString(compat.headline || upd.banner_headline, 180),
      detail: boundedString(compat.detail || upd.banner_detail, MAX_TEXT_LEN),
      actionUrl: actionUrl,
      missingCapabilities: missing
    }

    var u = upd.update && typeof upd.update === "object" ? upd.update : {}
    var uState = boundedString(u.state || "not_checked_yet", 40)
    var isAvail = uState === "update_available"
    out.update = {
      available: isAvail,
      state: uState,
      currentVersion: boundedString(u.current_version, 64),
      latestVersion: boundedString(u.latest_version, 64),
      headline: boundedString(u.notice_headline, 180),
      detail: boundedString(u.notice_detail, MAX_TEXT_LEN),
      releaseUrl: safeHttpsUrl(u.release_url || upd.action_url || "")
    }
  }

  return out
}

function reduceOfflineList(raw) {
  var list = raw && Array.isArray(raw.items) ? raw.items : []
  var out = []
  var cap = Math.min(list.length, MAX_LIST_ITEMS)
  for (var i = 0; i < cap; i++) {
    var it = list[i]
    if (!it || typeof it !== "object") continue
    var syncState = boundedString(it.sync_state || "available_offline", 32)
    var blockedReason = syncState === "conflict"
      ? "conflict"
      : (syncState === "pending_changes" || syncState === "uploading" ? "pending" : "")
    var itemPath = boundedString(it.path, MAX_URL_LEN)
    out.push({
      itemId: boundedString(it.item_id, 128),
      path: itemPath,
      relPath: boundedString(it.rel_path || it.path, MAX_TEXT_LEN),
      kind: boundedString(it.kind || "file", 16),
      recursive: it.recursive === true,
      syncState: syncState,
      displayLabel: boundedString(it.display_label || "Available Offline", 64),
      sizeBytes: Math.max(0, Number(it.size_bytes || 0)),
      markedAt: Number(it.marked_at || 0),
      canFree: blockedReason === "" && isSafeNonEmptyPath(itemPath),
      freeBlockedReason: blockedReason
    })
  }
  return out
}

function reduceConflictList(raw, mountpoint) {
  var list = raw && Array.isArray(raw.conflicts) ? raw.conflicts : []
  var out = []
  var cap = Math.min(list.length, MAX_LIST_ITEMS)
  for (var i = 0; i < cap; i++) {
    var c = list[i]
    if (!c || typeof c !== "object") continue
    var localAbs = boundedString(c.local_abs_path, MAX_URL_LEN)
    var serverAbs = boundedString(c.server_copy_abs_path, MAX_URL_LEN)
    var attr = formatConflictAttribution(c.server_device_name, c.server_source)
    var isTrashHold = isTrashImpactHoldConflict(c)
    out.push({
      id: boundedString(c.id, 128),
      itemId: boundedString(c.item_id, 128),
      kind: boundedString(c.kind || (isTrashHold ? "trash_impact_hold" : ""), 64),
      isTrashImpactHold: isTrashHold,
      localPath: boundedString(c.local_path, MAX_TEXT_LEN),
      localAbsPath: localAbs,
      serverCopyAbsPath: serverAbs,
      parentDir: parentDirOf(localAbs, mountpoint),
      localModifiedAt: boundedString(c.local_modified_at, 64),
      serverModifiedAt: boundedString(c.server_modified_at, 64),
      serverDeviceName: boundedString(c.server_device_name, 128),
      serverSource: boundedString(c.server_source, 64),
      attribution: attr,
      activeShareCount: Math.max(0, Number(c.active_share_count || 0)),
      affectedItemCount: Math.max(0, Number(c.affected_item_count || 0)),
      reason: boundedString(c.reason || "version_conflict", 64),
      createdAt: Number(c.created_at || 0),
      canOpenMine: isSafeAbsPath(localAbs),
      canOpenServer: isSafeAbsPath(serverAbs)
    })
  }
  return out
}

function diffNewConflicts(previousSeenMap, currentConflicts) {
  var prev = previousSeenMap && typeof previousSeenMap === "object" ? previousSeenMap : {}
  var nextSeen = {}
  var newlySeen = []
  var list = Array.isArray(currentConflicts) ? currentConflicts : []
  for (var i = 0; i < list.length; i++) {
    var c = list[i]
    if (!c || !c.id) continue
    nextSeen[c.id] = true
    if (!prev[c.id]) {
      newlySeen.push(c)
    }
  }
  return {
    newConflicts: newlySeen,
    nextSeenMap: nextSeen
  }
}

function reduceShareList(raw) {
  var list = raw && Array.isArray(raw.shares) ? raw.shares : []
  var out = []
  var cap = Math.min(list.length, MAX_LIST_ITEMS)
  for (var i = 0; i < cap; i++) {
    var s = list[i]
    if (!s || typeof s !== "object") continue
    var safeUrl = safeHttpsUrl(s.url || "")
    var target = boundedString(s.item_path || s.item_name || s.item_id, MAX_TEXT_LEN)
    out.push({
      id: boundedString(s.id, 128),
      itemId: boundedString(s.item_id, 128),
      displayTarget: target,
      itemKind: boundedString(s.item_kind || "file", 16),
      label: boundedString(s.label, 160),
      status: boundedString(s.status || "active", 32),
      safeUrl: safeUrl,
      canCopy: s.can_copy === true && safeUrl !== "",
      passwordProtected: s.password_protected === true,
      viewCount: Math.max(0, Number(s.view_count || 0)),
      downloadCount: Math.max(0, Number(s.download_count || 0)),
      expiresAt: boundedString(s.expires_at, 64),
      createdAt: boundedString(s.created_at, 64)
    })
  }
  return out
}

function computeBarState(status, daemonReachable) {
  var st = status || defaultStatus()
  var conflicts = st.sync ? Number(st.sync.conflictsCount || 0) : 0
  if (!daemonReachable) {
    return {
      key: "stopped",
      iconVariant: "paused",
      iconGlyph: BAR_ICON_GLYPHS.paused,
      syncing: false,
      alarming: false,
      dimmed: true,
      active: false,
      conflictCount: 0
    }
  }
  if (st.account.locked) {
    return {
      key: "locked",
      iconVariant: "conflict",
      iconGlyph: BAR_ICON_GLYPHS.conflict,
      syncing: false,
      alarming: true,
      dimmed: false,
      active: false,
      conflictCount: conflicts
    }
  }
  if (!st.account.signedIn) {
    return {
      key: "signedOut",
      iconVariant: "paused",
      iconGlyph: BAR_ICON_GLYPHS.paused,
      syncing: false,
      alarming: false,
      dimmed: true,
      active: false,
      conflictCount: 0
    }
  }
  if (st.compatibility.blocking || st.sync.state === "error" || conflicts > 0) {
    return {
      key: conflicts > 0 ? "conflicts" : "error",
      iconVariant: "conflict",
      iconGlyph: BAR_ICON_GLYPHS.conflict,
      syncing: false,
      alarming: true,
      dimmed: false,
      active: !st.sync.paused,
      conflictCount: conflicts
    }
  }
  if (st.sync.paused || st.sync.state === "paused") {
    return {
      key: "paused",
      iconVariant: "paused",
      iconGlyph: BAR_ICON_GLYPHS.paused,
      syncing: false,
      alarming: false,
      dimmed: true,
      active: false,
      conflictCount: 0
    }
  }
  if (!st.sync.online || st.sync.state === "offline") {
    return {
      key: "offline",
      iconVariant: "paused",
      iconGlyph: BAR_ICON_GLYPHS.paused,
      syncing: false,
      alarming: false,
      dimmed: true,
      active: true,
      conflictCount: 0
    }
  }
  if (st.sync.state === "syncing" || st.sync.activeTransfers > 0 || st.sync.pendingChangesCount > 0) {
    return {
      key: "syncing",
      iconVariant: "syncing",
      iconGlyph: BAR_ICON_GLYPHS.syncing,
      syncing: true,
      alarming: false,
      dimmed: false,
      active: true,
      conflictCount: 0
    }
  }
  return {
    key: "idle",
    iconVariant: "idle",
    iconGlyph: BAR_ICON_GLYPHS.idle,
    syncing: false,
    alarming: false,
    dimmed: false,
    active: true,
    conflictCount: 0
  }
}

// --------------------------------------------------------------- Formatters

function formatNumberSafe(value, decimals, fmt) {
  if (typeof fmt === "function") {
    return decimals === undefined ? String(fmt(value)) : String(fmt(value, decimals))
  }
  var n = Number(value)
  if (!isFinite(n)) return "0"
  return decimals === undefined ? String(n) : Number(n.toFixed(decimals)).toString()
}

function formatBytes(bytes, fmt) {
  var value = Number(bytes || 0)
  if (!isFinite(value) || value <= 0) return formatNumberSafe(0, undefined, fmt) + " B"
  var units = ["B", "KiB", "MiB", "GiB", "TiB"]
  var idx = 0
  while (value >= 1024 && idx < units.length - 1) {
    value = value / 1024
    idx++
  }
  var decimals = idx === 0 || value >= 100 ? 0 : (value >= 10 ? 1 : 2)
  return formatNumberSafe(Number(value.toFixed(decimals)), undefined, fmt) + " " + units[idx]
}

function formatShortTimestamp(raw, unknownLabel) {
  var fallback = unknownLabel || "Unknown time"
  if (raw === undefined || raw === null) return fallback
  var ms = NaN
  if (typeof raw === "number") {
    if (!isFinite(raw)) return fallback
    ms = raw * 1000
  } else {
    var text = String(raw).trim()
    if (!text) return fallback
    if (/^-?\d+(?:\.\d+)?$/.test(text)) {
      ms = Number(text) * 1000
    } else {
      ms = Date.parse(text)
    }
    if (!isFinite(ms)) return boundedString(text, 32)
  }
  var d = new Date(ms)
  if (!isFinite(d.getTime())) return fallback
  function pad(n) { return n < 10 ? "0" + n : String(n) }
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate())
    + " " + pad(d.getHours()) + ":" + pad(d.getMinutes())
}

if (typeof module !== "undefined") {
  module.exports = {
    PLUGIN_ID: PLUGIN_ID,
    IPC_PROTOCOL_VERSION: IPC_PROTOCOL_VERSION,
    DEFAULT_LEASE_TTL_SECS: DEFAULT_LEASE_TTL_SECS,
    MAX_LIST_ITEMS: MAX_LIST_ITEMS,
    BAR_ICON_GLYPHS: BAR_ICON_GLYPHS,
    SUBSCRIBE_EVENTS: SUBSCRIBE_EVENTS,
    boundedString: boundedString,
    formatTemplate: formatTemplate,
    neutralizeMarkup: neutralizeMarkup,
    safeHttpsUrl: safeHttpsUrl,
    isSafeAbsPath: isSafeAbsPath,
    isSafeNonEmptyPath: isSafeNonEmptyPath,
    isSafeNonEmptyToken: isSafeNonEmptyToken,
    stripTrailingNewlines: stripTrailingNewlines,
    normalizeTab: normalizeTab,
    parentDirOf: parentDirOf,
    resolveSocketPath: resolveSocketPath,
    buildRpcRequest: buildRpcRequest,
    buildLeaseRequest: buildLeaseRequest,
    buildSubscribeRequest: buildSubscribeRequest,
    parseIpcMessage: parseIpcMessage,
    buildOpenUiArgv: buildOpenUiArgv,
    buildConflictOpenArgv: buildConflictOpenArgv,
    buildOpenFolderArgv: buildOpenFolderArgv,
    buildFolioOpenArgv: buildFolioOpenArgv,
    buildDetectFileManagerArgv: buildDetectFileManagerArgv,
    classifyFileManagerDesktopId: classifyFileManagerDesktopId,
    buildWlCopyArgv: buildWlCopyArgv,
    buildFolderPickerArgv: buildFolderPickerArgv,
    buildFilePickerArgv: buildFilePickerArgv,
    formatConflictAttribution: formatConflictAttribution,
    buildConflictNotificationArgv: buildConflictNotificationArgv,
    buildCliStatusArgv: buildCliStatusArgv,
    buildCliOfflineListArgv: buildCliOfflineListArgv,
    buildCliMarkOfflineArgv: buildCliMarkOfflineArgv,
    buildCliFreeAutoCacheArgv: buildCliFreeAutoCacheArgv,
    buildCliFreeItemArgv: buildCliFreeItemArgv,
    buildCliConflictsListArgv: buildCliConflictsListArgv,
    isValidConflictResolution: isValidConflictResolution,
    isTrashImpactHoldConflict: isTrashImpactHoldConflict,
    hasStandardConflicts: hasStandardConflicts,
    buildCliResolveConflictArgv: buildCliResolveConflictArgv,
    buildCliSharesListArgv: buildCliSharesListArgv,
    buildCliCreateShareArgv: buildCliCreateShareArgv,
    buildCliRevokeShareArgv: buildCliRevokeShareArgv,
    buildCliSyncArgv: buildCliSyncArgv,
    buildCliLoginArgv: buildCliLoginArgv,
    buildCliLogoutArgv: buildCliLogoutArgv,
    parseShareExpiresToIso: parseShareExpiresToIso,
    summarizeResolveResult: summarizeResolveResult,
    defaultStatus: defaultStatus,
    reduceDaemonStatus: reduceDaemonStatus,
    reduceOfflineList: reduceOfflineList,
    reduceConflictList: reduceConflictList,
    diffNewConflicts: diffNewConflicts,
    reduceShareList: reduceShareList,
    computeBarState: computeBarState,
    formatBytes: formatBytes,
    formatShortTimestamp: formatShortTimestamp
  }
}

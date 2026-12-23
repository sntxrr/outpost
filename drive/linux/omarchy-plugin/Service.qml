import QtQuick
import Quickshell
import Quickshell.Io
import qs.Commons as Commons
import "Model.js" as Model

// Singleton background service for com.tumbleweedlabs.outpost-drive.
// Holds ONE shared Unix-domain NDJSON IPC connection + active plugin liveness
// lease across all monitors so tray_mode.rs suppresses the generic SNI tray
// while this plugin is active and restores it immediately on unload/disable.
Item {
  id: root

  property var shell: null
  property var manifest: null
  property var settings: ({})
  property string omarchyPath: Quickshell.env("OMARCHY_PATH")

  property bool connected: false
  property bool daemonReachable: false
  property bool leaseActive: false
  property bool busy: false
  readonly property bool degradedStandalone: false

  property var status: Model.defaultStatus()
  property var offlineItems: []
  property var conflicts: []
  property var shares: []
  property string actionNotice: ""
  property string lastError: ""

  readonly property var barState: Model.computeBarState(status, daemonReachable)
  readonly property string socketPath: Model.resolveSocketPath(
    Quickshell.env("OUTPOST_DRIVE_SOCKET"),
    Quickshell.env("XDG_RUNTIME_DIR"),
    ""
  )
  readonly property bool notifyOnConflicts: settings && settings.notifyOnConflicts !== undefined
    ? settings.notifyOnConflicts === true
    : true

  property int _reqSeq: 0
  property int _reconnectDelayMs: 1000
  property bool _destroying: false
  property var _pendingCallbacks: ({})
  property var _seenConflictIds: ({})

  signal openPanelRequested(string tab)

  Commons.Translations {
    id: strings
    directory: Qt.resolvedUrl("i18n")
  }

  function _nextId(prefix) {
    _reqSeq += 1
    return String(prefix || "req") + "-" + String(_reqSeq)
  }

  function _setNotice(msg) {
    actionNotice = Model.boundedString(msg, 240)
    if (actionNotice !== "") noticeTimer.restart()
  }

  function _setError(msg) {
    lastError = Model.boundedString(msg, 320)
  }

  function _clearPending() {
    _pendingCallbacks = ({})
  }

  function _sendRaw(jsonLine) {
    if (!ipcSocket.connected || !jsonLine) return false
    ipcSocket.write(jsonLine + "\n")
    ipcSocket.flush()
    return true
  }

  function _sendRpc(method, params, onResult) {
    if (!ipcSocket.connected) {
      if (typeof onResult === "function") {
        onResult(false, null, { code: "daemon_unreachable", message: strings.t("status.daemonStoppedDetail") })
      }
      return false
    }
    var id = _nextId(method)
    if (typeof onResult === "function") {
      var map = _pendingCallbacks
      map[id] = onResult
      _pendingCallbacks = map
    }
    return _sendRaw(Model.buildRpcRequest(id, method, params))
  }

  function _acquireLease() {
    if (!ipcSocket.connected) return
    var id = _nextId("lease")
    var map = _pendingCallbacks
    map[id] = function(ok, res) {
      root.leaseActive = ok && !!(res && res.active === true)
    }
    _pendingCallbacks = map
    _sendRaw(Model.buildLeaseRequest(id, Model.DEFAULT_LEASE_TTL_SECS, false))
  }

  function _releaseLease() {
    if (!ipcSocket.connected) return
    _sendRaw(Model.buildLeaseRequest(_nextId("release"), 0, true))
    leaseActive = false
  }

  function _subscribeEvents() {
    if (!ipcSocket.connected) return
    var id = _nextId("sub")
    _sendRaw(Model.buildSubscribeRequest(id))
  }

  function _handleSocketLine(line) {
    var msg = Model.parseIpcMessage(line)
    if (msg.kind === "invalid") return

    if (msg.kind === "response") {
      var cb = msg.id ? _pendingCallbacks[msg.id] : null
      if (msg.id && _pendingCallbacks[msg.id] !== undefined) {
        var nextMap = _pendingCallbacks
        delete nextMap[msg.id]
        _pendingCallbacks = nextMap
      }
      if (typeof cb === "function") {
        cb(msg.ok, msg.result, msg.error)
      }
      return
    }

    if (msg.kind === "event") {
      if (msg.event === "open_ui_requested") {
        var requestedTab = msg.data && msg.data.tab ? Model.normalizeTab(msg.data.tab) : "status"
        root.openPanelRequested(requestedTab)
        return
      }
      if (msg.event === "conflicts_changed") {
        refreshStatus()
        refreshConflicts()
        return
      }
      if (msg.event === "status_changed" || msg.event === "update_changed" || msg.event === "revocation" || msg.event === "tray_mode_changed") {
        refreshStatus()
        if (msg.event === "status_changed" && msg.data && Number(msg.data.conflicts_count || 0) > 0) {
          refreshConflicts()
        }
        return
      }
      if (msg.event === "resync_required") {
        refreshAll()
      }
    }
  }

  function _emitConflictNotifications(newConflicts, totalCount) {
    if (!notifyOnConflicts || !Array.isArray(newConflicts) || newConflicts.length === 0) return
    var labels = {
      headlineOne: strings.tn("conflicts.notifyHeadline", 1),
      headlineOther: strings.tn("conflicts.notifyHeadline", totalCount),
      bodyWithDevice: strings.t("conflicts.notifyBody"),
      bodyNoDevice: strings.t("conflicts.notifyBodyNoDevice"),
      actionResolve: strings.t("conflicts.notifyActionResolve"),
      actionFolio: strings.t("conflicts.notifyActionFolio")
    }
    // Emit one notification for the newest conflict (summarizing total count when multiple arrive).
    var argv = Model.buildConflictNotificationArgv(newConflicts[0], totalCount, status.mountpoint, labels)
    if (argv.length > 0) {
      Quickshell.execDetached(argv)
    }
  }

  function refreshStatus() {
    if (!ipcSocket.connected) {
      daemonReachable = false
      status = Model.defaultStatus()
      return
    }
    _sendRpc("get_status", null, function(ok, res, err) {
      if (ok && res) {
        root.daemonReachable = true
        root.status = Model.reduceDaemonStatus(res)
        root.lastError = ""
      } else if (err && err.message) {
        root._setError(err.message)
      }
    })
  }

  function refreshOffline() {
    if (!ipcSocket.connected) return
    _sendRpc("list_offline", null, function(ok, res) {
      if (ok && res) {
        root.offlineItems = Model.reduceOfflineList(res)
      } else {
        root.offlineItems = []
      }
    })
  }

  function refreshConflicts() {
    if (!ipcSocket.connected) return
    _sendRpc("list_conflicts", null, function(ok, res) {
      if (ok && res) {
        var reduced = Model.reduceConflictList(res, root.status.mountpoint)
        var diff = Model.diffNewConflicts(root._seenConflictIds, reduced)
        root._seenConflictIds = diff.nextSeenMap
        root.conflicts = reduced
        if (diff.newConflicts.length > 0) {
          root._emitConflictNotifications(diff.newConflicts, reduced.length)
        }
      } else {
        root.conflicts = []
        root._seenConflictIds = ({})
      }
    })
  }

  function refreshShares() {
    if (!ipcSocket.connected) return
    _sendRpc("list_shares", { lifecycle: "current" }, function(ok, res) {
      if (ok && res) {
        root.shares = Model.reduceShareList(res)
      } else {
        root.shares = []
      }
    })
  }

  function refreshAll() {
    if (!ipcSocket.connected) {
      if (!reconnectTimer.running && !_destroying) _connectSocket()
      return
    }
    refreshStatus()
    refreshOffline()
    refreshConflicts()
    refreshShares()
  }

  function togglePause() {
    if (busy || !ipcSocket.connected) return
    busy = true
    var action = status.sync.paused ? "resume" : "pause"
    _sendRpc("sync_control", { action: action }, function(ok, _res, err) {
      root.busy = false
      if (ok) {
        root.lastError = ""
        root._setNotice(action === "pause" ? strings.t("feedback.paused") : strings.t("feedback.resumed"))
        root.refreshStatus()
      } else {
        root._setError(err && err.message ? err.message : strings.t("hero.state.error"))
      }
    })
  }

  function syncNow() {
    if (busy || !ipcSocket.connected) return
    busy = true
    _sendRpc("sync_control", { action: "sync_now" }, function(ok, _res, err) {
      root.busy = false
      if (ok) {
        root.lastError = ""
        root._setNotice(strings.t("feedback.syncTriggered"))
        root.refreshAll()
      } else {
        root._setError(err && err.message ? err.message : strings.t("hero.state.error"))
      }
    })
  }

  function markOffline(path) {
    var trimmed = String(path || "").trim()
    if (!trimmed || busy || !ipcSocket.connected) return
    busy = true
    _sendRpc("set_available_offline", { paths: [trimmed] }, function(ok, _res, err) {
      root.busy = false
      if (ok) {
        root.lastError = ""
        root._setNotice(strings.t("feedback.markedOffline"))
        root.refreshStatus()
        root.refreshOffline()
      } else {
        root._setError(err && err.message ? err.message : strings.t("hero.state.error"))
      }
    })
  }

  function freeUpSpace(path) {
    if (busy || !ipcSocket.connected) return
    busy = true
    var p = (path !== undefined && path !== null && String(path).trim() !== "") ? String(path).trim() : null
    var params = p !== null ? { path: p } : ({})
    _sendRpc("free_up_space", params, function(ok, res, err) {
      root.busy = false
      if (ok) {
        root.lastError = ""
        var freed = res ? Number(res.freed_bytes || 0) : 0
        root._setNotice(strings.t("feedback.freedSpace").arg(Model.formatBytes(freed, Commons.I18n.formatNumber)))
        root.refreshStatus()
        root.refreshOffline()
      } else {
        root._setError(err && err.message ? err.message : strings.t("hero.state.error"))
      }
    })
  }

  function openConflictSide(conflictId, side) {
    var argv = Model.buildConflictOpenArgv(conflictId, side)
    if (argv.length > 0) Quickshell.execDetached(argv)
  }

  function openInFolio(absPath) {
    var target = absPath && String(absPath).trim() !== "" ? String(absPath).trim() : status.mountpoint
    var argv = Model.buildFolioOpenArgv(target)
    if (argv.length > 0) Quickshell.execDetached(argv)
  }

  function openPathExternal(absPath) {
    var argv = Model.buildXdgOpenArgv(absPath)
    if (argv.length > 0) Quickshell.execDetached(argv)
  }

  function resolveConflict(conflictId, choice) {
    if (busy || !ipcSocket.connected || !conflictId) return
    busy = true
    _sendRpc("resolve_conflict", {
      conflict_id: String(conflictId),
      all: false,
      resolution: String(choice)
    }, function(ok, res, err) {
      root.busy = false
      if (ok) {
        root.lastError = ""
        var count = res ? Math.max(1, Number(res.resolved_count || 1)) : 1
        root._setNotice(strings.tn("feedback.conflictResolved", count).arg(Commons.I18n.formatNumber(count)))
        root.refreshStatus()
        root.refreshConflicts()
        root.refreshOffline()
      } else {
        root._setError(err && err.message ? err.message : strings.t("hero.state.error"))
      }
    })
  }

  function resolveAllConflicts(choice) {
    if (busy || !ipcSocket.connected) return
    busy = true
    _sendRpc("resolve_conflict", {
      all: true,
      resolution: String(choice)
    }, function(ok, res, err) {
      root.busy = false
      if (ok) {
        root.lastError = ""
        var count = res ? Math.max(1, Number(res.resolved_count || 1)) : 1
        root._setNotice(strings.tn("feedback.conflictResolved", count).arg(Commons.I18n.formatNumber(count)))
        root.refreshStatus()
        root.refreshConflicts()
        root.refreshOffline()
      } else {
        root._setError(err && err.message ? err.message : strings.t("hero.state.error"))
      }
    })
  }

  function createShare(path, label, expiresRaw, password) {
    var trimmed = String(path || "").trim()
    if (!trimmed || busy || !ipcSocket.connected) return false
    var parsedExp = Model.parseShareExpiresToIso(expiresRaw)
    if (!parsedExp.ok) {
      _setError(parsedExp.error)
      return false
    }
    busy = true
    var params = { path: trimmed }
    var lbl = String(label || "").trim()
    if (lbl !== "") params.label = lbl
    if (parsedExp.iso !== null) params.expires_at = parsedExp.iso
    var pw = String(password || "")
    if (pw !== "") params.password = pw

    _sendRpc("create_share", params, function(ok, res, err) {
      root.busy = false
      if (ok) {
        root.lastError = ""
        var url = res && res.copyable_url ? Model.safeHttpsUrl(res.copyable_url) : ""
        if (url !== "") {
          root.copyText(url)
          root._setNotice(strings.t("feedback.shareCreated"))
        } else {
          root._setNotice(strings.t("feedback.shareCreatedNoCopy"))
        }
        root.refreshShares()
      } else {
        root._setError(err && err.message ? err.message : strings.t("hero.state.error"))
      }
    })
    return true
  }

  function revokeShare(shareId) {
    if (!shareId || busy || !ipcSocket.connected) return
    busy = true
    _sendRpc("revoke_share", { share_id: String(shareId) }, function(ok, _res, err) {
      root.busy = false
      if (ok) {
        root.lastError = ""
        root._setNotice(strings.t("feedback.shareRevoked"))
        root.refreshShares()
      } else {
        root._setError(err && err.message ? err.message : strings.t("hero.state.error"))
      }
    })
  }

  function copyText(text) {
    var argv = Model.buildWlCopyArgv(text)
    if (argv.length > 0) {
      Quickshell.execDetached(argv)
      _setNotice(strings.t("feedback.copiedToClipboard"))
    }
  }

  function openExternalReleaseUrl(url) {
    var safe = Model.safeHttpsUrl(url)
    if (safe !== "") Qt.openUrlExternally(safe)
  }

  function _connectSocket() {
    if (_destroying || !socketPath) return
    ipcSocket.connected = false
    ipcSocket.path = socketPath
    ipcSocket.connected = true
  }

  function _scheduleReconnect() {
    if (_destroying) return
    reconnectTimer.interval = _reconnectDelayMs
    reconnectTimer.restart()
    _reconnectDelayMs = Math.min(15000, _reconnectDelayMs * 2)
  }

  Socket {
    id: ipcSocket
    path: root.socketPath
    connected: false

    onConnectedChanged: {
      if (connected) {
        root.connected = true
        root.daemonReachable = true
        root._reconnectDelayMs = 1000
        reconnectTimer.stop()
        root._acquireLease()
        root._subscribeEvents()
        leaseHeartbeatTimer.restart()
        root.refreshAll()
      } else {
        root.connected = false
        root.leaseActive = false
        root.daemonReachable = false
        leaseHeartbeatTimer.stop()
        root._clearPending()
        if (!root._destroying) root._scheduleReconnect()
      }
    }

    onError: {
      root.connected = false
      root.leaseActive = false
      root.daemonReachable = false
      leaseHeartbeatTimer.stop()
      root._clearPending()
      if (!root._destroying) root._scheduleReconnect()
    }

    parser: SplitParser {
      onRead: function(data) {
        root._handleSocketLine(data)
      }
    }
  }

  Timer {
    id: leaseHeartbeatTimer
    interval: 25000
    repeat: true
    running: false
    onTriggered: root._acquireLease()
  }

  Timer {
    id: reconnectTimer
    interval: 1000
    repeat: false
    running: false
    onTriggered: root._connectSocket()
  }

  Timer {
    id: noticeTimer
    interval: 3200
    repeat: false
    running: false
    onTriggered: root.actionNotice = ""
  }

  Component.onCompleted: {
    _connectSocket()
  }

  Component.onDestruction: {
    _destroying = true
    leaseHeartbeatTimer.stop()
    reconnectTimer.stop()
    noticeTimer.stop()
    _releaseLease()
    ipcSocket.connected = false
  }
}

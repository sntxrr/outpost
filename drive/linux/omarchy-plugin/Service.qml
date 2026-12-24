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

  // Synced by Panel.qml from the bar-widget settings in shell.json because
  // Omarchy delivers barWidget settings to the widget rather than the service.
  property bool notifyOnConflicts: true

  property bool connected: false
  property bool daemonReachable: false
  property bool leaseActive: false
  property bool busy: false
  property bool authBusy: false
  readonly property bool degradedStandalone: false

  property var defaultFileManager: ({ desktopId: "", name: "", supported: true })
  property var status: Model.defaultStatus()
  property var offlineItems: []
  property int offlineTotalCount: 0
  property var conflicts: []
  property int conflictsTotalCount: 0
  property var shares: []
  property int sharesTotalCount: 0
  property string actionNotice: ""
  property string actionError: ""
  property string lastError: ""

  readonly property var barState: Model.computeBarState(status, daemonReachable)
  readonly property string socketPath: Model.resolveSocketPath(
    Quickshell.env("OUTPOST_DRIVE_SOCKET"),
    Quickshell.env("XDG_RUNTIME_DIR"),
    ""
  )

  property int _reqSeq: 0
  property int _reconnectDelayMs: 1000
  property bool _destroying: false
  property bool _conflictsSeeded: false
  property var _pendingCallbacks: ({})
  property var _seenConflictIds: ({})
  property bool _copyExitHandled: false
  property string _authMode: ""
  property bool _authExitHandled: false

  signal openPanelRequested(string tab)
  signal offlineMarked(string path)
  signal shareCreated()
  signal signedIn()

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

  function _setActionError(msg) {
    actionError = Model.boundedString(msg, 320)
    lastError = actionError
  }

  function clearActionError() {
    actionError = ""
    lastError = ""
  }

  function _hasPendingCallbacks() {
    for (var k in _pendingCallbacks) {
      if (Object.prototype.hasOwnProperty.call(_pendingCallbacks, k)) return true
    }
    return false
  }

  function _clearPending(reasonMsg) {
    var pending = _pendingCallbacks
    _pendingCallbacks = ({})
    pendingTimeoutTimer.stop()
    var err = {
      code: "disconnected",
      message: reasonMsg || strings.t("error.disconnected")
    }
    for (var id in pending) {
      if (!Object.prototype.hasOwnProperty.call(pending, id)) continue
      var entry = pending[id]
      if (entry && typeof entry.cb === "function") {
        entry.cb(false, null, err)
      }
    }
    busy = false
  }

  function _expireTimedOutPending() {
    var now = Date.now()
    var pending = _pendingCallbacks
    var nextMap = ({})
    var expired = []
    var anyRemaining = false
    for (var id in pending) {
      if (!Object.prototype.hasOwnProperty.call(pending, id)) continue
      var entry = pending[id]
      if (entry && (now - entry.createdAtMs) >= entry.timeoutMs) {
        expired.push(entry)
      } else {
        nextMap[id] = entry
        anyRemaining = true
      }
    }
    _pendingCallbacks = nextMap
    if (!anyRemaining) pendingTimeoutTimer.stop()
    for (var i = 0; i < expired.length; i++) {
      if (typeof expired[i].cb === "function") {
        expired[i].cb(false, null, {
          code: "timeout",
          message: strings.t("error.requestTimeout")
        })
      }
    }
  }

  function _sendRaw(jsonLine) {
    if (!ipcSocket.connected || !jsonLine) return false
    ipcSocket.write(jsonLine + "\n")
    ipcSocket.flush()
    return true
  }

  function _sendRpc(method, params, onResult, timeoutMs) {
    if (!ipcSocket.connected) {
      if (typeof onResult === "function") {
        onResult(false, null, { code: "daemon_unreachable", message: strings.t("status.daemonStoppedDetail") })
      }
      return false
    }
    var id = _nextId(method)
    if (typeof onResult === "function") {
      var map = _pendingCallbacks
      map[id] = {
        cb: onResult,
        createdAtMs: Date.now(),
        timeoutMs: (typeof timeoutMs === "number" && timeoutMs > 0) ? timeoutMs : 30000
      }
      _pendingCallbacks = map
      if (!pendingTimeoutTimer.running) pendingTimeoutTimer.restart()
    }
    return _sendRaw(Model.buildRpcRequest(id, method, params))
  }

  function _acquireLease() {
    if (!ipcSocket.connected) return
    var id = _nextId("lease")
    var map = _pendingCallbacks
    map[id] = {
      cb: function(ok, res) {
        root.leaseActive = ok && !!(res && res.active === true)
      },
      createdAtMs: Date.now(),
      timeoutMs: 15000
    }
    _pendingCallbacks = map
    if (!pendingTimeoutTimer.running) pendingTimeoutTimer.restart()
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
      var entry = msg.id ? _pendingCallbacks[msg.id] : null
      if (msg.id && _pendingCallbacks[msg.id] !== undefined) {
        var nextMap = _pendingCallbacks
        delete nextMap[msg.id]
        _pendingCallbacks = nextMap
        if (!_hasPendingCallbacks()) pendingTimeoutTimer.stop()
      }
      if (entry && typeof entry.cb === "function") {
        entry.cb(msg.ok, msg.result, msg.error)
      }
      return
    }

    if (msg.kind === "event") {
      if (msg.event === "open_ui_requested") {
        // Strictly ignore events meant for the standalone Offline Manager window.
        if (msg.data && msg.data.target === "omarchy_panel") {
          var requestedTab = msg.data.tab ? Model.normalizeTab(msg.data.tab) : "status"
          root.openPanelRequested(requestedTab)
        }
        return
      }
      if (msg.event === "conflicts_changed") {
        refreshStatus()
        refreshConflicts()
        return
      }
      if (msg.event === "item_status_changed") {
        itemRefreshTimer.restart()
        return
      }
      if (msg.event === "status_changed" || msg.event === "update_changed" || msg.event === "revocation" || msg.event === "tray_mode_changed") {
        refreshStatus()
        itemRefreshTimer.restart()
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
      actionOpenFolder: strings.t("conflicts.notifyActionOpenFolder")
    }
    var argv = Model.buildConflictNotificationArgv(newConflicts[0], totalCount, status.mountpoint, labels)
    if (argv.length > 0) {
      Quickshell.execDetached(argv)
    }
  }

  function _applyResolveSummary(res) {
    var summary = Model.summarizeResolveResult(res)
    if (summary.allSucceeded) {
      clearActionError()
      _setNotice(
        Model.formatTemplate(
          strings.tn("feedback.conflictResolved", summary.resolvedCount),
          [Commons.I18n.formatNumber(summary.resolvedCount)]
        )
      )
    } else if (summary.partialFailure) {
      _setActionError(
        Model.formatTemplate(
          strings.t("conflicts.resolvePartialError"),
          [
            Commons.I18n.formatNumber(summary.resolvedCount),
            Commons.I18n.formatNumber(summary.failedCount),
            summary.failedDetail
          ]
        )
      )
    } else if (summary.totalFailure) {
      _setActionError(
        Model.formatTemplate(
          strings.t("conflicts.resolveFailedError"),
          [
            Commons.I18n.formatNumber(summary.failedCount),
            summary.failedDetail
          ]
        )
      )
    }
  }

  function refreshStatus() {
    if (!ipcSocket.connected) {
      daemonReachable = false
      status = Model.defaultStatus()
      return
    }
    _sendRpc("get_status", null, function(ok, res) {
      if (ok && res) {
        root.daemonReachable = true
        root.status = Model.reduceDaemonStatus(res)
      }
    })
  }

  function refreshOffline() {
    if (!ipcSocket.connected) return
    _sendRpc("list_offline", null, function(ok, res) {
      if (ok && res) {
        root.offlineTotalCount = Array.isArray(res.items) ? res.items.length : 0
        root.offlineItems = Model.reduceOfflineList(res)
      }
    })
  }

  function refreshConflicts() {
    if (!ipcSocket.connected) return
    _sendRpc("list_conflicts", null, function(ok, res) {
      if (ok && res) {
        root.conflictsTotalCount = Array.isArray(res.conflicts) ? res.conflicts.length : 0
        var reduced = Model.reduceConflictList(res, root.status.mountpoint)
        var diff = Model.diffNewConflicts(root._seenConflictIds, reduced)
        root._seenConflictIds = diff.nextSeenMap
        root.conflicts = reduced
        if (!root._conflictsSeeded) {
          // Seed existing conflicts on shell startup without spamming desktop alerts.
          root._conflictsSeeded = true
        } else if (diff.newConflicts.length > 0) {
          root._emitConflictNotifications(diff.newConflicts, reduced.length)
        }
      }
    })
  }

  function refreshShares() {
    if (!ipcSocket.connected) return
    _sendRpc("list_shares", { lifecycle: "current" }, function(ok, res) {
      if (ok && res) {
        root.sharesTotalCount = Array.isArray(res.shares) ? res.shares.length : 0
        root.shares = Model.reduceShareList(res)
      }
    })
  }

  function refreshAll() {
    detectDefaultFileManager()
    if (!ipcSocket.connected) {
      if (!reconnectTimer.running && !_destroying) _connectSocket()
      return
    }
    refreshStatus()
    refreshOffline()
    refreshConflicts()
    refreshShares()
  }

  function detectDefaultFileManager() {
    if (fmDetectProc.running) return
    var argv = Model.buildDetectFileManagerArgv()
    if (argv.length === 0) return
    fmDetectProc.command = argv
    fmDetectProc.running = true
  }

  function _extractCliError(stdoutText, stderrText, fallback) {
    var rawOut = String(stdoutText || "").trim()
    if (rawOut) {
      try {
        var parsed = JSON.parse(rawOut)
        if (parsed && typeof parsed === "object") {
          if (parsed.error && typeof parsed.error === "object" && parsed.error.message) {
            return String(parsed.error.message)
          }
          if (typeof parsed.error === "string" && parsed.error) return parsed.error
          if (typeof parsed.message === "string" && parsed.message) return parsed.message
        }
      } catch (e) {}
    }
    var rawErr = String(stderrText || "").trim()
    return rawErr || rawOut || fallback
  }

  function signIn(serverUrl) {
    if (authBusy || authProc.running) return false
    var argv = Model.buildCliLoginArgv(serverUrl)
    if (argv.length === 0) {
      _setActionError(strings.t("error.invalidServerUrl"))
      return false
    }
    clearActionError()
    authBusy = true
    _authMode = "login"
    _authExitHandled = false
    _setNotice(strings.t("feedback.signInBrowser"))
    authProc.command = argv
    authProc.running = true
    return true
  }

  function signOut(mode) {
    if (authBusy || authProc.running) return false
    var argv = Model.buildCliLogoutArgv(mode)
    if (argv.length === 0) return false
    clearActionError()
    authBusy = true
    _authMode = "logout"
    _authExitHandled = false
    authProc.command = argv
    authProc.running = true
    return true
  }

  function togglePause() {
    if (busy || !ipcSocket.connected) return
    clearActionError()
    busy = true
    var action = status.sync.paused ? "resume" : "pause"
    _sendRpc("sync_control", { action: action }, function(ok, _res, err) {
      root.busy = false
      if (ok) {
        root._setNotice(action === "pause" ? strings.t("feedback.paused") : strings.t("feedback.resumed"))
        root.refreshStatus()
      } else {
        root._setActionError(err && err.message ? err.message : strings.t("hero.state.error"))
      }
    })
  }

  function syncNow() {
    if (busy || !ipcSocket.connected) return
    clearActionError()
    busy = true
    _sendRpc("sync_control", { action: "sync_now" }, function(ok, _res, err) {
      root.busy = false
      if (ok) {
        root._setNotice(strings.t("feedback.syncTriggered"))
        root.refreshAll()
      } else {
        root._setActionError(err && err.message ? err.message : strings.t("hero.state.error"))
      }
    }, 120000)
  }

  function markOffline(path) {
    var p = typeof path === "string" ? path : ""
    if (!Model.isSafeNonEmptyPath(p) || busy || !ipcSocket.connected) return false
    clearActionError()
    busy = true
    _sendRpc("set_available_offline", { paths: [p] }, function(ok, _res, err) {
      root.busy = false
      if (ok) {
        root._setNotice(strings.t("feedback.markedOffline"))
        root.offlineMarked(p)
        root.refreshStatus()
        root.refreshOffline()
      } else {
        root._setActionError(err && err.message ? err.message : strings.t("hero.state.error"))
      }
    })
    return true
  }

  function freeAutoCache() {
    if (busy || !ipcSocket.connected) return
    clearActionError()
    busy = true
    _sendRpc("free_up_space", ({}), function(ok, res, err) {
      root.busy = false
      if (ok) {
        var freed = res ? Number(res.freed_bytes || 0) : 0
        root._setNotice(
          Model.formatTemplate(strings.t("feedback.freedSpace"), [Model.formatBytes(freed, Commons.I18n.formatNumber)])
        )
        root.refreshStatus()
        root.refreshOffline()
      } else {
        root._setActionError(err && err.message ? err.message : strings.t("hero.state.error"))
      }
    })
  }

  function freeItem(path) {
    var p = typeof path === "string" ? path : ""
    if (!Model.isSafeNonEmptyPath(p) || busy || !ipcSocket.connected) return
    clearActionError()
    busy = true
    _sendRpc("free_up_space", { path: p }, function(ok, res, err) {
      root.busy = false
      if (ok) {
        var freed = res ? Number(res.freed_bytes || 0) : 0
        root._setNotice(
          Model.formatTemplate(strings.t("feedback.freedSpace"), [Model.formatBytes(freed, Commons.I18n.formatNumber)])
        )
        root.refreshStatus()
        root.refreshOffline()
      } else {
        root._setActionError(err && err.message ? err.message : strings.t("hero.state.error"))
      }
    })
  }

  function openConflictSide(conflictId, side) {
    var argv = Model.buildConflictOpenArgv(conflictId, side)
    if (argv.length > 0) Quickshell.execDetached(argv)
  }

  function openFolder(absPath) {
    var target = (typeof absPath === "string" && Model.isSafeAbsPath(absPath)) ? absPath : status.mountpoint
    var argv = Model.buildOpenFolderArgv(target)
    if (argv.length > 0) Quickshell.execDetached(argv)
  }

  function openInFolio(absPath) {
    openFolder(absPath)
  }

  function resolveConflict(conflictId, choice) {
    if (busy || !ipcSocket.connected || !conflictId || !Model.isValidConflictResolution(choice, false)) return
    clearActionError()
    busy = true
    _sendRpc("resolve_conflict", {
      conflict_id: String(conflictId),
      all: false,
      resolution: String(choice)
    }, function(ok, res, err) {
      root.busy = false
      if (ok) {
        root._applyResolveSummary(res)
        root.refreshStatus()
        root.refreshConflicts()
        root.refreshOffline()
      } else {
        root._setActionError(err && err.message ? err.message : strings.t("hero.state.error"))
      }
    }, 60000)
  }

  function resolveAllConflicts(choice) {
    if (busy || !ipcSocket.connected || !Model.isValidConflictResolution(choice, true)) return
    clearActionError()
    busy = true
    _sendRpc("resolve_conflict", {
      all: true,
      resolution: String(choice)
    }, function(ok, res, err) {
      root.busy = false
      if (ok) {
        root._applyResolveSummary(res)
        root.refreshStatus()
        root.refreshConflicts()
        root.refreshOffline()
      } else {
        root._setActionError(err && err.message ? err.message : strings.t("hero.state.error"))
      }
    }, 60000)
  }

  function createShare(path, label, expiresRaw, password) {
    var p = typeof path === "string" ? path : ""
    if (!Model.isSafeNonEmptyPath(p) || busy || !ipcSocket.connected) return false
    var parsedExp = Model.parseShareExpiresToIso(expiresRaw)
    if (!parsedExp.ok) {
      _setActionError(parsedExp.error)
      return false
    }
    clearActionError()
    busy = true
    var params = { path: p }
    var lbl = String(label || "").trim()
    if (lbl !== "") params.label = lbl
    if (parsedExp.iso !== null) params.expires_at = parsedExp.iso
    var pw = String(password || "")
    if (pw !== "") params.password = pw

    _sendRpc("create_share", params, function(ok, res, err) {
      root.busy = false
      if (ok) {
        root.shareCreated()
        var url = res && res.copyable_url ? Model.safeHttpsUrl(res.copyable_url) : ""
        if (url !== "") {
          root.copyText(url, true)
        } else {
          root._setNotice(strings.t("feedback.shareCreatedNoCopy"))
        }
        root.refreshShares()
      } else {
        root._setActionError(err && err.message ? err.message : strings.t("hero.state.error"))
      }
    })
    return true
  }

  function revokeShare(shareId) {
    if (!shareId || busy || !ipcSocket.connected) return
    clearActionError()
    busy = true
    _sendRpc("revoke_share", { share_id: String(shareId) }, function(ok, _res, err) {
      root.busy = false
      if (ok) {
        root._setNotice(strings.t("feedback.shareRevoked"))
        root.refreshShares()
      } else {
        root._setActionError(err && err.message ? err.message : strings.t("hero.state.error"))
      }
    })
  }

  function copyText(text, fromShareCreate) {
    var argv = Model.buildWlCopyArgv(text)
    if (argv.length === 0) return
    if (copyProc.running) return
    copyProc._fromShareCreate = fromShareCreate === true
    root._copyExitHandled = false
    copyProc.command = argv
    copyProc.running = true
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
    if (_destroying || reconnectTimer.running) return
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
        root._clearPending(strings.t("error.disconnected"))
        if (!root._destroying) root._scheduleReconnect()
      }
    }

    onError: {
      root.connected = false
      root.leaseActive = false
      root.daemonReachable = false
      leaseHeartbeatTimer.stop()
      root._clearPending(strings.t("error.disconnected"))
      if (!root._destroying) root._scheduleReconnect()
    }

    parser: SplitParser {
      onRead: function(data) {
        root._handleSocketLine(data)
      }
    }
  }

  Process {
    id: fmDetectProc
    running: false
    command: []
    stdout: StdioCollector { id: fmStdout; waitForEnd: true }
    onExited: function(exitCode) {
      if (exitCode === 0) {
        root.defaultFileManager = Model.classifyFileManagerDesktopId(fmStdout.text)
      }
    }
  }

  Process {
    id: authProc
    running: false
    command: []
    stdout: StdioCollector { id: authStdout; waitForEnd: true }
    stderr: StdioCollector { id: authStderr; waitForEnd: true }
    onExited: function(exitCode) {
      root._authExitHandled = true
      root.authBusy = false
      var mode = root._authMode
      root._authMode = ""
      if (exitCode === 0) {
        root.clearActionError()
        if (mode === "login") {
          root._setNotice(strings.t("feedback.signedIn"))
          root.signedIn()
        } else {
          root._setNotice(strings.t("feedback.signedOut"))
        }
        root.refreshAll()
      } else {
        root._setActionError(root._extractCliError(authStdout.text, authStderr.text, strings.t("hero.state.error")))
      }
    }
    onRunningChanged: {
      if (!running && !root._authExitHandled && root.authBusy) {
        root._authExitHandled = true
        root.authBusy = false
        root._authMode = ""
        root._setActionError(strings.t("error.cliUnavailable"))
      }
    }
  }

  Process {
    id: copyProc
    property bool _fromShareCreate: false
    running: false
    command: []
    onExited: function(exitCode) {
      root._copyExitHandled = true
      if (exitCode === 0) {
        root._setNotice(_fromShareCreate ? strings.t("feedback.shareCreated") : strings.t("feedback.copiedToClipboard"))
      } else {
        if (_fromShareCreate) root._setNotice(strings.t("feedback.shareCreatedNoCopy"))
        root._setActionError(strings.t("error.copyFailed"))
      }
    }
    onRunningChanged: {
      if (!running && !root._copyExitHandled) {
        root._copyExitHandled = true
        if (_fromShareCreate) root._setNotice(strings.t("feedback.shareCreatedNoCopy"))
        root._setActionError(strings.t("error.copyFailed"))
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
    id: pendingTimeoutTimer
    interval: 5000
    repeat: true
    running: false
    onTriggered: root._expireTimedOutPending()
  }

  Timer {
    id: itemRefreshTimer
    interval: 250
    repeat: false
    running: false
    onTriggered: {
      root.refreshOffline()
      root.refreshShares()
    }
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
    detectDefaultFileManager()
    _connectSocket()
  }

  Component.onDestruction: {
    _destroying = true
    leaseHeartbeatTimer.stop()
    pendingTimeoutTimer.stop()
    itemRefreshTimer.stop()
    reconnectTimer.stop()
    noticeTimer.stop()
    _releaseLease()
    ipcSocket.connected = false
  }
}

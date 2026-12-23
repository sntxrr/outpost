import QtQuick
import Quickshell
import Quickshell.Io
import qs.Commons as Commons
import "Model.js" as Model

// Standalone CLI fallback client instantiated lazily ONLY when Panel.qml runs
// under a service-less replacement bar (or `omarchy agent look plugin`) where
// `bar.shell.serviceFor("com.tumbleweedlabs.outpost-drive")` returns null.
// Uses strictly argv-array `outpost-drive --json` Process calls with zero
// competing plugin lease so the panel retains full read/write parity.
Item {
  id: root

  property bool panelOpen: false
  property bool connected: false
  property bool daemonReachable: false
  property bool leaseActive: false
  property bool busy: false
  readonly property bool degradedStandalone: true

  property var status: Model.defaultStatus()
  property var offlineItems: []
  property var conflicts: []
  property var shares: []
  property string actionNotice: ""
  property string lastError: ""

  readonly property var barState: Model.computeBarState(status, daemonReachable)

  property var _actionQueue: []
  property var _activeAction: null

  signal openPanelRequested(string tab)

  Commons.Translations {
    id: strings
    directory: Qt.resolvedUrl("i18n")
  }

  function _setNotice(msg) {
    actionNotice = Model.boundedString(msg, 240)
    if (actionNotice !== "") noticeTimer.restart()
  }

  function _setError(msg) {
    lastError = Model.boundedString(msg, 320)
  }

  function _parseJsonSafe(raw) {
    var text = String(raw || "").trim()
    if (!text) return null
    try {
      return JSON.parse(text)
    } catch (e) {
      return null
    }
  }

  function refreshStatus() {
    if (statusProc.running) return
    statusStdout.text = ""
    statusStderr.text = ""
    statusProc.command = Model.buildCliStatusArgv()
    statusProc.running = true
  }

  function refreshOffline() {
    if (offlineProc.running) return
    offlineStdout.text = ""
    offlineProc.command = Model.buildCliOfflineListArgv()
    offlineProc.running = true
  }

  function refreshConflicts() {
    if (conflictsProc.running) return
    conflictsStdout.text = ""
    conflictsProc.command = Model.buildCliConflictsListArgv()
    conflictsProc.running = true
  }

  function refreshShares() {
    if (sharesProc.running) return
    sharesStdout.text = ""
    sharesProc.command = Model.buildCliSharesListArgv()
    sharesProc.running = true
  }

  function refreshAll() {
    refreshStatus()
    refreshOffline()
    refreshConflicts()
    refreshShares()
  }

  function _runAction(argv, stdinLine, onDone) {
    if (!Array.isArray(argv) || argv.length === 0) return false
    if (actionProc.running) return false
    _activeAction = { onDone: onDone, stdinLine: stdinLine || "" }
    busy = true
    actionStdout.text = ""
    actionStderr.text = ""
    actionProc.stdinEnabled = (stdinLine !== undefined && stdinLine !== null && String(stdinLine) !== "")
    actionProc.command = argv
    actionProc.running = true
    if (actionProc.stdinEnabled) {
      actionProc.write(String(stdinLine) + "\n")
      actionProc.stdinEnabled = false
    }
    return true
  }

  function togglePause() {
    var action = status.sync.paused ? "resume" : "pause"
    _runAction(Model.buildCliSyncArgv(action), "", function(ok, _data, errText) {
      if (ok) {
        root.lastError = ""
        root._setNotice(action === "pause" ? strings.t("feedback.paused") : strings.t("feedback.resumed"))
        root.refreshStatus()
      } else {
        root._setError(errText || strings.t("hero.state.error"))
      }
    })
  }

  function syncNow() {
    _runAction(Model.buildCliSyncArgv("now"), "", function(ok, _data, errText) {
      if (ok) {
        root.lastError = ""
        root._setNotice(strings.t("feedback.syncTriggered"))
        root.refreshAll()
      } else {
        root._setError(errText || strings.t("hero.state.error"))
      }
    })
  }

  function markOffline(path) {
    var argv = Model.buildCliMarkOfflineArgv(path)
    _runAction(argv, "", function(ok, _data, errText) {
      if (ok) {
        root.lastError = ""
        root._setNotice(strings.t("feedback.markedOffline"))
        root.refreshStatus()
        root.refreshOffline()
      } else {
        root._setError(errText || strings.t("hero.state.error"))
      }
    })
  }

  function freeUpSpace(path) {
    var argv = Model.buildCliFreeUpSpaceArgv(path)
    _runAction(argv, "", function(ok, data, errText) {
      if (ok) {
        root.lastError = ""
        var freed = data ? Number(data.freed_bytes || 0) : 0
        root._setNotice(strings.t("feedback.freedSpace").arg(Model.formatBytes(freed, Commons.I18n.formatNumber)))
        root.refreshStatus()
        root.refreshOffline()
      } else {
        root._setError(errText || strings.t("hero.state.error"))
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
    var argv = Model.buildCliResolveConflictArgv(conflictId, false, choice)
    _runAction(argv, "", function(ok, data, errText) {
      if (ok) {
        root.lastError = ""
        var count = data ? Math.max(1, Number(data.resolved_count || 1)) : 1
        root._setNotice(strings.tn("feedback.conflictResolved", count).arg(Commons.I18n.formatNumber(count)))
        root.refreshStatus()
        root.refreshConflicts()
        root.refreshOffline()
      } else {
        root._setError(errText || strings.t("hero.state.error"))
      }
    })
  }

  function resolveAllConflicts(choice) {
    var argv = Model.buildCliResolveConflictArgv("", true, choice)
    _runAction(argv, "", function(ok, data, errText) {
      if (ok) {
        root.lastError = ""
        var count = data ? Math.max(1, Number(data.resolved_count || 1)) : 1
        root._setNotice(strings.tn("feedback.conflictResolved", count).arg(Commons.I18n.formatNumber(count)))
        root.refreshStatus()
        root.refreshConflicts()
        root.refreshOffline()
      } else {
        root._setError(errText || strings.t("hero.state.error"))
      }
    })
  }

  function createShare(path, label, expiresRaw, password) {
    var parsedExp = Model.parseShareExpiresToIso(expiresRaw)
    if (!parsedExp.ok) {
      _setError(parsedExp.error)
      return false
    }
    var pw = String(password || "")
    var argv = Model.buildCliCreateShareArgv(path, label, parsedExp.iso || "", pw !== "")
    return _runAction(argv, pw, function(ok, data, errText) {
      if (ok) {
        root.lastError = ""
        var url = data && data.copyable_url ? Model.safeHttpsUrl(data.copyable_url) : ""
        if (url !== "") {
          root.copyText(url)
          root._setNotice(strings.t("feedback.shareCreated"))
        } else {
          root._setNotice(strings.t("feedback.shareCreatedNoCopy"))
        }
        root.refreshShares()
      } else {
        root._setError(errText || strings.t("hero.state.error"))
      }
    })
  }

  function revokeShare(shareId) {
    var argv = Model.buildCliRevokeShareArgv(shareId)
    _runAction(argv, "", function(ok, _data, errText) {
      if (ok) {
        root.lastError = ""
        root._setNotice(strings.t("feedback.shareRevoked"))
        root.refreshShares()
      } else {
        root._setError(errText || strings.t("hero.state.error"))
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

  Process {
    id: statusProc
    running: false
    command: []
    stdout: StdioCollector { id: statusStdout; waitForEnd: true }
    stderr: StdioCollector { id: statusStderr; waitForEnd: true }
    onExited: function(exitCode) {
      if (exitCode === 0) {
        var parsed = root._parseJsonSafe(statusStdout.text)
        if (parsed) {
          root.status = Model.reduceDaemonStatus(parsed)
          root.daemonReachable = Number(parsed.daemon_pid || 0) > 0
          root.connected = root.daemonReachable
          root.lastError = ""
          return
        }
      }
      root.daemonReachable = false
      root.connected = false
    }
  }

  Process {
    id: offlineProc
    running: false
    command: []
    stdout: StdioCollector { id: offlineStdout; waitForEnd: true }
    onExited: function(exitCode) {
      if (exitCode === 0) {
        var parsed = root._parseJsonSafe(offlineStdout.text)
        if (parsed) root.offlineItems = Model.reduceOfflineList(parsed)
      }
    }
  }

  Process {
    id: conflictsProc
    running: false
    command: []
    stdout: StdioCollector { id: conflictsStdout; waitForEnd: true }
    onExited: function(exitCode) {
      if (exitCode === 0) {
        var parsed = root._parseJsonSafe(conflictsStdout.text)
        if (parsed) root.conflicts = Model.reduceConflictList(parsed, root.status.mountpoint)
      }
    }
  }

  Process {
    id: sharesProc
    running: false
    command: []
    stdout: StdioCollector { id: sharesStdout; waitForEnd: true }
    onExited: function(exitCode) {
      if (exitCode === 0) {
        var parsed = root._parseJsonSafe(sharesStdout.text)
        if (parsed) root.shares = Model.reduceShareList(parsed)
      }
    }
  }

  Process {
    id: actionProc
    running: false
    command: []
    stdout: StdioCollector { id: actionStdout; waitForEnd: true }
    stderr: StdioCollector { id: actionStderr; waitForEnd: true }
    onExited: function(exitCode) {
      root.busy = false
      var act = root._activeAction
      root._activeAction = null
      if (act && typeof act.onDone === "function") {
        var data = exitCode === 0 ? root._parseJsonSafe(actionStdout.text) : null
        var errText = String(actionStderr.text || actionStdout.text || "").trim()
        act.onDone(exitCode === 0, data, errText)
      }
    }
  }

  Timer {
    id: pollTimer
    interval: 15000
    repeat: true
    running: root.panelOpen
    onTriggered: root.refreshAll()
  }

  Timer {
    id: noticeTimer
    interval: 3200
    repeat: false
    running: false
    onTriggered: root.actionNotice = ""
  }

  Component.onCompleted: {
    refreshStatus()
  }
}

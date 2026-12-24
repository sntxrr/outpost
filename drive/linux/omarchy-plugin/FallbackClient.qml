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
  property bool notifyOnConflicts: true
  property bool connected: false
  property bool daemonReachable: false
  property bool leaseActive: false
  property bool busy: false
  property bool authBusy: false
  readonly property bool degradedStandalone: true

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

  property var _activeAction: null
  property bool _actionExitHandled: false
  property bool _statusExitHandled: false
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

  function _parseJsonSafe(raw) {
    var text = String(raw || "").trim()
    if (!text) return null
    try {
      return JSON.parse(text)
    } catch (e) {
      return null
    }
  }

  function _applyResolveSummary(data) {
    var summary = Model.summarizeResolveResult(data)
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
    if (statusProc.running) return
    _statusExitHandled = false
    statusProc.command = Model.buildCliStatusArgv()
    statusProc.running = true
  }

  function refreshOffline() {
    if (offlineProc.running) return
    offlineProc.command = Model.buildCliOfflineListArgv()
    offlineProc.running = true
  }

  function refreshConflicts() {
    if (conflictsProc.running) return
    conflictsProc.command = Model.buildCliConflictsListArgv()
    conflictsProc.running = true
  }

  function refreshShares() {
    if (sharesProc.running) return
    sharesProc.command = Model.buildCliSharesListArgv()
    sharesProc.running = true
  }

  function refreshAll() {
    detectDefaultFileManager()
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

  function _runAction(argv, stdinLine, onDone) {
    if (!Array.isArray(argv) || argv.length === 0) return false
    if (actionProc.running || busy) return false
    clearActionError()
    _activeAction = { onDone: onDone }
    _actionExitHandled = false
    busy = true
    var hasStdin = (stdinLine !== undefined && stdinLine !== null && String(stdinLine) !== "")
    actionProc.stdinEnabled = hasStdin
    actionProc.command = argv
    actionProc.running = true
    if (hasStdin && actionProc.running) {
      actionProc.write(String(stdinLine) + "\n")
      actionProc.stdinEnabled = false
    }
    return true
  }

  function togglePause() {
    var action = status.sync.paused ? "resume" : "pause"
    _runAction(Model.buildCliSyncArgv(action), "", function(ok, _data, errText) {
      if (ok) {
        root._setNotice(action === "pause" ? strings.t("feedback.paused") : strings.t("feedback.resumed"))
        root.refreshStatus()
      } else {
        root._setActionError(errText || strings.t("hero.state.error"))
      }
    })
  }

  function syncNow() {
    _runAction(Model.buildCliSyncArgv("now"), "", function(ok, _data, errText) {
      if (ok) {
        root._setNotice(strings.t("feedback.syncTriggered"))
        root.refreshAll()
      } else {
        root._setActionError(errText || strings.t("hero.state.error"))
      }
    })
  }

  function markOffline(path) {
    var p = typeof path === "string" ? path : ""
    var argv = Model.buildCliMarkOfflineArgv(p)
    return _runAction(argv, "", function(ok, _data, errText) {
      if (ok) {
        root._setNotice(strings.t("feedback.markedOffline"))
        root.offlineMarked(p)
        root.refreshStatus()
        root.refreshOffline()
      } else {
        root._setActionError(errText || strings.t("hero.state.error"))
      }
    })
  }

  function freeAutoCache() {
    _runAction(Model.buildCliFreeAutoCacheArgv(), "", function(ok, data, errText) {
      if (ok) {
        var freed = data ? Number(data.freed_bytes || 0) : 0
        root._setNotice(
          Model.formatTemplate(strings.t("feedback.freedSpace"), [Model.formatBytes(freed, Commons.I18n.formatNumber)])
        )
        root.refreshStatus()
        root.refreshOffline()
      } else {
        root._setActionError(errText || strings.t("hero.state.error"))
      }
    })
  }

  function freeItem(path) {
    var argv = Model.buildCliFreeItemArgv(path)
    _runAction(argv, "", function(ok, data, errText) {
      if (ok) {
        var freed = data ? Number(data.freed_bytes || 0) : 0
        root._setNotice(
          Model.formatTemplate(strings.t("feedback.freedSpace"), [Model.formatBytes(freed, Commons.I18n.formatNumber)])
        )
        root.refreshStatus()
        root.refreshOffline()
      } else {
        root._setActionError(errText || strings.t("hero.state.error"))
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
    var argv = Model.buildCliResolveConflictArgv(conflictId, false, choice)
    _runAction(argv, "", function(ok, data, errText) {
      if (ok || (data && typeof data === "object")) {
        root._applyResolveSummary(data)
        root.refreshStatus()
        root.refreshConflicts()
        root.refreshOffline()
      } else {
        root._setActionError(errText || strings.t("hero.state.error"))
      }
    })
  }

  function resolveAllConflicts(choice) {
    var argv = Model.buildCliResolveConflictArgv("", true, choice)
    _runAction(argv, "", function(ok, data, errText) {
      if (ok || (data && typeof data === "object")) {
        root._applyResolveSummary(data)
        root.refreshStatus()
        root.refreshConflicts()
        root.refreshOffline()
      } else {
        root._setActionError(errText || strings.t("hero.state.error"))
      }
    })
  }

  function createShare(path, label, expiresRaw, password) {
    var parsedExp = Model.parseShareExpiresToIso(expiresRaw)
    if (!parsedExp.ok) {
      _setActionError(parsedExp.error)
      return false
    }
    var pw = String(password || "")
    var argv = Model.buildCliCreateShareArgv(path, label, parsedExp.iso || "", pw !== "")
    return _runAction(argv, pw, function(ok, data, errText) {
      if (ok) {
        root.shareCreated()
        var url = data && data.copyable_url ? Model.safeHttpsUrl(data.copyable_url) : ""
        if (url !== "") {
          root.copyText(url, true)
        } else {
          root._setNotice(strings.t("feedback.shareCreatedNoCopy"))
        }
        root.refreshShares()
      } else {
        root._setActionError(errText || strings.t("hero.state.error"))
      }
    })
  }

  function revokeShare(shareId) {
    var argv = Model.buildCliRevokeShareArgv(shareId)
    _runAction(argv, "", function(ok, _data, errText) {
      if (ok) {
        root._setNotice(strings.t("feedback.shareRevoked"))
        root.refreshShares()
      } else {
        root._setActionError(errText || strings.t("hero.state.error"))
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
        var parsed = root._parseJsonSafe(authStdout.text)
        var msg = parsed && parsed.error && parsed.error.message
          ? String(parsed.error.message)
          : String(authStderr.text || authStdout.text || "").trim()
        root._setActionError(msg || strings.t("hero.state.error"))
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
    id: statusProc
    running: false
    command: []
    stdout: StdioCollector { id: statusStdout; waitForEnd: true }
    stderr: StdioCollector { id: statusStderr; waitForEnd: true }
    onExited: function(exitCode) {
      root._statusExitHandled = true
      if (exitCode === 0) {
        var parsed = root._parseJsonSafe(statusStdout.text)
        if (parsed) {
          root.status = Model.reduceDaemonStatus(parsed)
          root.daemonReachable = Number(parsed.daemon_pid || 0) > 0
          root.connected = root.daemonReachable
          return
        }
      }
      root.daemonReachable = false
      root.connected = false
    }
    onRunningChanged: {
      if (!running && !root._statusExitHandled) {
        root._statusExitHandled = true
        root.daemonReachable = false
        root.connected = false
      }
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
        if (parsed) {
          root.offlineTotalCount = Array.isArray(parsed.items) ? parsed.items.length : 0
          root.offlineItems = Model.reduceOfflineList(parsed)
        }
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
        if (parsed) {
          root.conflictsTotalCount = Array.isArray(parsed.conflicts) ? parsed.conflicts.length : 0
          root.conflicts = Model.reduceConflictList(parsed, root.status.mountpoint)
        }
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
        if (parsed) {
          root.sharesTotalCount = Array.isArray(parsed.shares) ? parsed.shares.length : 0
          root.shares = Model.reduceShareList(parsed)
        }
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
      root._actionExitHandled = true
      root.busy = false
      var act = root._activeAction
      root._activeAction = null
      if (act && typeof act.onDone === "function") {
        var data = root._parseJsonSafe(actionStdout.text)
        var errText = String(actionStderr.text || actionStdout.text || "").trim()
        act.onDone(exitCode === 0, data, errText)
      }
    }
    onRunningChanged: {
      // Quickshell emits runningChanged(false) without exited when binary cannot start.
      if (!running && !root._actionExitHandled) {
        root._actionExitHandled = true
        root.busy = false
        var act = root._activeAction
        root._activeAction = null
        if (act && typeof act.onDone === "function") {
          act.onDone(false, null, strings.t("error.cliUnavailable"))
        }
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
    detectDefaultFileManager()
    refreshStatus()
  }
}

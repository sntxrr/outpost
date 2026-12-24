pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import Quickshell.Io
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "Model.js" as Model

// Bar widget & qs.Ui.KeyboardPanel entry point for com.tumbleweedlabs.outpost-drive.
// Binds to the shared singleton Service.qml across all monitors, and degrades
// gracefully to FallbackClient.qml when hosted inside a service-less replacement bar.
Panel {
  id: root
  moduleName: "com.tumbleweedlabs.outpost-drive"
  ipcTarget: "com.tumbleweedlabs.outpost-drive"
  manageIpc: false

  property string activeTab: "status"
  property string _pickerPurpose: ""
  property string _pickerTool: "zenity"
  property bool _pickerRunning: false
  property bool _pickerExitHandled: false
  property string _localError: ""

  // Shared singleton service under Omarchy's built-in bar; null under a
  // service-less third-party replacement bar or `omarchy agent look plugin`.
  readonly property var sharedService: (bar && bar.shell && typeof bar.shell.serviceFor === "function")
    ? bar.shell.serviceFor("com.tumbleweedlabs.outpost-drive")
    : null

  Loader {
    id: fallbackLoader
    active: root.sharedService === null
    sourceComponent: Component {
      FallbackClient {
        panelOpen: root.opened
      }
    }
  }

  readonly property var activeService: root.sharedService ? root.sharedService : fallbackLoader.item
  readonly property var barState: activeService ? activeService.barState : Model.computeBarState(null, false)
  readonly property var statusData: activeService ? activeService.status : Model.defaultStatus()
  readonly property string activeError: _localError !== ""
    ? _localError
    : (activeService && activeService.actionError ? activeService.actionError : "")

  readonly property color foreground: bar ? bar.foreground : Commons.Color.popups.text
  readonly property color urgent: bar ? bar.urgent : Commons.Color.urgent
  readonly property color dim: Qt.darker(foreground, 1.55)
  readonly property string fontFamily: bar ? bar.fontFamily : Style.font.family

  readonly property string tooltipString: {
    var key = barState.key
    var raw = ""
    if (key === "conflicts") {
      raw = Model.formatTemplate(
        i18nStrings.tn("tooltip.conflicts", barState.conflictCount),
        [Commons.I18n.formatNumber(barState.conflictCount)]
      )
    } else if (key === "syncing") raw = i18nStrings.t("tooltip.syncing")
    else if (key === "paused") raw = i18nStrings.t("tooltip.paused")
    else if (key === "offline") raw = i18nStrings.t("tooltip.offline")
    else if (key === "locked") raw = i18nStrings.t("tooltip.locked")
    else if (key === "signedOut") raw = i18nStrings.t("tooltip.signedOut")
    else if (key === "stopped") raw = i18nStrings.t("tooltip.stopped")
    else if (key === "error") raw = i18nStrings.t("tooltip.error")
    else raw = i18nStrings.t("tooltip.synced")
    return Model.neutralizeMarkup(raw, 200)
  }

  readonly property string heroMeta: {
    var key = barState.key
    if (key === "conflicts") {
      return Model.formatTemplate(
        i18nStrings.tn("status.conflictCount", barState.conflictCount),
        [Commons.I18n.formatNumber(barState.conflictCount)]
      )
    }
    if (key === "syncing") return i18nStrings.t("hero.state.syncing")
    if (key === "paused") return i18nStrings.t("hero.state.paused")
    if (key === "offline") return i18nStrings.t("hero.state.offline")
    if (key === "locked") return i18nStrings.t("hero.state.locked")
    if (key === "signedOut") return i18nStrings.t("hero.state.signedOut")
    if (key === "stopped") return i18nStrings.t("hero.state.stopped")
    if (key === "error") return i18nStrings.t("hero.state.error")
    return i18nStrings.t("hero.state.idle")
  }

  readonly property var tabOrder: ["status", "offline", "conflicts", "shares"]

  Commons.Translations {
    id: i18nStrings
    directory: Qt.resolvedUrl("i18n")
  }

  function _syncServiceSettings() {
    if (root.sharedService) {
      root.sharedService.notifyOnConflicts = root.setting("notifyOnConflicts", true) === true
    }
  }

  function dismissActiveError() {
    _localError = ""
    if (root.activeService && typeof root.activeService.clearActionError === "function") {
      root.activeService.clearActionError()
    }
  }

  function openAtTab(tab) {
    activeTab = Model.normalizeTab(tab)
    if (!root.opened) root.open()
    else if (root.activeService) root.activeService.refreshAll()
  }

  function stepTab(delta) {
    var idx = tabOrder.indexOf(activeTab)
    if (idx < 0) idx = 0
    var next = (idx + delta + tabOrder.length) % tabOrder.length
    activeTab = tabOrder[next]
  }

  function launchPicker(purpose) {
    if (_pickerRunning) return
    _localError = ""
    _pickerPurpose = purpose
    _pickerTool = "zenity"
    _startPickerProcess("zenity")
  }

  function _startPickerProcess(tool) {
    var startDir = (statusData && statusData.mountpoint) ? statusData.mountpoint : "/"
    var isFile = _pickerPurpose === "share_file"
    var title = isFile ? i18nStrings.t("shares.pickFile") : i18nStrings.t("offline.addFolder")
    var argv = isFile
      ? Model.buildFilePickerArgv(tool, startDir, title)
      : Model.buildFolderPickerArgv(tool, startDir, title)
    if (argv.length === 0) return
    _pickerTool = tool
    _pickerExitHandled = false
    _pickerRunning = true
    pickerProc.command = argv
    pickerProc.running = true
  }

  function _handlePickerStartFailure() {
    if (_pickerTool === "zenity") {
      _pickerRunning = false
      _startPickerProcess("kdialog")
      return
    }
    _pickerRunning = false
    _pickerPurpose = ""
    _localError = i18nStrings.t("error.pickerUnavailable")
  }

  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  Component.onCompleted: _syncServiceSettings()
  onSettingsChanged: _syncServiceSettings()
  onSharedServiceChanged: _syncServiceSettings()

  onOpenedChanged: {
    if (opened) {
      if (root.activeService) root.activeService.refreshAll()
      Qt.callLater(function() {
        if (panel.loadedContent) panel.loadedContent.forceActiveFocus()
      })
    }
  }

  Connections {
    target: root.activeService
    function onOpenPanelRequested(tab) {
      // Only the single leading ShellIpc panel instance responds across monitors,
      // matching omarchy-shell's routing and preventing multi-monitor bounce.
      if (ipcHandler.enabled) root.openAtTab(tab)
    }
  }

  // Matches `outpost-drive open-ui --tab <status|offline|conflicts|shares>`
  // (`omarchy-shell com.tumbleweedlabs.outpost-drive open <tab>`) as well as
  // standard Omarchy show/hide/toggle/refresh/status IPC routes.
  ShellIpc {
    id: ipcHandler
    target: root.ipcTarget
    function open(tab: string): string {
      root.openAtTab(tab)
      return "ok"
    }
    function openTab(tab: string): string {
      root.openAtTab(tab)
      return "ok"
    }
    function show(): void { root.open() }
    function close(): void { root.close() }
    function hide(): void { root.close() }
    function toggle(): void { root.toggle() }
    function refresh(): string {
      if (root.activeService) root.activeService.refreshAll()
      return "ok"
    }
    function status(): string { return root.barState.key }
  }

  // Native argv-only folder/file picker (zenity -> kdialog fallback) that yields
  // KeyboardPanel focus cleanly while the dialog is open.
  Process {
    id: pickerProc
    running: false
    command: []
    stdout: StdioCollector { id: pickerStdout; waitForEnd: true }
    stderr: StdioCollector { id: pickerStderr; waitForEnd: true }
    onExited: function(exitCode) {
      root._pickerExitHandled = true
      var picked = Model.stripTrailingNewlines(String(pickerStdout.text || ""))
      // Exit code 1 is user cancel in zenity; other non-zero codes retry kdialog.
      if (exitCode !== 0 && picked === "" && root._pickerTool === "zenity" && exitCode !== 1) {
        root._pickerRunning = false
        root._startPickerProcess("kdialog")
        return
      }
      root._pickerRunning = false
      if (exitCode === 0 && Model.isSafeNonEmptyPath(picked)) {
        if (root._pickerPurpose === "offline_folder") {
          if (root.activeService) root.activeService.markOffline(picked)
        } else if (root._pickerPurpose === "share_file" || root._pickerPurpose === "share_folder") {
          if (panel.loadedContent && panel.loadedContent.sharesTab) {
            panel.loadedContent.sharesTab.setPickedPath(picked)
          }
        }
      } else if (exitCode !== 0 && exitCode !== 1 && root._pickerTool === "kdialog") {
        root._localError = i18nStrings.t("error.pickerUnavailable")
      }
      root._pickerPurpose = ""
    }
    onRunningChanged: {
      // Quickshell emits runningChanged(false) without exited when a binary is missing.
      if (!running && !root._pickerExitHandled && root._pickerRunning) {
        root._pickerExitHandled = true
        root._handlePickerStartFailure()
      }
    }
  }

  BarIconButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    text: root.barState.iconGlyph
    active: root.barState.alarming || root.barState.syncing
    activeColor: root.barState.alarming ? root.urgent : Commons.Color.accent
    foreground: root.barState.dimmed ? Qt.darker(root.barForeground, 1.55) : root.barForeground
    opacity: root.barState.dimmed ? 0.65 : 1.0
    tooltipText: root.tooltipString
    Behavior on opacity {
      NumberAnimation {
        duration: Style.duration(160)
        easing.type: Easing.OutCubic
      }
    }
    onPressed: function(mouseButton) {
      if (mouseButton === Qt.RightButton) {
        if (root.activeService) root.activeService.refreshAll()
      } else if (mouseButton === Qt.MiddleButton) {
        if (root.activeService && root.statusData.mountpoint) {
          root.activeService.openFolder(root.statusData.mountpoint)
        }
      } else {
        root.toggle()
      }
    }
  }

  KeyboardPanel {
    id: panel
    anchorItem: button
    owner: root
    bar: root.bar
    open: root.opened
    yielding: root._pickerRunning
    focusTarget: panel.loadedContent
    contentWidth: panel.fittedContentWidth(Style.space(420))
    contentHeight: panel.fittedContentHeight(panel.loadedContentHeight, Style.space(580))

    content: PanelKeyCatcher {
      id: keyCatcher
      property alias sharesTab: sharesView
      implicitHeight: mainColumn.implicitHeight
      anchors.fill: parent
      blocked: statusView.hasActiveInput || offlineView.hasActiveInput || sharesView.hasActiveInput

      onMoveRequested: function(dx, dy) {
        if (dx !== 0) root.stepTab(dx)
        else if (dy !== 0) {
          var maxY = Math.max(0, panelFlick.contentHeight - panelFlick.height)
          panelFlick.contentY = Math.max(0, Math.min(maxY, panelFlick.contentY + dy * Style.space(48)))
        }
      }
      onCloseRequested: root.close()
      onTabRequested: function(direction) { root.switchPanel(direction) }
      onTextKey: function(t) {
        if (t === "1") root.activeTab = "status"
        else if (t === "2") root.activeTab = "offline"
        else if (t === "3") root.activeTab = "conflicts"
        else if (t === "4") root.activeTab = "shares"
        else if (t === "r" || t === "R") { if (root.activeService) root.activeService.refreshAll() }
        else if (t === "p" || t === "P") { if (root.activeService) root.activeService.togglePause() }
      }

      Column {
        id: mainColumn
        width: parent.width
        spacing: Style.space(10)

        // Hero header with real Outpost watchtower logo, tight wordmark spacing, and Pause/Resume toggle
        RowLayout {
          id: hero
          width: parent.width
          spacing: Style.space(10)

          OutpostIcon {
            Layout.alignment: Qt.AlignVCenter
            iconSize: Style.space(40)
            color: root.foreground
            urgentColor: root.urgent
            accentColor: Commons.Color.accent
            variant: root.barState.iconVariant
            opacity: root.barState.dimmed ? 0.6 : 1.0
          }

          Column {
            Layout.fillWidth: true
            Layout.alignment: Qt.AlignVCenter
            spacing: Style.space(1)

            PlainText {
              width: parent.width
              text: i18nStrings.t("plugin.title")
              color: root.foreground
              font.family: root.fontFamily
              font.pixelSize: Style.space(21)
              font.bold: true
              elide: Text.ElideRight
            }

            PlainText {
              width: parent.width
              text: root.heroMeta.toUpperCase()
              color: root.barState.alarming ? root.urgent : root.dim
              font.family: root.fontFamily
              font.pixelSize: Style.font.caption
              font.bold: true
              font.letterSpacing: 1.1
              elide: Text.ElideRight
            }
          }

          ToggleSwitch {
            id: pauseSwitch
            Layout.alignment: Qt.AlignVCenter
            visible: !!(root.activeService && root.activeService.daemonReachable && root.statusData.account.signedIn)
            checked: !root.statusData.sync.paused
            busy: !!(root.activeService && root.activeService.busy)
            foreground: root.foreground
            onToggled: if (root.activeService) root.activeService.togglePause()

            PanelToolTip {
              visible: pauseSwitch.containsMouse
              text: Model.neutralizeMarkup(
                root.statusData.sync.paused ? i18nStrings.t("hero.resumeHint") : i18nStrings.t("hero.pauseHint"),
                120
              )
              fontFamily: root.fontFamily
            }
          }
        }

        // Four-tab navigation bar (Status, Offline, Conflicts, Shares)
        RowLayout {
          width: parent.width
          spacing: Style.space(4)

          Button {
            Layout.fillWidth: true
            focusable: true
            text: i18nStrings.t("tab.status")
            selected: root.activeTab === "status"
            bordered: true
            foreground: root.foreground
            accent: Commons.Color.accent
            fontFamily: root.fontFamily
            fontSize: Style.font.caption
            onClicked: root.activeTab = "status"
          }

          Button {
            Layout.fillWidth: true
            focusable: true
            text: root.statusData.cache.offlineItemsCount > 0
              ? i18nStrings.t("tab.offline") + " (" + Commons.I18n.formatNumber(root.statusData.cache.offlineItemsCount) + ")"
              : i18nStrings.t("tab.offline")
            selected: root.activeTab === "offline"
            bordered: true
            foreground: root.foreground
            accent: Commons.Color.accent
            fontFamily: root.fontFamily
            fontSize: Style.font.caption
            onClicked: root.activeTab = "offline"
          }

          Button {
            Layout.fillWidth: true
            focusable: true
            text: root.statusData.sync.conflictsCount > 0
              ? i18nStrings.t("tab.conflicts") + " (" + Commons.I18n.formatNumber(root.statusData.sync.conflictsCount) + ")"
              : i18nStrings.t("tab.conflicts")
            selected: root.activeTab === "conflicts"
            active: root.statusData.sync.conflictsCount > 0
            bordered: true
            foreground: root.statusData.sync.conflictsCount > 0 ? root.urgent : root.foreground
            accent: root.statusData.sync.conflictsCount > 0 ? root.urgent : Commons.Color.accent
            fontFamily: root.fontFamily
            fontSize: Style.font.caption
            onClicked: root.activeTab = "conflicts"
          }

          Button {
            Layout.fillWidth: true
            focusable: true
            text: i18nStrings.t("tab.shares")
            selected: root.activeTab === "shares"
            bordered: true
            foreground: root.foreground
            accent: Commons.Color.accent
            fontFamily: root.fontFamily
            fontSize: Style.font.caption
            onClicked: root.activeTab = "shares"
          }
        }

        // Global action error banner visible on every tab (never wiped by background status refreshes)
        BorderSurface {
          visible: root.activeError !== ""
          width: parent.width
          implicitHeight: globalErrRow.implicitHeight + Style.space(12)
          color: Qt.rgba(root.urgent.r, root.urgent.g, root.urgent.b, 0.14)
          borderSpec: Border.controlSpec("normal", root.urgent, root.urgent)
          radius: Style.cornerRadius

          RowLayout {
            id: globalErrRow
            anchors.left: parent.left
            anchors.right: parent.right
            anchors.verticalCenter: parent.verticalCenter
            anchors.margins: Style.space(6)
            spacing: Style.space(6)

            PlainText {
              Layout.fillWidth: true
              text: root.activeError
              color: root.urgent
              font.family: root.fontFamily
              font.pixelSize: Style.font.caption
              wrapMode: Text.WordWrap
            }

            Button {
              focusable: true
              text: i18nStrings.t("action.dismiss")
              bordered: true
              foreground: root.urgent
              accent: root.urgent
              fontFamily: root.fontFamily
              fontSize: Style.font.caption
              onClicked: root.dismissActiveError()
            }
          }
        }

        // Transient confirmation feedback banner
        BorderSurface {
          visible: !!(root.activeService && root.activeService.actionNotice !== "")
          width: parent.width
          implicitHeight: noticeText.implicitHeight + Style.space(10)
          color: Style.selectedFillFor(root.foreground, Commons.Color.accent)
          borderSpec: Border.controlSpec("normal", Commons.Color.accent, Commons.Color.accent)
          radius: Style.cornerRadius

          PlainText {
            id: noticeText
            anchors.fill: parent
            anchors.margins: Style.space(5)
            text: root.activeService ? root.activeService.actionNotice : ""
            color: root.foreground
            font.family: root.fontFamily
            font.pixelSize: Style.font.caption
            wrapMode: Text.WordWrap
          }
        }

        PanelSeparator {
          foreground: root.foreground
        }

        // Scrollable tab content body
        Flickable {
          id: panelFlick
          width: parent.width
          height: Math.min(tabStack.implicitHeight, Style.space(420))
          contentWidth: width
          contentHeight: tabStack.implicitHeight
          clip: true
          boundsBehavior: Flickable.StopAtBounds
          flickableDirection: Flickable.VerticalFlick
          interactive: contentHeight > height
          ScrollBar.vertical: ScrollBar { policy: ScrollBar.AsNeeded }

          Item {
            id: tabStack
            width: panelFlick.width
            implicitHeight: root.activeTab === "status"
              ? statusView.implicitHeight
              : (root.activeTab === "offline"
                ? offlineView.implicitHeight
                : (root.activeTab === "conflicts"
                  ? conflictsView.implicitHeight
                  : sharesView.implicitHeight))

            StatusTab {
              id: statusView
              visible: root.activeTab === "status"
              width: parent.width
              service: root.activeService
              strings: i18nStrings
              foreground: root.foreground
              dimColor: root.dim
              urgentColor: root.urgent
              warningColor: Commons.Color.warning
              accentColor: Commons.Color.accent
              fontFamily: root.fontFamily
              onOpenConflictsTab: root.activeTab = "conflicts"
            }

            OfflineTab {
              id: offlineView
              visible: root.activeTab === "offline"
              width: parent.width
              service: root.activeService
              strings: i18nStrings
              foreground: root.foreground
              dimColor: root.dim
              urgentColor: root.urgent
              warningColor: Commons.Color.warning
              accentColor: Commons.Color.accent
              fontFamily: root.fontFamily
              onPickFolderRequested: root.launchPicker("offline_folder")
            }

            ConflictsTab {
              id: conflictsView
              visible: root.activeTab === "conflicts"
              width: parent.width
              service: root.activeService
              strings: i18nStrings
              foreground: root.foreground
              dimColor: root.dim
              urgentColor: root.urgent
              warningColor: Commons.Color.warning
              accentColor: Commons.Color.accent
              fontFamily: root.fontFamily
            }

            SharesTab {
              id: sharesView
              visible: root.activeTab === "shares"
              width: parent.width
              service: root.activeService
              strings: i18nStrings
              foreground: root.foreground
              dimColor: root.dim
              urgentColor: root.urgent
              accentColor: Commons.Color.accent
              fontFamily: root.fontFamily
              onPickFileRequested: root.launchPicker("share_file")
              onPickFolderRequested: root.launchPicker("share_folder")
            }
          }
        }
      }
    }
  }
}

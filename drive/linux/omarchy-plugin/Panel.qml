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

  readonly property color foreground: bar ? bar.foreground : Commons.Color.popups.text
  readonly property color urgent: bar ? bar.urgent : Commons.Color.urgent
  readonly property color dim: Qt.darker(foreground, 1.55)
  readonly property string fontFamily: bar ? bar.fontFamily : Style.font.family
  readonly property color barIconColor: barState.alarming
    ? urgent
    : (barState.dimmed ? Qt.darker(barForeground, 1.55) : barForeground)

  readonly property string tooltipString: {
    var key = barState.key
    var raw = ""
    if (key === "conflicts") {
      raw = strings.tn("tooltip.conflicts", barState.conflictCount)
        .arg(Commons.I18n.formatNumber(barState.conflictCount))
    } else if (key === "syncing") raw = strings.t("tooltip.syncing")
    else if (key === "paused") raw = strings.t("tooltip.paused")
    else if (key === "offline") raw = strings.t("tooltip.offline")
    else if (key === "locked") raw = strings.t("tooltip.locked")
    else if (key === "signedOut") raw = strings.t("tooltip.signedOut")
    else if (key === "stopped") raw = strings.t("tooltip.stopped")
    else if (key === "error") raw = strings.t("tooltip.error")
    else raw = strings.t("tooltip.synced")
    return Model.neutralizeMarkup(raw, 200)
  }

  readonly property string heroMeta: {
    var key = barState.key
    if (key === "conflicts") {
      return strings.tn("status.conflictCount", barState.conflictCount)
        .arg(Commons.I18n.formatNumber(barState.conflictCount))
    }
    if (key === "syncing") return strings.t("hero.state.syncing")
    if (key === "paused") return strings.t("hero.state.paused")
    if (key === "offline") return strings.t("hero.state.offline")
    if (key === "locked") return strings.t("hero.state.locked")
    if (key === "signedOut") return strings.t("hero.state.signedOut")
    if (key === "stopped") return strings.t("hero.state.stopped")
    if (key === "error") return strings.t("hero.state.error")
    return strings.t("hero.state.idle")
  }

  readonly property var tabOrder: ["status", "offline", "conflicts", "shares"]

  Commons.Translations {
    id: strings
    directory: Qt.resolvedUrl("i18n")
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
    _pickerPurpose = purpose
    _pickerTool = "zenity"
    _startPickerProcess("zenity")
  }

  function _startPickerProcess(tool) {
    var startDir = (statusData && statusData.mountpoint) ? statusData.mountpoint : "/"
    var isFile = _pickerPurpose === "share_file"
    var title = isFile ? strings.t("shares.pickFile") : strings.t("offline.addFolder")
    var argv = isFile
      ? Model.buildFilePickerArgv(tool, startDir, title)
      : Model.buildFolderPickerArgv(tool, startDir, title)
    if (argv.length === 0) return
    _pickerTool = tool
    _pickerRunning = true
    pickerStdout.text = ""
    pickerStderr.text = ""
    pickerProc.command = argv
    pickerProc.running = true
  }

  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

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
      root.openAtTab(tab)
    }
  }

  // Matches `outpost-drive open-ui --tab <status|offline|conflicts|shares>`
  // (`omarchy-shell com.tumbleweedlabs.outpost-drive open <tab>`) as well as
  // standard Omarchy show/hide/toggle/refresh/status IPC routes.
  ShellIpc {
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
      var picked = String(pickerStdout.text || "").trim()
      // If zenity is unavailable (127 or missing binary error), retry once with kdialog.
      if (exitCode !== 0 && picked === "" && root._pickerTool === "zenity" && exitCode !== 1) {
        root._pickerRunning = false
        root._startPickerProcess("kdialog")
        return
      }
      root._pickerRunning = false
      if (exitCode === 0 && picked !== "") {
        if (root._pickerPurpose === "offline_folder") {
          if (root.activeService) root.activeService.markOffline(picked)
        } else if (root._pickerPurpose === "share_file" || root._pickerPurpose === "share_folder") {
          if (panel.loadedContent && panel.loadedContent.sharesTab) {
            panel.loadedContent.sharesTab.setPickedPath(picked)
          }
        }
      }
      root._pickerPurpose = ""
    }
  }

  BarIconButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    active: root.barState.alarming
    tooltipText: root.tooltipString
    iconComponent: Component {
      Item {
        OutpostIcon {
          x: (parent.width - width) / 2
          y: (parent.height - height) / 2
          iconSize: button.iconSize
          color: root.barIconColor
          urgentColor: root.urgent
          accentColor: Commons.Color.accent
          variant: root.barState.iconVariant
          opacity: root.barState.dimmed ? 0.65 : 1.0
          Behavior on opacity {
            NumberAnimation {
              duration: Style.duration(160)
              easing.type: Easing.OutCubic
            }
          }
        }
      }
    }
    onPressed: function(mouseButton) {
      if (mouseButton === Qt.RightButton) {
        if (root.activeService) root.activeService.refreshAll()
      } else if (mouseButton === Qt.MiddleButton) {
        if (root.activeService && root.statusData.mountpoint) {
          root.activeService.openInFolio(root.statusData.mountpoint)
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
      blocked: offlineView.hasActiveInput || sharesView.hasActiveInput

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

        // Hero header with Pause/Resume toggle
        PanelHero {
          id: hero
          width: parent.width
          title: strings.t("plugin.title")
          meta: root.heroMeta
          foreground: root.foreground
          fontFamily: root.fontFamily
          iconOpacity: root.barState.dimmed ? 0.6 : 1.0
          iconComponent: Component {
            OutpostIcon {
              iconSize: Style.font.display
              color: root.barState.alarming ? root.urgent : root.foreground
              urgentColor: root.urgent
              accentColor: Commons.Color.accent
              variant: root.barState.iconVariant
            }
          }
          trailingControl: Component {
            ToggleSwitch {
              id: pauseSwitch
              visible: !!(root.activeService && root.activeService.daemonReachable && root.statusData.account.signedIn)
              checked: !root.statusData.sync.paused
              busy: !!(root.activeService && root.activeService.busy)
              foreground: hero.foreground
              onToggled: if (root.activeService) root.activeService.togglePause()

              PanelToolTip {
                visible: pauseSwitch.containsMouse
                text: Model.neutralizeMarkup(
                  root.statusData.sync.paused ? strings.t("hero.resumeHint") : strings.t("hero.pauseHint"),
                  120
                )
                fontFamily: hero.fontFamily
              }
            }
          }
        }

        // Four-tab navigation bar (Status, Offline, Conflicts, Shares)
        RowLayout {
          width: parent.width
          spacing: Style.space(4)

          Button {
            Layout.fillWidth: true
            text: strings.t("tab.status")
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
            text: root.statusData.cache.offlineItemsCount > 0
              ? strings.t("tab.offline") + " (" + Commons.I18n.formatNumber(root.statusData.cache.offlineItemsCount) + ")"
              : strings.t("tab.offline")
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
            text: root.statusData.sync.conflictsCount > 0
              ? strings.t("tab.conflicts") + " (" + Commons.I18n.formatNumber(root.statusData.sync.conflictsCount) + ")"
              : strings.t("tab.conflicts")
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
            text: strings.t("tab.shares")
            selected: root.activeTab === "shares"
            bordered: true
            foreground: root.foreground
            accent: Commons.Color.accent
            fontFamily: root.fontFamily
            fontSize: Style.font.caption
            onClicked: root.activeTab = "shares"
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
              strings: strings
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
              strings: strings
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
              strings: strings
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
              strings: strings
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

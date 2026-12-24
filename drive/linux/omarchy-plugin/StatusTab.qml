pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Layouts
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "Model.js" as Model

// Status & Activity tab: sync state, live transfers, Pending Changes, errors,
// server compatibility warnings / 426 refusals, and opt-out update notices.
Column {
  id: root

  required property var service
  required property var strings
  property color foreground: Commons.Color.popups.text
  property color dimColor: Qt.darker(foreground, 1.55)
  property color urgentColor: Commons.Color.urgent
  property color warningColor: Commons.Color.warning
  property color accentColor: Commons.Color.accent
  property string fontFamily: Style.font.family

  signal openConflictsTab()

  spacing: Style.space(10)

  readonly property var st: service ? service.status : null
  readonly property bool reachable: !!(service && service.daemonReachable)
  readonly property bool hasActiveInput: serverUrlField.activeFocus
  readonly property bool needsSignIn: root.reachable && (!root.st || !root.st.account.signedIn || root.st.account.locked)
  readonly property bool hasUnsavedChanges: !!(root.st && (root.st.sync.pendingChangesCount > 0 || root.st.sync.conflictsCount > 0))
  property bool confirmSignOut: false

  function submitSignIn() {
    if (!root.service || root.service.authBusy) return
    var url = serverUrlField.text.trim()
    if (!url && root.st && root.st.account.instanceUrl) {
      url = root.st.account.instanceUrl
    }
    if (!url) return
    root.service.signIn(url)
  }

  onStChanged: {
    if (root.st && root.st.account.instanceUrl && serverUrlField.text.trim() === "") {
      serverUrlField.text = root.st.account.instanceUrl
    }
    if (!root.st || !root.st.account.signedIn) {
      confirmSignOut = false
    }
  }

  // Degraded standalone notice when running under a service-less replacement bar
  BorderSurface {
    visible: !!(root.service && root.service.degradedStandalone)
    width: parent.width
    implicitHeight: degradedText.implicitHeight + Style.space(12)
    color: Style.normalFillFor(root.foreground, root.accentColor)
    borderSpec: Border.controlSpec("normal", root.foreground, root.accentColor)
    radius: Style.cornerRadius

    PlainText {
      id: degradedText
      anchors.fill: parent
      anchors.margins: Style.space(6)
      text: root.strings.t("status.degradedNotice")
      color: root.dimColor
      font.family: root.fontFamily
      font.pixelSize: Style.font.caption
      wrapMode: Text.WordWrap
    }
  }

  // Daemon stopped / signed out / locked notice card
  BorderSurface {
    visible: !root.reachable || !root.st || !root.st.account.signedIn || root.st.account.locked
    width: parent.width
    implicitHeight: stateNoticeCol.implicitHeight + Style.space(16)
    color: Style.normalFillFor(root.foreground, root.accentColor)
    borderSpec: Border.controlSpec("normal", root.st && root.st.account.locked ? root.urgentColor : root.foreground, root.accentColor)
    radius: Style.cornerRadius

    Column {
      id: stateNoticeCol
      anchors.left: parent.left
      anchors.right: parent.right
      anchors.top: parent.top
      anchors.margins: Style.space(8)
      spacing: Style.space(4)

      PlainText {
        width: parent.width
        text: !root.reachable
          ? root.strings.t("status.daemonStoppedTitle")
          : (root.st && root.st.account.locked
            ? root.strings.t("status.lockedTitle")
            : root.strings.t("status.signedOutTitle"))
        color: root.st && root.st.account.locked ? root.urgentColor : root.foreground
        font.family: root.fontFamily
        font.pixelSize: Style.font.body
        font.bold: true
        wrapMode: Text.WordWrap
      }

      PlainText {
        width: parent.width
        text: !root.reachable
          ? root.strings.t("status.daemonStoppedDetail")
          : (root.st && root.st.account.locked
            ? root.strings.t("status.lockedDetail")
            : root.strings.t("status.signedOutDetail"))
        color: root.dimColor
        font.family: root.fontFamily
        font.pixelSize: Style.font.bodySmall
        wrapMode: Text.WordWrap
      }

      TextField {
        id: serverUrlField
        visible: root.needsSignIn
        width: parent.width
        placeholderText: root.strings.t("status.serverUrlPlaceholder")
        foreground: root.foreground
        accent: root.accentColor
        onAccepted: root.submitSignIn()
      }

      Button {
        visible: root.needsSignIn
        width: parent.width
        focusable: true
        text: (root.service && root.service.authBusy)
          ? root.strings.t("action.signingIn")
          : root.strings.t("action.signIn")
        bordered: true
        active: true
        enabled: !!(root.service && !root.service.authBusy && serverUrlField.text.trim() !== "")
        foreground: root.foreground
        accent: root.accentColor
        fontFamily: root.fontFamily
        fontSize: Style.font.bodySmall
        onClicked: root.submitSignIn()
      }
    }
  }

  // Daemon sync error banner (action errors render globally in Panel.qml)
  BorderSurface {
    id: errorBanner
    readonly property string errMsg: root.st && root.st.sync.lastError ? root.st.sync.lastError : ""
    visible: errMsg !== ""
    width: parent.width
    implicitHeight: errCol.implicitHeight + Style.space(14)
    color: Qt.rgba(root.urgentColor.r, root.urgentColor.g, root.urgentColor.b, 0.14)
    borderSpec: Border.controlSpec("normal", root.urgentColor, root.urgentColor)
    radius: Style.cornerRadius

    Column {
      id: errCol
      anchors.left: parent.left
      anchors.right: parent.right
      anchors.top: parent.top
      anchors.margins: Style.space(7)
      spacing: Style.space(6)

      PlainText {
        id: errText
        width: parent.width
        text: errorBanner.errMsg
        color: root.urgentColor
        font.family: root.fontFamily
        font.pixelSize: Style.font.bodySmall
        wrapMode: Text.WordWrap
      }

      Button {
        focusable: true
        visible: root.reachable && !!(root.st && root.st.account.signedIn && !root.st.account.locked)
        text: root.strings.t("action.retrySync")
        bordered: true
        enabled: !!(root.service && !root.service.busy && root.st && !root.st.sync.paused)
        foreground: root.urgentColor
        accent: root.urgentColor
        fontFamily: root.fontFamily
        fontSize: Style.font.caption
        onClicked: if (root.service) root.service.syncNow()
      }
    }
  }

  // Server compatibility warning (warn_drive_protocol_revision) or refusal (426 app_too_old)
  BorderSurface {
    id: compatBanner
    visible: !!(root.st && root.st.compatibility.showBanner)
    width: parent.width
    implicitHeight: compatCol.implicitHeight + Style.space(16)
    readonly property color tone: root.st && root.st.compatibility.blocking ? root.urgentColor : root.warningColor
    color: Qt.rgba(tone.r, tone.g, tone.b, 0.12)
    borderSpec: Border.controlSpec("normal", tone, tone)
    radius: Style.cornerRadius

    Column {
      id: compatCol
      anchors.left: parent.left
      anchors.right: parent.right
      anchors.top: parent.top
      anchors.margins: Style.space(8)
      spacing: Style.space(4)

      PlainText {
        width: parent.width
        text: (root.st && root.st.compatibility.headline) || root.strings.t("status.compatHeadline")
        color: compatBanner.tone
        font.family: root.fontFamily
        font.pixelSize: Style.font.body
        font.bold: true
        wrapMode: Text.WordWrap
      }

      PlainText {
        visible: !!(root.st && root.st.compatibility.detail)
        width: parent.width
        text: root.st ? root.st.compatibility.detail : ""
        color: root.foreground
        font.family: root.fontFamily
        font.pixelSize: Style.font.bodySmall
        wrapMode: Text.WordWrap
      }

      Repeater {
        model: root.st ? root.st.compatibility.missingCapabilities : []
        PlainText {
          required property var modelData
          width: compatCol.width
          text: modelData.capability + ": " + modelData.message
          color: root.dimColor
          font.family: root.fontFamily
          font.pixelSize: Style.font.caption
          wrapMode: Text.WordWrap
        }
      }

      Button {
        focusable: true
        visible: !!(root.st && root.st.compatibility.actionUrl)
        text: root.strings.t("action.openRelease")
        bordered: true
        foreground: root.foreground
        accent: root.accentColor
        fontFamily: root.fontFamily
        fontSize: Style.font.bodySmall
        onClicked: if (root.service && root.st) root.service.openExternalReleaseUrl(root.st.compatibility.actionUrl)
      }
    }
  }

  // Opt-out update available notice row (respects daemon local + Instance outside-calls gates)
  BorderSurface {
    visible: !!(root.st && root.st.update.available)
    width: parent.width
    implicitHeight: updateRow.implicitHeight + Style.space(14)
    color: Style.normalFillFor(root.foreground, root.accentColor)
    borderSpec: Border.controlSpec("normal", root.accentColor, root.accentColor)
    radius: Style.cornerRadius

    RowLayout {
      id: updateRow
      anchors.left: parent.left
      anchors.right: parent.right
      anchors.verticalCenter: parent.verticalCenter
      anchors.margins: Style.space(7)
      spacing: Style.space(8)

      ColumnLayout {
        Layout.fillWidth: true
        spacing: Style.space(2)

        PlainText {
          Layout.fillWidth: true
          text: (root.st && root.st.update.headline) || root.strings.t("status.updateHeadline")
          color: root.foreground
          font.family: root.fontFamily
          font.pixelSize: Style.font.body
          font.bold: true
          elide: Text.ElideRight
        }

        PlainText {
          visible: !!(root.st && root.st.update.detail)
          Layout.fillWidth: true
          text: root.st ? root.st.update.detail : ""
          color: root.dimColor
          font.family: root.fontFamily
          font.pixelSize: Style.font.caption
          wrapMode: Text.WordWrap
        }
      }

      Button {
        focusable: true
        visible: !!(root.st && root.st.update.releaseUrl)
        text: root.strings.t("action.openRelease")
        bordered: true
        foreground: root.foreground
        accent: root.accentColor
        fontFamily: root.fontFamily
        fontSize: Style.font.caption
        onClicked: if (root.service && root.st) root.service.openExternalReleaseUrl(root.st.update.releaseUrl)
      }
    }
  }

  // Account & Mount details
  Column {
    visible: root.reachable && !!(root.st && root.st.account.signedIn)
    width: parent.width
    spacing: Style.space(6)

    PanelSectionHeader {
      text: root.strings.t("status.section.account")
      foreground: root.foreground
      fontFamily: root.fontFamily
    }

    RowLayout {
      width: parent.width
      spacing: Style.space(8)
      PlainText {
        text: root.strings.t("status.instance")
        color: root.dimColor
        font.family: root.fontFamily
        font.pixelSize: Style.font.bodySmall
      }
      PlainText {
        Layout.fillWidth: true
        text: root.st ? root.st.account.instanceUrl : ""
        color: root.foreground
        font.family: root.fontFamily
        font.pixelSize: Style.font.bodySmall
        horizontalAlignment: Text.AlignRight
        elide: Text.ElideMiddle
      }
    }

    RowLayout {
      width: parent.width
      spacing: Style.space(8)
      PlainText {
        text: root.strings.t("status.mountpoint")
        color: root.dimColor
        font.family: root.fontFamily
        font.pixelSize: Style.font.bodySmall
      }
      PlainText {
        Layout.fillWidth: true
        text: root.st ? root.st.mountpoint : ""
        color: root.foreground
        font.family: root.fontFamily
        font.pixelSize: Style.font.bodySmall
        horizontalAlignment: Text.AlignRight
        elide: Text.ElideMiddle
      }
    }

    RowLayout {
      width: parent.width
      spacing: Style.space(8)

      Button {
        Layout.fillWidth: true
        focusable: true
        text: root.strings.t("action.openFolder")
        bordered: true
        enabled: !!(root.st && root.st.mountpoint)
        foreground: root.foreground
        accent: root.accentColor
        fontFamily: root.fontFamily
        fontSize: Style.font.bodySmall
        onClicked: if (root.service && root.st) root.service.openFolder(root.st.mountpoint)
      }

      Button {
        Layout.fillWidth: true
        focusable: true
        text: root.strings.t("action.syncNow")
        bordered: true
        enabled: !!(root.service && !root.service.busy && root.st && !root.st.sync.paused)
        foreground: root.foreground
        accent: root.accentColor
        fontFamily: root.fontFamily
        fontSize: Style.font.bodySmall
        onClicked: if (root.service) root.service.syncNow()
      }
    }

    BorderSurface {
      visible: !!(root.service && root.service.defaultFileManager && !root.service.defaultFileManager.supported)
      width: parent.width
      implicitHeight: fmWarnText.implicitHeight + Style.space(12)
      color: Qt.rgba(root.warningColor.r, root.warningColor.g, root.warningColor.b, 0.12)
      borderSpec: Border.controlSpec("normal", root.warningColor, root.warningColor)
      radius: Style.cornerRadius

      PlainText {
        id: fmWarnText
        anchors.fill: parent
        anchors.margins: Style.space(6)
        text: (root.service && root.service.defaultFileManager)
          ? Model.formatTemplate(root.strings.t("status.unsupportedFileManager"), [root.service.defaultFileManager.name])
          : ""
        color: root.warningColor
        font.family: root.fontFamily
        font.pixelSize: Style.font.caption
        wrapMode: Text.WordWrap
      }
    }
  }

  PanelSeparator {
    visible: root.reachable && !!(root.st && root.st.account.signedIn)
    foreground: root.foreground
  }

  // Sync Activity counters
  Column {
    visible: root.reachable && !!(root.st && root.st.account.signedIn)
    width: parent.width
    spacing: Style.space(6)

    PanelSectionHeader {
      text: root.strings.t("status.section.activity")
      foreground: root.foreground
      fontFamily: root.fontFamily
    }

    RowLayout {
      width: parent.width
      PlainText {
        text: root.strings.t("status.transfers")
        color: root.dimColor
        font.family: root.fontFamily
        font.pixelSize: Style.font.bodySmall
      }
      PlainText {
        Layout.fillWidth: true
        text: root.strings.tn("status.transferCount", root.st ? root.st.sync.activeTransfers : 0)
          .arg(Commons.I18n.formatNumber(root.st ? root.st.sync.activeTransfers : 0))
        color: root.foreground
        font.family: root.fontFamily
        font.pixelSize: Style.font.bodySmall
        horizontalAlignment: Text.AlignRight
      }
    }

    RowLayout {
      width: parent.width
      PlainText {
        text: root.strings.t("status.pendingChanges")
        color: root.dimColor
        font.family: root.fontFamily
        font.pixelSize: Style.font.bodySmall
      }
      PlainText {
        Layout.fillWidth: true
        text: root.strings.tn("status.pendingCount", root.st ? root.st.sync.pendingChangesCount : 0)
          .arg(Commons.I18n.formatNumber(root.st ? root.st.sync.pendingChangesCount : 0))
        color: root.foreground
        font.family: root.fontFamily
        font.pixelSize: Style.font.bodySmall
        horizontalAlignment: Text.AlignRight
      }
    }

    RowLayout {
      width: parent.width
      PlainText {
        text: root.strings.t("status.conflicts")
        color: root.dimColor
        font.family: root.fontFamily
        font.pixelSize: Style.font.bodySmall
      }
      PlainText {
        Layout.fillWidth: true
        text: root.strings.tn("status.conflictCount", root.st ? root.st.sync.conflictsCount : 0)
          .arg(Commons.I18n.formatNumber(root.st ? root.st.sync.conflictsCount : 0))
        color: root.st && root.st.sync.conflictsCount > 0 ? root.urgentColor : root.foreground
        font.family: root.fontFamily
        font.pixelSize: Style.font.bodySmall
        font.bold: !!(root.st && root.st.sync.conflictsCount > 0)
        horizontalAlignment: Text.AlignRight
      }
      Button {
        focusable: true
        visible: !!(root.st && root.st.sync.conflictsCount > 0)
        text: root.strings.t("tab.conflicts")
        bordered: true
        foreground: root.urgentColor
        accent: root.urgentColor
        fontFamily: root.fontFamily
        fontSize: Style.font.caption
        onClicked: root.openConflictsTab()
      }
    }
  }

  PanelSeparator {
    visible: root.reachable && !!(root.st && root.st.account.signedIn)
    foreground: root.foreground
  }

  // Sign out controls with inline confirmation and unsaved-changes guard
  Column {
    visible: root.reachable && !!(root.st && root.st.account.signedIn)
    width: parent.width
    spacing: Style.space(6)

    Button {
      visible: !root.confirmSignOut
      width: parent.width
      focusable: true
      text: (root.service && root.service.authBusy)
        ? root.strings.t("action.signingOut")
        : root.strings.t("action.signOut")
      bordered: true
      enabled: !!(root.service && !root.service.authBusy)
      foreground: root.dimColor
      accent: root.urgentColor
      fontFamily: root.fontFamily
      fontSize: Style.font.caption
      onClicked: root.confirmSignOut = true
    }

    PlainText {
      visible: root.confirmSignOut && root.hasUnsavedChanges
      width: parent.width
      text: root.strings.t("status.signOutUnsavedWarning")
      color: root.warningColor
      font.family: root.fontFamily
      font.pixelSize: Style.font.caption
      wrapMode: Text.WordWrap
    }

    RowLayout {
      visible: root.confirmSignOut && !root.hasUnsavedChanges
      width: parent.width
      spacing: Style.space(6)

      Button {
        Layout.fillWidth: true
        focusable: true
        text: root.strings.t("action.confirmSignOut")
        bordered: true
        active: true
        enabled: !!(root.service && !root.service.authBusy)
        foreground: root.urgentColor
        accent: root.urgentColor
        fontFamily: root.fontFamily
        fontSize: Style.font.caption
        onClicked: {
          root.confirmSignOut = false
          if (root.service) root.service.signOut("normal")
        }
      }

      Button {
        focusable: true
        text: root.strings.t("action.cancel")
        bordered: true
        foreground: root.foreground
        accent: root.accentColor
        fontFamily: root.fontFamily
        fontSize: Style.font.caption
        onClicked: root.confirmSignOut = false
      }
    }

    Column {
      visible: root.confirmSignOut && root.hasUnsavedChanges
      width: parent.width
      spacing: Style.space(6)

      Button {
        width: parent.width
        focusable: true
        text: root.strings.t("action.signOutExport")
        bordered: true
        active: true
        enabled: !!(root.service && !root.service.authBusy)
        foreground: root.foreground
        accent: root.accentColor
        fontFamily: root.fontFamily
        fontSize: Style.font.caption
        onClicked: {
          root.confirmSignOut = false
          if (root.service) root.service.signOut("export")
        }
      }

      RowLayout {
        width: parent.width
        spacing: Style.space(6)

        Button {
          Layout.fillWidth: true
          focusable: true
          text: root.strings.t("action.signOutDiscard")
          bordered: true
          enabled: !!(root.service && !root.service.authBusy)
          foreground: root.urgentColor
          accent: root.urgentColor
          fontFamily: root.fontFamily
          fontSize: Style.font.caption
          onClicked: {
            root.confirmSignOut = false
            if (root.service) root.service.signOut("discard")
          }
        }

        Button {
          focusable: true
          text: root.strings.t("action.cancel")
          bordered: true
          foreground: root.foreground
          accent: root.accentColor
          fontFamily: root.fontFamily
          fontSize: Style.font.caption
          onClicked: root.confirmSignOut = false
        }
      }
    }
  }
}

pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Layouts
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "Model.js" as Model

// Share Links tab: create (optional label, expiry, password), list active
// links, copy URL via wl-copy, and revoke.
Column {
  id: root

  required property var service
  required property var strings
  property color foreground: Commons.Color.popups.text
  property color dimColor: Qt.darker(foreground, 1.55)
  property color urgentColor: Commons.Color.urgent
  property color accentColor: Commons.Color.accent
  property string fontFamily: Style.font.family

  readonly property bool hasActiveInput: pathField.activeFocus || labelField.activeFocus || expiresField.activeFocus || passwordField.activeFocus
  readonly property var shares: service ? service.shares : []
  readonly property int totalShares: service ? Number(service.sharesTotalCount || 0) : 0
  property string pendingRevokeId: ""

  signal pickFileRequested()
  signal pickFolderRequested()

  Connections {
    target: root.service
    function onShareCreated() {
      pathField.text = ""
      labelField.text = ""
      expiresField.text = ""
      passwordField.text = ""
    }
  }

  function setPickedPath(pickedPath) {
    var clean = Model.stripTrailingNewlines(String(pickedPath || ""))
    if (Model.isSafeNonEmptyPath(clean)) {
      pathField.text = clean
    }
  }

  function submitCreate() {
    if (!root.service || root.service.busy) return
    var p = pathField.text
    if (!Model.isSafeNonEmptyPath(p)) return
    root.service.createShare(p, labelField.text.trim(), expiresField.text.trim(), passwordField.text)
  }

  spacing: Style.space(10)

  // Create Share Link form
  Column {
    width: parent.width
    spacing: Style.space(6)

    PanelSectionHeader {
      text: root.strings.t("shares.section.create")
      foreground: root.foreground
      fontFamily: root.fontFamily
    }

    TextField {
      id: pathField
      width: parent.width
      placeholderText: root.strings.t("shares.pathPlaceholder")
      foreground: root.foreground
      accent: root.accentColor
      onAccepted: root.submitCreate()
    }

    RowLayout {
      width: parent.width
      spacing: Style.space(6)

      Button {
        Layout.fillWidth: true
        focusable: true
        text: root.strings.t("shares.pickFile")
        bordered: true
        enabled: !!(root.service && !root.service.busy)
        foreground: root.foreground
        accent: root.accentColor
        fontFamily: root.fontFamily
        fontSize: Style.font.caption
        onClicked: root.pickFileRequested()
      }

      Button {
        Layout.fillWidth: true
        focusable: true
        text: root.strings.t("shares.pickFolder")
        bordered: true
        enabled: !!(root.service && !root.service.busy)
        foreground: root.foreground
        accent: root.accentColor
        fontFamily: root.fontFamily
        fontSize: Style.font.caption
        onClicked: root.pickFolderRequested()
      }
    }

    TextField {
      id: labelField
      width: parent.width
      placeholderText: root.strings.t("shares.labelPlaceholder")
      foreground: root.foreground
      accent: root.accentColor
      onAccepted: root.submitCreate()
    }

    RowLayout {
      width: parent.width
      spacing: Style.space(6)

      TextField {
        id: expiresField
        Layout.fillWidth: true
        placeholderText: root.strings.t("shares.expiresPlaceholder")
        foreground: root.foreground
        accent: root.accentColor
        onAccepted: root.submitCreate()
      }

      Button {
        focusable: true
        text: "24h"
        bordered: true
        selected: expiresField.text.trim() === "24h"
        foreground: root.foreground
        accent: root.accentColor
        fontFamily: root.fontFamily
        fontSize: Style.font.caption
        onClicked: expiresField.text = "24h"
      }

      Button {
        focusable: true
        text: "7d"
        bordered: true
        selected: expiresField.text.trim() === "7d"
        foreground: root.foreground
        accent: root.accentColor
        fontFamily: root.fontFamily
        fontSize: Style.font.caption
        onClicked: expiresField.text = "7d"
      }

      Button {
        focusable: true
        text: "30d"
        bordered: true
        selected: expiresField.text.trim() === "30d"
        foreground: root.foreground
        accent: root.accentColor
        fontFamily: root.fontFamily
        fontSize: Style.font.caption
        onClicked: expiresField.text = "30d"
      }
    }

    TextField {
      id: passwordField
      width: parent.width
      password: true
      placeholderText: root.strings.t("shares.passwordPlaceholder")
      foreground: root.foreground
      accent: root.accentColor
      onAccepted: root.submitCreate()
    }

    Button {
      width: parent.width
      focusable: true
      text: root.strings.t("shares.createButton")
      bordered: true
      enabled: !!(root.service && !root.service.busy && Model.isSafeNonEmptyPath(pathField.text))
      foreground: root.foreground
      accent: root.accentColor
      fontFamily: root.fontFamily
      fontSize: Style.font.bodySmall
      onClicked: root.submitCreate()
    }
  }

  PanelSeparator {
    foreground: root.foreground
  }

  // Active Share Links list
  Column {
    width: parent.width
    spacing: Style.space(6)

    PanelSectionHeader {
      text: root.strings.t("shares.section.active")
      foreground: root.foreground
      fontFamily: root.fontFamily
    }

    PlainText {
      visible: root.shares.length === 0
      width: parent.width
      text: root.strings.t("shares.empty")
      color: root.dimColor
      font.family: root.fontFamily
      font.pixelSize: Style.font.bodySmall
      horizontalAlignment: Text.AlignHCenter
    }

    Repeater {
      model: root.shares
      BorderSurface {
        id: shareCard
        required property var modelData
        width: root.width
        implicitHeight: shareCol.implicitHeight + Style.space(14)
        color: Style.normalFillFor(root.foreground, root.accentColor)
        borderSpec: Border.controlSpec("normal", root.foreground, root.accentColor)
        radius: Style.cornerRadius

        Column {
          id: shareCol
          anchors.left: parent.left
          anchors.right: parent.right
          anchors.top: parent.top
          anchors.margins: Style.space(7)
          spacing: Style.space(4)

          PlainText {
            width: parent.width
            text: shareCard.modelData.displayTarget
            color: root.foreground
            font.family: root.fontFamily
            font.pixelSize: Style.font.body
            font.bold: true
            elide: Text.ElideMiddle
          }

          PlainText {
            visible: shareCard.modelData.label !== ""
            width: parent.width
            text: shareCard.modelData.label
            color: root.dimColor
            font.family: root.fontFamily
            font.pixelSize: Style.font.caption
            elide: Text.ElideRight
          }

          PlainText {
            width: parent.width
            text: {
              var parts = [
                root.strings.t("shares.stats")
                  .arg(Commons.I18n.formatNumber(shareCard.modelData.viewCount))
                  .arg(Commons.I18n.formatNumber(shareCard.modelData.downloadCount))
              ]
              if (shareCard.modelData.passwordProtected) parts.push(root.strings.t("shares.passwordProtected"))
              if (shareCard.modelData.expiresAt) {
                parts.push(root.strings.t("shares.expiresPrefix").arg(Model.formatShortTimestamp(shareCard.modelData.expiresAt, "")))
              }
              return parts.join(" · ")
            }
            color: root.dimColor
            font.family: root.fontFamily
            font.pixelSize: Style.font.caption
            elide: Text.ElideRight
          }

          RowLayout {
            width: parent.width
            spacing: Style.space(6)

            Button {
              Layout.fillWidth: true
              focusable: true
              visible: root.pendingRevokeId !== shareCard.modelData.id
              text: root.strings.t("shares.copyUrl")
              bordered: true
              enabled: shareCard.modelData.canCopy
              foreground: root.foreground
              accent: root.accentColor
              fontFamily: root.fontFamily
              fontSize: Style.font.caption
              onClicked: if (root.service && shareCard.modelData.safeUrl) root.service.copyText(shareCard.modelData.safeUrl, false)
            }

            Button {
              Layout.fillWidth: true
              focusable: true
              visible: root.pendingRevokeId !== shareCard.modelData.id
              text: root.strings.t("shares.revoke")
              bordered: true
              enabled: !!(root.service && !root.service.busy)
              foreground: root.urgentColor
              accent: root.urgentColor
              fontFamily: root.fontFamily
              fontSize: Style.font.caption
              onClicked: root.pendingRevokeId = shareCard.modelData.id
            }

            Button {
              Layout.fillWidth: true
              focusable: true
              visible: root.pendingRevokeId === shareCard.modelData.id
              active: true
              text: root.strings.t("shares.confirmRevoke")
              bordered: true
              enabled: !!(root.service && !root.service.busy)
              foreground: root.urgentColor
              accent: root.urgentColor
              fontFamily: root.fontFamily
              fontSize: Style.font.caption
              onClicked: {
                var idToRevoke = shareCard.modelData.id
                root.pendingRevokeId = ""
                if (root.service) root.service.revokeShare(idToRevoke)
              }
            }

            Button {
              focusable: true
              visible: root.pendingRevokeId === shareCard.modelData.id
              text: root.strings.t("shares.cancelRevoke")
              bordered: true
              foreground: root.foreground
              accent: root.accentColor
              fontFamily: root.fontFamily
              fontSize: Style.font.caption
              onClicked: root.pendingRevokeId = ""
            }
          }
        }
      }
    }

    PlainText {
      visible: root.totalShares > root.shares.length
      width: parent.width
      text: Model.formatTemplate(root.strings.t("list.truncated"), [
        Commons.I18n.formatNumber(root.shares.length),
        Commons.I18n.formatNumber(root.totalShares)
      ])
      color: root.dimColor
      font.family: root.fontFamily
      font.pixelSize: Style.font.caption
      horizontalAlignment: Text.AlignHCenter
    }
  }
}

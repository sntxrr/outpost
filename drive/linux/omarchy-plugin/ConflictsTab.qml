pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Layouts
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "Model.js" as Model

// Conflicts tab: shows both timestamps + server device attribution, lets user
// compare either version (`outpost-drive conflicts open <id> --mine|--server`)
// or jump to Folio, and resolves per-item or in bulk (Keep mine / server's / both).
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

  readonly property var conflicts: service ? service.conflicts : []
  readonly property int totalConflicts: service ? Number(service.conflictsTotalCount || 0) : 0
  readonly property bool hasStandardConflicts: Model.hasStandardConflicts(root.conflicts)
  property string pendingBulkChoice: ""

  function bulkLabelFor(choice) {
    if (choice === "keep_mine") return root.strings.t("conflicts.keepAllMine")
    if (choice === "keep_server") return root.strings.t("conflicts.keepAllServer")
    if (choice === "keep_both") return root.strings.t("conflicts.keepAllBoth")
    return ""
  }

  spacing: Style.space(10)

  // Bulk resolution actions (two-step confirmation prevents accidental mass overwrites;
  // excludes Share-Link Trash-impact holds which must be confirmed individually)
  Column {
    visible: root.hasStandardConflicts
    width: parent.width
    spacing: Style.space(6)

    PanelSectionHeader {
      text: root.strings.t("conflicts.section.bulk")
      foreground: root.foreground
      fontFamily: root.fontFamily
    }

    RowLayout {
      visible: root.pendingBulkChoice === ""
      width: parent.width
      spacing: Style.space(6)

      Button {
        Layout.fillWidth: true
        focusable: true
        text: root.strings.t("conflicts.keepAllMine")
        bordered: true
        enabled: !!(root.service && !root.service.busy)
        foreground: root.foreground
        accent: root.accentColor
        fontFamily: root.fontFamily
        fontSize: Style.font.caption
        onClicked: root.pendingBulkChoice = "keep_mine"
      }

      Button {
        Layout.fillWidth: true
        focusable: true
        text: root.strings.t("conflicts.keepAllServer")
        bordered: true
        enabled: !!(root.service && !root.service.busy)
        foreground: root.foreground
        accent: root.accentColor
        fontFamily: root.fontFamily
        fontSize: Style.font.caption
        onClicked: root.pendingBulkChoice = "keep_server"
      }

      Button {
        Layout.fillWidth: true
        focusable: true
        text: root.strings.t("conflicts.keepAllBoth")
        bordered: true
        enabled: !!(root.service && !root.service.busy)
        foreground: root.foreground
        accent: root.accentColor
        fontFamily: root.fontFamily
        fontSize: Style.font.caption
        onClicked: root.pendingBulkChoice = "keep_both"
      }
    }

    RowLayout {
      visible: root.pendingBulkChoice !== ""
      width: parent.width
      spacing: Style.space(6)

      Button {
        Layout.fillWidth: true
        focusable: true
        text: Model.formatTemplate(root.strings.t("conflicts.confirmBulk"), [root.bulkLabelFor(root.pendingBulkChoice)])
        bordered: true
        active: true
        enabled: !!(root.service && !root.service.busy)
        foreground: root.urgentColor
        accent: root.urgentColor
        fontFamily: root.fontFamily
        fontSize: Style.font.caption
        onClicked: {
          var choice = root.pendingBulkChoice
          root.pendingBulkChoice = ""
          if (root.service && choice) root.service.resolveAllConflicts(choice)
        }
      }

      Button {
        focusable: true
        text: root.strings.t("conflicts.cancelAction")
        bordered: true
        foreground: root.foreground
        accent: root.accentColor
        fontFamily: root.fontFamily
        fontSize: Style.font.caption
        onClicked: root.pendingBulkChoice = ""
      }
    }
  }

  PanelSeparator {
    visible: root.hasStandardConflicts
    foreground: root.foreground
  }

  // Per-conflict cards
  Column {
    width: parent.width
    spacing: Style.space(8)

    PanelSectionHeader {
      text: root.strings.t("conflicts.section.list")
      foreground: root.foreground
      fontFamily: root.fontFamily
    }

    PlainText {
      visible: root.conflicts.length === 0
      width: parent.width
      text: root.strings.t("conflicts.empty")
      color: root.dimColor
      font.family: root.fontFamily
      font.pixelSize: Style.font.bodySmall
      horizontalAlignment: Text.AlignHCenter
    }

    Repeater {
      model: root.conflicts
      BorderSurface {
        id: conflictCard
        required property var modelData
        width: root.width
        implicitHeight: cardCol.implicitHeight + Style.space(16)
        color: Style.normalFillFor(root.foreground, root.urgentColor)
        borderSpec: Border.controlSpec("normal", root.urgentColor, root.urgentColor)
        radius: Style.cornerRadius

        Column {
          id: cardCol
          anchors.left: parent.left
          anchors.right: parent.right
          anchors.top: parent.top
          anchors.margins: Style.space(8)
          spacing: Style.space(6)

          PlainText {
            width: parent.width
            text: conflictCard.modelData.localPath
            color: root.foreground
            font.family: root.fontFamily
            font.pixelSize: Style.font.body
            font.bold: true
            elide: Text.ElideMiddle
          }

          RowLayout {
            visible: !conflictCard.modelData.isTrashImpactHold
            width: parent.width
            spacing: Style.space(6)
            PlainText {
              text: root.strings.t("conflicts.mineLabel")
              color: root.dimColor
              font.family: root.fontFamily
              font.pixelSize: Style.font.caption
              font.bold: true
            }
            PlainText {
              Layout.fillWidth: true
              text: Model.formatShortTimestamp(conflictCard.modelData.localModifiedAt, root.strings.t("conflicts.unknownTime"))
              color: root.foreground
              font.family: root.fontFamily
              font.pixelSize: Style.font.caption
              horizontalAlignment: Text.AlignRight
              elide: Text.ElideRight
            }
          }

          RowLayout {
            visible: !conflictCard.modelData.isTrashImpactHold
            width: parent.width
            spacing: Style.space(6)
            PlainText {
              text: root.strings.t("conflicts.serverLabel")
              color: root.dimColor
              font.family: root.fontFamily
              font.pixelSize: Style.font.caption
              font.bold: true
            }
            PlainText {
              Layout.fillWidth: true
              text: Model.formatShortTimestamp(conflictCard.modelData.serverModifiedAt, root.strings.t("conflicts.unknownTime"))
                + " · " + (conflictCard.modelData.attribution || root.strings.t("conflicts.unknownDevice"))
              color: root.foreground
              font.family: root.fontFamily
              font.pixelSize: Style.font.caption
              horizontalAlignment: Text.AlignRight
              elide: Text.ElideRight
            }
          }

          PlainText {
            visible: conflictCard.modelData.activeShareCount > 0 || conflictCard.modelData.isTrashImpactHold
            width: parent.width
            text: conflictCard.modelData.activeShareCount > 0
              ? root.strings.tn("conflicts.activeSharesWarning", conflictCard.modelData.activeShareCount)
                  .arg(Commons.I18n.formatNumber(conflictCard.modelData.activeShareCount))
              : root.strings.t("conflicts.trashImpactDetail")
            color: root.warningColor
            font.family: root.fontFamily
            font.pixelSize: Style.font.caption
            wrapMode: Text.WordWrap
          }

          // Compare actions (standard three-way conflicts)
          RowLayout {
            visible: !conflictCard.modelData.isTrashImpactHold
            width: parent.width
            spacing: Style.space(6)

            Button {
              Layout.fillWidth: true
              focusable: true
              text: root.strings.t("conflicts.openMine")
              bordered: true
              enabled: conflictCard.modelData.canOpenMine
              foreground: root.foreground
              accent: root.accentColor
              fontFamily: root.fontFamily
              fontSize: Style.font.caption
              onClicked: if (root.service) root.service.openConflictSide(conflictCard.modelData.id, "mine")
            }

            Button {
              Layout.fillWidth: true
              focusable: true
              text: root.strings.t("conflicts.openServer")
              bordered: true
              enabled: conflictCard.modelData.canOpenServer
              foreground: root.foreground
              accent: root.accentColor
              fontFamily: root.fontFamily
              fontSize: Style.font.caption
              onClicked: if (root.service) root.service.openConflictSide(conflictCard.modelData.id, "server")
            }

            Button {
              Layout.fillWidth: true
              focusable: true
              text: root.strings.t("conflicts.showInFolio")
              bordered: true
              enabled: conflictCard.modelData.parentDir !== ""
              foreground: root.foreground
              accent: root.accentColor
              fontFamily: root.fontFamily
              fontSize: Style.font.caption
              onClicked: if (root.service) root.service.openInFolio(conflictCard.modelData.parentDir)
            }
          }

          // Resolve actions (standard three-way conflicts)
          RowLayout {
            visible: !conflictCard.modelData.isTrashImpactHold
            width: parent.width
            spacing: Style.space(6)

            Button {
              Layout.fillWidth: true
              focusable: true
              text: root.strings.t("conflicts.keepMine")
              bordered: true
              enabled: !!(root.service && !root.service.busy)
              foreground: root.foreground
              accent: root.accentColor
              fontFamily: root.fontFamily
              fontSize: Style.font.caption
              onClicked: if (root.service) root.service.resolveConflict(conflictCard.modelData.id, "keep_mine")
            }

            Button {
              Layout.fillWidth: true
              focusable: true
              text: root.strings.t("conflicts.keepServer")
              bordered: true
              enabled: !!(root.service && !root.service.busy)
              foreground: root.foreground
              accent: root.accentColor
              fontFamily: root.fontFamily
              fontSize: Style.font.caption
              onClicked: if (root.service) root.service.resolveConflict(conflictCard.modelData.id, "keep_server")
            }

            Button {
              Layout.fillWidth: true
              focusable: true
              text: root.strings.t("conflicts.keepBoth")
              bordered: true
              enabled: !!(root.service && !root.service.busy)
              foreground: root.foreground
              accent: root.accentColor
              fontFamily: root.fontFamily
              fontSize: Style.font.caption
              onClicked: if (root.service) root.service.resolveConflict(conflictCard.modelData.id, "keep_both")
            }
          }

          // Share-Link Trash-impact confirmation actions
          Column {
            visible: conflictCard.modelData.isTrashImpactHold
            width: parent.width
            spacing: Style.space(6)

            Button {
              width: parent.width
              focusable: true
              text: root.strings.t("conflicts.confirmTrashRevokeShares")
              bordered: true
              active: true
              enabled: !!(root.service && !root.service.busy)
              foreground: root.urgentColor
              accent: root.urgentColor
              fontFamily: root.fontFamily
              fontSize: Style.font.caption
              onClicked: if (root.service) root.service.resolveConflict(conflictCard.modelData.id, "confirm_trash_revoke_shares")
            }

            Button {
              width: parent.width
              focusable: true
              text: root.strings.t("conflicts.cancelTrashKeepFile")
              bordered: true
              enabled: !!(root.service && !root.service.busy)
              foreground: root.foreground
              accent: root.accentColor
              fontFamily: root.fontFamily
              fontSize: Style.font.caption
              onClicked: if (root.service) root.service.resolveConflict(conflictCard.modelData.id, "cancel_trash_keep_file")
            }
          }
        }
      }
    }

    PlainText {
      visible: root.totalConflicts > root.conflicts.length
      width: parent.width
      text: Model.formatTemplate(root.strings.t("list.truncated"), [
        Commons.I18n.formatNumber(root.conflicts.length),
        Commons.I18n.formatNumber(root.totalConflicts)
      ])
      color: root.dimColor
      font.family: root.fontFamily
      font.pixelSize: Style.font.caption
      horizontalAlignment: Text.AlignHCenter
    }
  }
}

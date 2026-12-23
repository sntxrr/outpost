pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Layouts
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "Model.js" as Model

// Offline Manager tab: Available Offline vs. auto-cache breakdown, per-item &
// global Free Up Space, native folder picker, and inline path fallback.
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

  readonly property bool hasActiveInput: addPathField.activeFocus
  readonly property var cache: service && service.status ? service.status.cache : Model.defaultStatus().cache
  readonly property var items: service ? service.offlineItems : []
  readonly property int totalItems: service ? Number(service.offlineTotalCount || 0) : 0

  signal pickFolderRequested()

  Connections {
    target: root.service
    function onOfflineMarked(markedPath) {
      if (addPathField.text === markedPath) {
        addPathField.text = ""
      }
    }
  }

  spacing: Style.space(10)

  // Local Storage breakdown (Available Offline vs. Auto-cache)
  Column {
    width: parent.width
    spacing: Style.space(6)

    PanelSectionHeader {
      text: root.strings.t("offline.section.storage")
      foreground: root.foreground
      fontFamily: root.fontFamily
    }

    RowLayout {
      width: parent.width
      PlainText {
        text: root.strings.t("offline.availableOffline")
        color: root.dimColor
        font.family: root.fontFamily
        font.pixelSize: Style.font.bodySmall
      }
      PlainText {
        Layout.fillWidth: true
        text: Model.formatBytes(root.cache.availableOfflineBytes, Commons.I18n.formatNumber)
          + " (" + root.strings.tn("offline.itemCount", root.cache.offlineItemsCount)
            .arg(Commons.I18n.formatNumber(root.cache.offlineItemsCount)) + ")"
        color: root.foreground
        font.family: root.fontFamily
        font.pixelSize: Style.font.bodySmall
        horizontalAlignment: Text.AlignRight
      }
    }

    RowLayout {
      width: parent.width
      PlainText {
        text: root.strings.t("offline.autoCache")
        color: root.dimColor
        font.family: root.fontFamily
        font.pixelSize: Style.font.bodySmall
      }
      PlainText {
        Layout.fillWidth: true
        text: root.strings.t("offline.usageOfCap")
          .arg(Model.formatBytes(root.cache.autoCacheBytes, Commons.I18n.formatNumber))
          .arg(Model.formatBytes(root.cache.effectiveCapBytes, Commons.I18n.formatNumber))
        color: root.foreground
        font.family: root.fontFamily
        font.pixelSize: Style.font.bodySmall
        horizontalAlignment: Text.AlignRight
      }
    }

    // Auto-cache fill bar
    Rectangle {
      width: parent.width
      height: Style.space(5)
      radius: Style.cornerRadius
      color: Qt.rgba(root.foreground.r, root.foreground.g, root.foreground.b, 0.12)

      Rectangle {
        height: parent.height
        radius: parent.radius
        width: Math.max(0, Math.min(parent.width, parent.width * root.cache.autoCacheRatio))
        color: root.cache.autoCachePaused ? root.warningColor : root.accentColor
        Behavior on width {
          NumberAnimation {
            duration: Style.duration(180)
            easing.type: Easing.OutCubic
          }
        }
      }
    }

    RowLayout {
      width: parent.width
      PlainText {
        text: root.strings.t("offline.freeDisk")
        color: root.dimColor
        font.family: root.fontFamily
        font.pixelSize: Style.font.caption
      }
      PlainText {
        Layout.fillWidth: true
        text: Model.formatBytes(root.cache.filesystemFreeBytes, Commons.I18n.formatNumber)
        color: root.dimColor
        font.family: root.fontFamily
        font.pixelSize: Style.font.caption
        horizontalAlignment: Text.AlignRight
      }
    }

    PlainText {
      visible: root.cache.autoCachePaused
      width: parent.width
      text: root.strings.t("offline.lowDiskWarning")
      color: root.warningColor
      font.family: root.fontFamily
      font.pixelSize: Style.font.caption
      wrapMode: Text.WordWrap
    }

    RowLayout {
      width: parent.width
      spacing: Style.space(6)

      Button {
        Layout.fillWidth: true
        focusable: true
        text: root.strings.t("offline.freeAutoCache")
        bordered: true
        enabled: !!(root.service && !root.service.busy && root.cache.autoCacheBytes > 0)
        foreground: root.foreground
        accent: root.accentColor
        fontFamily: root.fontFamily
        fontSize: Style.font.caption
        onClicked: if (root.service) root.service.freeAutoCache()
      }

      Button {
        focusable: true
        text: root.strings.t("offline.addFolder")
        bordered: true
        enabled: !!(root.service && !root.service.busy && root.service.daemonReachable)
        foreground: root.foreground
        accent: root.accentColor
        fontFamily: root.fontFamily
        fontSize: Style.font.caption
        onClicked: root.pickFolderRequested()
      }
    }

    // Inline path add fallback for environments without zenity/kdialog
    RowLayout {
      width: parent.width
      spacing: Style.space(6)

      TextField {
        id: addPathField
        Layout.fillWidth: true
        placeholderText: root.strings.t("offline.addPathPlaceholder")
        foreground: root.foreground
        accent: root.accentColor
        onAccepted: {
          if (Model.isSafeNonEmptyPath(text) && root.service) {
            root.service.markOffline(text)
          }
        }
      }

      Button {
        focusable: true
        text: root.strings.t("offline.addButton")
        bordered: true
        enabled: !!(root.service && !root.service.busy && Model.isSafeNonEmptyPath(addPathField.text))
        foreground: root.foreground
        accent: root.accentColor
        fontFamily: root.fontFamily
        fontSize: Style.font.caption
        onClicked: {
          if (root.service && Model.isSafeNonEmptyPath(addPathField.text)) {
            root.service.markOffline(addPathField.text)
          }
        }
      }
    }
  }

  PanelSeparator {
    foreground: root.foreground
  }

  // Available Offline item list
  Column {
    width: parent.width
    spacing: Style.space(6)

    PanelSectionHeader {
      text: root.strings.t("offline.section.items")
      foreground: root.foreground
      fontFamily: root.fontFamily
    }

    PlainText {
      visible: root.items.length === 0
      width: parent.width
      text: root.strings.t("offline.empty")
      color: root.dimColor
      font.family: root.fontFamily
      font.pixelSize: Style.font.bodySmall
      horizontalAlignment: Text.AlignHCenter
    }

    Repeater {
      model: root.items
      BorderSurface {
        id: offlineCard
        required property var modelData
        width: root.width
        implicitHeight: itemRow.implicitHeight + Style.space(12)
        color: Style.normalFillFor(root.foreground, root.accentColor)
        borderSpec: Border.controlSpec("normal", root.foreground, root.accentColor)
        radius: Style.cornerRadius

        RowLayout {
          id: itemRow
          anchors.left: parent.left
          anchors.right: parent.right
          anchors.verticalCenter: parent.verticalCenter
          anchors.margins: Style.space(6)
          spacing: Style.space(8)

          ColumnLayout {
            Layout.fillWidth: true
            spacing: Style.space(2)

            PlainText {
              Layout.fillWidth: true
              text: offlineCard.modelData.relPath
              color: root.foreground
              font.family: root.fontFamily
              font.pixelSize: Style.font.body
              elide: Text.ElideMiddle
            }

            PlainText {
              Layout.fillWidth: true
              text: offlineCard.modelData.displayLabel + " · " + Model.formatBytes(offlineCard.modelData.sizeBytes, Commons.I18n.formatNumber)
              color: root.dimColor
              font.family: root.fontFamily
              font.pixelSize: Style.font.caption
              elide: Text.ElideRight
            }
          }

          Button {
            focusable: true
            text: root.strings.t("offline.freeItem")
            tooltipText: offlineCard.modelData.freeBlockedReason === "conflict"
              ? root.strings.t("offline.freeBlockedConflict")
              : (offlineCard.modelData.freeBlockedReason === "pending"
                ? root.strings.t("offline.freeBlockedPending")
                : "")
            bordered: true
            enabled: !!(root.service && !root.service.busy && offlineCard.modelData.canFree)
            foreground: root.foreground
            accent: root.accentColor
            fontFamily: root.fontFamily
            fontSize: Style.font.caption
            onClicked: if (root.service) root.service.freeItem(offlineCard.modelData.path)
          }
        }
      }
    }

    PlainText {
      visible: root.totalItems > root.items.length
      width: parent.width
      text: Model.formatTemplate(root.strings.t("list.truncated"), [
        Commons.I18n.formatNumber(root.items.length),
        Commons.I18n.formatNumber(root.totalItems)
      ])
      color: root.dimColor
      font.family: root.fontFamily
      font.pixelSize: Style.font.caption
      horizontalAlignment: Text.AlignHCenter
    }
  }
}

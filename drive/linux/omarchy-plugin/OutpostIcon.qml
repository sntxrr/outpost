import QtQuick
import QtQuick.Shapes
import qs.Commons
import qs.Commons as Commons

// Theme-following monochrome Outpost Drive vector mark with optional status badge.
Item {
  id: root

  property real iconSize: Style.font.icon
  property color color: Commons.Color.foreground
  property color urgentColor: Commons.Color.urgent
  property color accentColor: Commons.Color.accent
  // "idle" | "syncing" | "paused" | "conflict"
  property string variant: "idle"

  width: iconSize
  height: iconSize
  implicitWidth: iconSize
  implicitHeight: iconSize

  readonly property real s: iconSize / 24.0
  readonly property bool hasBadge: variant !== "idle"

  Shape {
    anchors.fill: parent
    antialiasing: true
    layer.enabled: true
    layer.samples: 4

    // Outpost tower roof
    ShapePath {
      strokeColor: root.color
      strokeWidth: Math.max(1.2, 1.6 * root.s)
      fillColor: "transparent"
      capStyle: ShapePath.RoundCap
      joinStyle: ShapePath.RoundJoin
      startX: (root.hasBadge ? 3.5 : 5.5) * root.s
      startY: (root.hasBadge ? 7.0 : 7.5) * root.s
      PathLine { x: (root.hasBadge ? 9.0 : 12.0) * root.s; y: 3.5 * root.s }
      PathLine { x: (root.hasBadge ? 14.5 : 18.5) * root.s; y: (root.hasBadge ? 7.0 : 7.5) * root.s }
    }

    // Watchroom body + deck
    ShapePath {
      strokeColor: root.color
      strokeWidth: Math.max(1.2, 1.6 * root.s)
      fillColor: "transparent"
      capStyle: ShapePath.RoundCap
      joinStyle: ShapePath.RoundJoin
      startX: (root.hasBadge ? 5.5 : 7.5) * root.s
      startY: (root.hasBadge ? 7.0 : 7.5) * root.s
      PathLine { x: (root.hasBadge ? 5.5 : 7.5) * root.s; y: (root.hasBadge ? 11.0 : 12.0) * root.s }
      PathLine { x: (root.hasBadge ? 12.5 : 16.5) * root.s; y: (root.hasBadge ? 11.0 : 12.0) * root.s }
      PathLine { x: (root.hasBadge ? 12.5 : 16.5) * root.s; y: (root.hasBadge ? 7.0 : 7.5) * root.s }
    }

    // Deck rail
    ShapePath {
      strokeColor: root.color
      strokeWidth: Math.max(1.2, 1.6 * root.s)
      fillColor: "transparent"
      capStyle: ShapePath.RoundCap
      startX: (root.hasBadge ? 3.5 : 5.5) * root.s
      startY: (root.hasBadge ? 11.0 : 12.0) * root.s
      PathLine { x: (root.hasBadge ? 14.5 : 18.5) * root.s; y: (root.hasBadge ? 11.0 : 12.0) * root.s }
    }

    // Left leg
    ShapePath {
      strokeColor: root.color
      strokeWidth: Math.max(1.2, 1.6 * root.s)
      fillColor: "transparent"
      capStyle: ShapePath.RoundCap
      startX: (root.hasBadge ? 6.8 : 9.0) * root.s
      startY: (root.hasBadge ? 11.0 : 12.0) * root.s
      PathLine { x: (root.hasBadge ? 4.5 : 6.5) * root.s; y: (root.hasBadge ? 19.5 : 20.5) * root.s }
    }

    // Right leg
    ShapePath {
      strokeColor: root.color
      strokeWidth: Math.max(1.2, 1.6 * root.s)
      fillColor: "transparent"
      capStyle: ShapePath.RoundCap
      startX: (root.hasBadge ? 11.2 : 15.0) * root.s
      startY: (root.hasBadge ? 11.0 : 12.0) * root.s
      PathLine { x: (root.hasBadge ? 11.8 : 17.5) * root.s; y: (root.hasBadge ? 13.0 : 20.5) * root.s }
    }

    // Cross brace
    ShapePath {
      strokeColor: root.color
      strokeWidth: Math.max(1.2, 1.6 * root.s)
      fillColor: "transparent"
      capStyle: ShapePath.RoundCap
      startX: (root.hasBadge ? 5.7 : 7.8) * root.s
      startY: (root.hasBadge ? 15.5 : 16.5) * root.s
      PathLine { x: (root.hasBadge ? 9.5 : 16.2) * root.s; y: (root.hasBadge ? 15.5 : 16.5) * root.s }
    }

    // Conflict warning triangle badge
    ShapePath {
      strokeColor: root.variant === "conflict" ? root.urgentColor : "transparent"
      strokeWidth: Math.max(1.2, 1.5 * root.s)
      fillColor: "transparent"
      capStyle: ShapePath.RoundCap
      joinStyle: ShapePath.RoundJoin
      startX: 16.5 * root.s
      startY: 10.8 * root.s
      PathLine { x: 22.0 * root.s; y: 20.5 * root.s }
      PathLine { x: 11.0 * root.s; y: 20.5 * root.s }
      PathLine { x: 16.5 * root.s; y: 10.8 * root.s }
    }

    // Conflict exclamation line
    ShapePath {
      strokeColor: root.variant === "conflict" ? root.urgentColor : "transparent"
      strokeWidth: Math.max(1.2, 1.5 * root.s)
      fillColor: "transparent"
      capStyle: ShapePath.RoundCap
      startX: 16.5 * root.s
      startY: 14.3 * root.s
      PathLine { x: 16.5 * root.s; y: 17.2 * root.s }
    }

    // Paused / syncing indicator dot
    ShapePath {
      strokeColor: root.variant === "syncing" ? root.accentColor : (root.variant === "paused" ? root.color : "transparent")
      strokeWidth: Math.max(1.2, 1.5 * root.s)
      fillColor: root.variant === "syncing" ? root.accentColor : "transparent"
      startX: 17.0 * root.s
      startY: 13.5 * root.s
      PathArc {
        x: 17.0 * root.s
        y: 20.5 * root.s
        radiusX: 3.5 * root.s
        radiusY: 3.5 * root.s
      }
      PathArc {
        x: 17.0 * root.s
        y: 13.5 * root.s
        radiusX: 3.5 * root.s
        radiusY: 3.5 * root.s
      }
    }
  }
}

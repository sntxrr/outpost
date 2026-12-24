import QtQuick
import QtQuick.Shapes
import qs.Commons
import qs.Commons as Commons

// Theme-aware Outpost watchtower brand mark matching web/public/favicon.svg
// (32x32 coordinate system, ink follows theme foreground, beacon follows theme accent/urgent).
Item {
  id: root

  property real iconSize: Style.space(40)
  property color color: Commons.Color.foreground
  property color urgentColor: Commons.Color.urgent
  property color accentColor: Commons.Color.accent
  // "idle" | "syncing" | "paused" | "conflict"
  property string variant: "idle"

  readonly property color beaconColor: variant === "conflict"
    ? urgentColor
    : (variant === "paused" ? Qt.darker(color, 1.35) : accentColor)

  width: iconSize
  height: iconSize
  implicitWidth: iconSize
  implicitHeight: iconSize

  readonly property real s: iconSize / 32.0

  Shape {
    anchors.fill: parent
    antialiasing: true
    layer.enabled: true
    layer.samples: 4

    // Roof pinnacle
    ShapePath {
      strokeWidth: 0
      strokeColor: "transparent"
      fillColor: root.color
      startX: 15.15 * root.s; startY: 1.5 * root.s
      PathLine { x: 16.85 * root.s; y: 1.5 * root.s }
      PathLine { x: 16.85 * root.s; y: 3.4 * root.s }
      PathLine { x: 15.15 * root.s; y: 3.4 * root.s }
      PathLine { x: 15.15 * root.s; y: 1.5 * root.s }
    }

    // Sloped watchtower roof
    ShapePath {
      strokeWidth: 0
      strokeColor: "transparent"
      fillColor: root.color
      startX: 16.0 * root.s; startY: 2.9 * root.s
      PathLine { x: 7.2 * root.s; y: 6.8 * root.s }
      PathLine { x: 7.2 * root.s; y: 8.2 * root.s }
      PathLine { x: 24.8 * root.s; y: 8.2 * root.s }
      PathLine { x: 24.8 * root.s; y: 6.8 * root.s }
      PathLine { x: 16.0 * root.s; y: 2.9 * root.s }
    }

    // Left cab pillar
    ShapePath {
      strokeWidth: 0
      strokeColor: "transparent"
      fillColor: root.color
      startX: 9.0 * root.s; startY: 8.0 * root.s
      PathLine { x: 11.0 * root.s; y: 8.0 * root.s }
      PathLine { x: 11.0 * root.s; y: 13.4 * root.s }
      PathLine { x: 9.0 * root.s; y: 13.4 * root.s }
      PathLine { x: 9.0 * root.s; y: 8.0 * root.s }
    }

    // Right cab pillar
    ShapePath {
      strokeWidth: 0
      strokeColor: "transparent"
      fillColor: root.color
      startX: 21.0 * root.s; startY: 8.0 * root.s
      PathLine { x: 23.0 * root.s; y: 8.0 * root.s }
      PathLine { x: 23.0 * root.s; y: 13.4 * root.s }
      PathLine { x: 21.0 * root.s; y: 13.4 * root.s }
      PathLine { x: 21.0 * root.s; y: 8.0 * root.s }
    }

    // Center beacon window (theme accent, or urgent on error/conflict)
    ShapePath {
      strokeWidth: 0
      strokeColor: "transparent"
      fillColor: root.beaconColor
      startX: 13.9 * root.s; startY: 9.6 * root.s
      PathLine { x: 18.1 * root.s; y: 9.6 * root.s }
      PathLine { x: 18.1 * root.s; y: 13.5 * root.s }
      PathLine { x: 13.9 * root.s; y: 13.5 * root.s }
      PathLine { x: 13.9 * root.s; y: 9.6 * root.s }
    }

    // Observation deck platform
    ShapePath {
      strokeWidth: 0
      strokeColor: "transparent"
      fillColor: root.color
      startX: 7.0 * root.s; startY: 13.3 * root.s
      PathLine { x: 25.0 * root.s; y: 13.3 * root.s }
      PathLine { x: 25.0 * root.s; y: 15.9 * root.s }
      PathLine { x: 7.0 * root.s; y: 15.9 * root.s }
      PathLine { x: 7.0 * root.s; y: 13.3 * root.s }
    }

    // Left tapered leg
    ShapePath {
      strokeWidth: 0
      strokeColor: "transparent"
      fillColor: root.color
      startX: 10.2 * root.s; startY: 15.9 * root.s
      PathLine { x: 12.4 * root.s; y: 15.9 * root.s }
      PathLine { x: 8.7 * root.s; y: 30.5 * root.s }
      PathLine { x: 6.4 * root.s; y: 30.5 * root.s }
      PathLine { x: 10.2 * root.s; y: 15.9 * root.s }
    }

    // Right tapered leg
    ShapePath {
      strokeWidth: 0
      strokeColor: "transparent"
      fillColor: root.color
      startX: 19.6 * root.s; startY: 15.9 * root.s
      PathLine { x: 21.8 * root.s; y: 15.9 * root.s }
      PathLine { x: 25.6 * root.s; y: 30.5 * root.s }
      PathLine { x: 23.3 * root.s; y: 30.5 * root.s }
      PathLine { x: 19.6 * root.s; y: 15.9 * root.s }
    }

    // Upper-left to mid-right truss strut
    ShapePath {
      strokeColor: root.color
      strokeWidth: Math.max(1.0, 1.05 * root.s)
      fillColor: "transparent"
      capStyle: ShapePath.FlatCap
      startX: 11.2 * root.s; startY: 16.5 * root.s
      PathLine { x: 22.4 * root.s; y: 22.8 * root.s }
    }

    // Upper-right to mid-left truss strut
    ShapePath {
      strokeColor: root.color
      strokeWidth: Math.max(1.0, 1.05 * root.s)
      fillColor: "transparent"
      capStyle: ShapePath.FlatCap
      startX: 20.8 * root.s; startY: 16.5 * root.s
      PathLine { x: 9.6 * root.s; y: 22.8 * root.s }
    }

    // Mid-left to lower-right truss strut
    ShapePath {
      strokeColor: root.color
      strokeWidth: Math.max(1.0, 1.05 * root.s)
      fillColor: "transparent"
      capStyle: ShapePath.FlatCap
      startX: 9.6 * root.s; startY: 22.8 * root.s
      PathLine { x: 24.0 * root.s; y: 29.2 * root.s }
    }

    // Mid-right to lower-left truss strut
    ShapePath {
      strokeColor: root.color
      strokeWidth: Math.max(1.0, 1.05 * root.s)
      fillColor: "transparent"
      capStyle: ShapePath.FlatCap
      startX: 22.4 * root.s; startY: 22.8 * root.s
      PathLine { x: 8.0 * root.s; y: 29.2 * root.s }
    }
  }
}

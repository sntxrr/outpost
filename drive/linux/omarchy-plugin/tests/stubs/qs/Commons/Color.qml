pragma Singleton
import QtQuick

QtObject {
  component BarPalette: QtObject {
    property color background: "#101315"
    property color text: "#cacccc"
    property color active: "#a55555"
  }
  component SurfacePalette: QtObject {
    property color background: "#101315"
    property color text: "#cacccc"
    property color border: "#cacccc"
  }

  property color foreground: "#cacccc"
  property color background: "#101315"
  property color accent: "#cacccc"
  property color urgent: "#a55555"
  property color warning: "#c4a35a"
  property color muted: "#707880"
  readonly property BarPalette bar: BarPalette {}
  readonly property SurfacePalette popups: SurfacePalette {}
  readonly property SurfacePalette tooltip: SurfacePalette {}
}

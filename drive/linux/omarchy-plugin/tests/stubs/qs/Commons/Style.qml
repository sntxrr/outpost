pragma Singleton
import QtQuick

QtObject {
  component FontTokens: QtObject {
    property string family: "sans-serif"
    property real display: 24
    property real title: 15
    property real subtitle: 13
    property real heading: 14
    property real body: 12
    property real bodySmall: 11
    property real caption: 10
    property real icon: 14
  }
  component SpacingTokens: QtObject {
    property int xs: 2
    property int sm: 4
    property int md: 8
    property int lg: 12
    property int popupPadding: 14
    property int labelGap: 6
    property int rowPaddingX: 10
    property int controlPaddingX: 8
    property int controlPaddingY: 4
    property int inputPaddingY: 4
    property int controlHeight: 30
  }
  component BarTokens: QtObject {
    property int sizeHorizontal: 32
    property real iconSlot: 28
    property real iconCanvas: 20
    property real iconSize: 16
    property real iconFont: 14
  }

  property bool reduceMotion: false
  property real cornerRadius: 4
  property int gapsOut: 8
  property var easeOut: [0.22, 1.0, 0.36, 1.0, 1.0, 1.0]
  readonly property FontTokens font: FontTokens {}
  readonly property SpacingTokens spacing: SpacingTokens {}
  readonly property BarTokens bar: BarTokens {}
  function duration(ms: real): real { return reduceMotion ? 0 : ms }
  function space(px: real): real { return px }
  function normalFillFor(fg: color, accent: color): color { return Qt.rgba(fg.r, fg.g, fg.b, 0.04) }
  function hoverFillFor(fg: color, accent: color): color { return Qt.rgba(fg.r, fg.g, fg.b, 0.08) }
  function selectedFillFor(fg: color, accent: color): color { return Qt.rgba(accent.r, accent.g, accent.b, 0.18) }
  function focusFillFor(fg: color, accent: color): color { return Qt.rgba(accent.r, accent.g, accent.b, 0.12) }
}

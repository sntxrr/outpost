import QtQuick
import qs.Commons as Commons

Rectangle {
  property string text: ""
  property string iconText: ""
  property string tooltipText: ""
  property bool selected: false
  property bool active: false
  property bool hasCursor: false
  property bool focusable: false
  property bool bordered: false
  property color foreground: Commons.Color.foreground
  property color background: "transparent"
  property color accent: Commons.Color.accent
  property string fontFamily: "sans-serif"
  property real fontSize: 12
  signal clicked()
  signal hovered(bool isHovered)
}

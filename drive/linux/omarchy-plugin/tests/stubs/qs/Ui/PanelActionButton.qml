import QtQuick
import qs.Commons as Commons

Item {
  property string iconText: ""
  property string iconSource: ""
  property string tooltipText: ""
  property color foreground: Commons.Color.foreground
  property color hoverColor: foreground
  property string fontFamily: "sans-serif"
  property real fontSize: 14
  property real size: 22
  property bool focusable: false
  property bool hasCursor: false
  property bool bordered: false
  property bool outlined: false
  signal clicked()
  signal hovered(bool isHovered)
}

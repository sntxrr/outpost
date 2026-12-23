import QtQuick
import qs.Commons as Commons

Item {
  property bool checked: false
  property bool busy: false
  property bool interactive: true
  property bool hasCursor: false
  property bool containsMouse: false
  property color foreground: Commons.Color.foreground
  property color accent: Commons.Color.accent
  signal toggled()
  signal hovered(bool isHovered)
}

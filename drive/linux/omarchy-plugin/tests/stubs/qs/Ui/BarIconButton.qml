import QtQuick

Item {
  property var bar: null
  property Component iconComponent: null
  property string text: ""
  property string labelText: ""
  property string tooltipText: ""
  property bool active: false
  property real iconSize: 16
  signal pressed(int mouseButton)
}

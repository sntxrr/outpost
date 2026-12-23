import QtQuick
import qs.Commons as Commons

Item {
  property Component iconComponent: null
  property Component trailingControl: null
  property string title: ""
  property string meta: ""
  property string detail: ""
  property color foreground: Commons.Color.foreground
  property string fontFamily: "sans-serif"
  property real iconSize: 24
  property real iconOpacity: 1.0
  property real metaOpacity: 1.0
}

import QtQuick
import QtQuick.Controls as Controls
import qs.Commons as Commons

Controls.TextField {
  property color foreground: Commons.Color.foreground
  property color accent: Commons.Color.accent
  property bool password: false
  property bool revealed: false
  property bool hasCursor: false
}

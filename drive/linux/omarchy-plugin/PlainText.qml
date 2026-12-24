import QtQuick
import qs.Commons
import qs.Commons as Commons

// Local Text wrapper enforcing Text.PlainText on every plugin text element so
// untrusted filenames, labels, or device names can never be parsed as HTML.
Text {
  textFormat: Text.PlainText
  color: Commons.Color.popups.text
  font.family: Style.font.family
  font.pixelSize: Style.font.body
}

import QtQuick

Item {
  required property Item anchorItem
  required property var bar
  property var owner: null
  property bool open: false
  property bool yielding: false
  property var focusTarget: null
  property Component content: null
  property var loadedContent: null
  property real loadedContentHeight: 200
  property int contentWidth: 380
  property int contentHeight: 400
  function fittedContentWidth(w: real): int { return Math.round(w) }
  function fittedContentHeight(h: real, maxH: real): int { return Math.round(h) }
  function close(): void { open = false }
}

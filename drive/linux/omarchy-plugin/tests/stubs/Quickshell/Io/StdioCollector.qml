import QtQuick

// Matches real Quickshell StdioCollector: `text` is read-only.
// Tests can populate `_text` to simulate process output.
QtObject {
  property bool waitForEnd: true
  property string _text: ""
  readonly property string text: _text
  signal streamFinished()
}

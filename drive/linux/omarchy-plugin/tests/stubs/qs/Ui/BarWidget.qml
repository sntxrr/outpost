import QtQuick

Item {
  property QtObject bar: null
  property string moduleName: ""
  property var settings: ({})
  property string fixedEdge: "center"
  property bool inTraySection: false
  property bool underFullscreen: false
  readonly property bool vertical: false
  readonly property int barSize: 32
  function broadcast(method: string): void {}
  function setting(name: string, fallback: var): var { return fallback }
}

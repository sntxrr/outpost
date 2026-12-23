import QtQuick
import qs.Commons as Commons

Item {
  property var bar: null
  property string moduleName: ""
  property var settings: ({})
  property string ipcTarget: ""
  property bool manageIpc: true
  property bool opened: false
  readonly property color barForeground: bar ? bar.barForeground : Commons.Color.foreground
  function open(): void { opened = true }
  function close(): void { opened = false }
  function toggle(): void { opened = !opened }
  function switchPanel(direction: int): bool { return false }
  function setting(name: string, fallback: var): var {
    var value = settings ? settings[name] : undefined
    return value === undefined || value === null ? fallback : value
  }
}

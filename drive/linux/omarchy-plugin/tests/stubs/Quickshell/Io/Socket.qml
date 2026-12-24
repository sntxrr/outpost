import QtQuick

QtObject {
  property string path: ""
  property bool connected: false
  property QtObject parser: null
  property var _writes: []
  signal error(int error)
  function write(data: string): void {
    _writes = _writes.concat([data])
  }
  function flush(): void {}
  function simulateReceiveLine(line: string): void {
    if (parser && typeof parser.read === "function") parser.read(line)
  }
}

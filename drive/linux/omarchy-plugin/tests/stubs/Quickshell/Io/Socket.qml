import QtQuick

QtObject {
  property string path: ""
  property bool connected: false
  property QtObject parser: null
  signal error(int error)
  function write(data: string): void {}
  function flush(): void {}
}

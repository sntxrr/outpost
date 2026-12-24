import QtQuick

QtObject {
  property var command: []
  property bool running: false
  property bool stdinEnabled: false
  property QtObject stdout: null
  property QtObject stderr: null
  property var _written: []
  signal exited(int exitCode, int exitStatus)
  function write(data: string): void {
    _written = _written.concat([data])
  }
  // Test helpers
  function simulateFinish(exitCode: int, outText: string, errText: string): void {
    if (stdout && stdout._text !== undefined) stdout._text = outText
    if (stderr && stderr._text !== undefined) stderr._text = errText
    running = false
    exited(exitCode, 0)
  }
  function simulateStartFailure(): void {
    // Matches Quickshell src/io/process.cpp: missing binary emits only runningChanged, never exited.
    running = false
  }
}

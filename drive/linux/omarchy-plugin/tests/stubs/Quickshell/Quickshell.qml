pragma Singleton
import QtQuick

QtObject {
  property var _env: ({})
  property var _detachedCalls: []
  function env(name: string): string {
    return _env && _env[name] !== undefined ? String(_env[name]) : ""
  }
  function execDetached(command: var): void {
    _detachedCalls = _detachedCalls.concat([command])
  }
  function _resetForTest(): void {
    _env = ({})
    _detachedCalls = []
  }
}

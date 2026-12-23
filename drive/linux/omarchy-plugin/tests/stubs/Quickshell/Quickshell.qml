pragma Singleton
import QtQuick

QtObject {
  function env(name: string): string { return "" }
  function execDetached(command: var): void {}
}

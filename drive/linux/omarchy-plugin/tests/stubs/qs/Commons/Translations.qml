import QtQuick

QtObject {
  property var directory: ""
  readonly property string language: "en"
  function t(key: string, fallback: var): string { return fallback !== undefined ? String(fallback) : key }
  function tn(key: string, count: real, fallback: var): string { return fallback !== undefined ? String(fallback) : key }
}

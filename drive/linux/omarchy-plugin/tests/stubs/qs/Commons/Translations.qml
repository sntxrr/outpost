import QtQuick

QtObject {
  id: root
  property var directory: ""
  readonly property string language: "en"
  property var _catalog: ({})

  function _loadCatalog() {
    var dir = String(directory || "")
    if (!dir) return
    var url = dir.replace(/\/+$/, "") + "/en.json"
    var xhr = new XMLHttpRequest()
    xhr.open("GET", url, false)
    try {
      xhr.send()
      if (xhr.responseText) {
        var parsed = JSON.parse(xhr.responseText)
        if (parsed && typeof parsed === "object") _catalog = parsed
      }
    } catch (e) {}
  }

  onDirectoryChanged: _loadCatalog()
  Component.onCompleted: _loadCatalog()

  function t(key: string, fallback: var): string {
    var val = _catalog[key]
    if (typeof val === "string" && val.length > 0) return val
    if (val && typeof val === "object" && typeof val.other === "string") return val.other
    return fallback !== undefined ? String(fallback) : key
  }

  function tn(key: string, count: real, fallback: var): string {
    var val = _catalog[key]
    if (val && typeof val === "object") {
      var pick = Number(count) === 1 ? val.one : val.other
      if (typeof pick === "string" && pick.length > 0) return pick
    }
    if (typeof val === "string" && val.length > 0) return val
    return fallback !== undefined ? String(fallback) : key
  }
}

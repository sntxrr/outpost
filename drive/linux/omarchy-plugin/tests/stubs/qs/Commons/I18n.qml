pragma Singleton
import QtQuick

QtObject {
  property string language: "en"
  property string formatLocale: "en_US"
  property bool rightToLeft: false
  function formatNumber(value: var, decimals: var): string {
    var n = Number(value)
    if (!isFinite(n)) return String(value)
    return decimals === undefined ? String(n) : n.toFixed(Number(decimals))
  }
}

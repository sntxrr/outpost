pragma Singleton
import QtQuick

QtObject {
  function none(): var { return ({}) }
  function controlSpec(state: string, fg: color, accent: color): var { return ({ state: state }) }
  function surfaceSpec(surface: string, role: string, fallback: color, width: real): var { return ({ surface: surface }) }
}

import ExpoModulesCore
import UIKit

public final class OutpostAppIconModule: Module {
  public func definition() -> ModuleDefinition {
    Name("OutpostAppIcon")

    AsyncFunction("getAppIcon") { (promise: Promise) in
      DispatchQueue.main.async {
        promise.resolve(UIApplication.shared.alternateIconName)
      }
    }

    AsyncFunction("setAppIcon") { (iconName: String?, promise: Promise) in
      DispatchQueue.main.async {
        let app = UIApplication.shared
        guard app.supportsAlternateIcons else {
          promise.resolve(false)
          return
        }
        let normalized = iconName?.trimmingCharacters(in: .whitespacesAndNewlines)
        let target: String? = (normalized?.isEmpty == false) ? normalized : nil
        if app.alternateIconName == target {
          promise.resolve(true)
          return
        }
        guard app.applicationState == .active else {
          promise.resolve(false)
          return
        }
        app.setAlternateIconName(target) { error in
          if let error {
            promise.reject("SET_APP_ICON_FAILED", error.localizedDescription)
          } else {
            promise.resolve(true)
          }
        }
      }
    }
  }
}

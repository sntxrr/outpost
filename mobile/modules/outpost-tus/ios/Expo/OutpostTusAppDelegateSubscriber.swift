import ExpoModulesCore
import UIKit

/// Reconnects the module's background `URLSession`s at launch and hands iOS's
/// background-events completion handler to the session that owns it.
public final class OutpostTusAppDelegateSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    DispatchQueue.global(qos: .utility).async {
      OutpostTransferManager.shared.bootstrap()
    }
    return true
  }

  public func application(
    _ application: UIApplication,
    handleEventsForBackgroundURLSession identifier: String,
    completionHandler: @escaping () -> Void
  ) {
    if !OutpostTransferManager.shared.handleBackgroundEvents(identifier: identifier, completionHandler: completionHandler) {
      // Another module's session (e.g. expo-file-system): release our share now.
      completionHandler()
    }
  }
}

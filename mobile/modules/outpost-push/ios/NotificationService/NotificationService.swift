import Foundation
import UserNotifications

#if canImport(OutpostPushCore)
import OutpostPushCore
#elseif canImport(OutpostPush)
import OutpostPush
#endif

/// Pure-Swift iOS Notification Service Extension (`OutpostNotificationService` /
/// `OutpostDevNotificationService`) that hydrates zero-content APNs alerts
/// directly against the User's Outpost Instance via `OutpostAuthStore/Core`
/// without ever booting React Native or Hermes (<24 MB RAM budget, tight 6s
/// refresh + 8s hydration timeouts).
///
/// Copied automatically into the NSE Xcode target by
/// `mobile/plugins/with-outpost-identity.js` (`NSExtensionPrincipalClass =
/// $(PRODUCT_MODULE_NAME).NotificationService`).
public final class NotificationService: UNNotificationServiceExtension {
  /// Compile-time notification filtering flag set by `with-outpost-identity.js`
  /// when `OUTPOST_ENABLE_IOS_NOTIFICATION_FILTERING=1` is enabled for a build
  /// with Apple's approved `com.apple.developer.usernotifications.filtering`
  /// entitlement. Evaluated here inside the NSE target so it stays accurate even
  /// when `OutpostPush/Core` is compiled as a separate CocoaPod.
  private static var isNotificationFilteringEnabled: Bool {
    #if OUTPOST_NOTIFICATION_FILTERING || OUTPOST_ENABLE_IOS_NOTIFICATION_FILTERING
    return true
    #else
    return false
    #endif
  }

  /// Reused across notifications handled within the same extension process so
  /// ephemeral `URLSession`s are never leaked under the 24 MB NSE memory cap.
  private static let sharedHydrator = PushNotificationHydrator.fromBundle(
    .main,
    filteringEnabled: isNotificationFilteringEnabled
  )

  private let sessionLock = NSLock()
  private var activeSession: HydrationSession?

  public override func didReceive(
    _ request: UNNotificationRequest,
    withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
  ) {
    let baseContent = (request.content.mutableCopy() as? UNMutableNotificationContent)
      ?? UNMutableNotificationContent()
    let userInfo = request.content.userInfo

    let session = Self.sharedHydrator.startHydration(userInfo: userInfo) { [weak self] outcome in
      self?.clearSession()
      switch outcome {
      case .dropSilently:
        // Requires com.apple.developer.usernotifications.filtering entitlement
        // (compiled in only when OUTPOST_ENABLE_IOS_NOTIFICATION_FILTERING=1).
        contentHandler(UNNotificationContent())
      case .deliver(let hydrated):
        let mutable = (baseContent.mutableCopy() as? UNMutableNotificationContent)
          ?? UNMutableNotificationContent()
        mutable.title = hydrated.title
        mutable.body = hydrated.body
        mutable.threadIdentifier = hydrated.threadIdentifier
        mutable.userInfo = hydrated.userInfo
        contentHandler(mutable)
      }
    }

    sessionLock.lock()
    activeSession = session
    sessionLock.unlock()
  }

  public override func serviceExtensionTimeWillExpire() {
    sessionLock.lock()
    let session = activeSession
    activeSession = nil
    sessionLock.unlock()
    session?.expire()
  }

  private func clearSession() {
    sessionLock.lock()
    activeSession = nil
    sessionLock.unlock()
  }
}

public typealias OutpostNotificationService = NotificationService

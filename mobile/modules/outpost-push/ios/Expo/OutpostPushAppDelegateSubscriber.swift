import ExpoModulesCore
import Foundation
import UIKit
import UserNotifications

#if canImport(OutpostPushCore)
import OutpostPushCore
#endif
#if canImport(OutpostAuthStoreCore)
import OutpostAuthStoreCore
#elseif canImport(OutpostAuthStore)
import OutpostAuthStore
#endif

private final class FinishOnceFlag: @unchecked Sendable {
  private let lock = NSLock()
  private var finished = false

  func tryMarkFinished() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    if finished {
      return false
    }
    finished = true
    return true
  }
}

/// Main-app AppDelegate subscriber registered in `expo-module.config.json`:
/// - Registers for APNs device tokens and caches token + `aps-environment`.
/// - Handles silent background pushes (`op: "challenge"` and `op: "sweep"`)
///   within a bounded 25-second cooperative cancellation budget.
/// - Wakes Outpost's headless JS background mail sync runner on visible
///   new-mail `op: "notify"` APNs payloads carrying `"content-available": 1`
///   (distinct from `ADR-0026`'s 20-minute `sweep` cooldown, honoring the 3s
///   auth-refresh lock in JS, and never opening SQLite in native code or the
///   Notification Service Extension per `ADR-0036`).
/// - Installs a `UNUserNotificationCenterDelegate` (preserving and chaining any
///   existing delegate such as `expo-notifications`) to suppress redundant OS
///   banners for remote Outpost pushes when JS is listening for
///   `onForegroundPushAlert`, and capture cold-launch + warm remote taps
///   (`onNotificationTap`) without interfering with local reminders.
public final class OutpostPushAppDelegateSubscriber: ExpoAppDelegateSubscriber, UNUserNotificationCenterDelegate {
  private static let silentPushBudgetSeconds: TimeInterval = 25
  private static let backgroundTasksExpiredNotification = Notification.Name(
    "com.tumbleweedlabs.outpost.backgroundrefresh.onTasksExpired"
  )

  private let core = OutpostPushCore.shared
  private let silentQueue = DispatchQueue(
    label: "com.tumbleweedlabs.outpost.push.silent-handler",
    qos: .userInitiated,
    attributes: .concurrent
  )
  private lazy var newMailWakeQueue = PushNewMailWakeQueue(
    queue: silentQueue,
    execute: { request, done in
      guard let taskService = OutpostPushTaskServiceHelper.sharedTaskService() else {
        done(.noData)
        return
      }
      taskService.runTasks(
        with: EXTaskLaunchReasonBackgroundFetch,
        userInfo: request.toTaskUserInfo(platform: "ios")
      ) { fetchResult in
        let mapped = PushNewMailWakeFetchResult(rawValue: Int(fetchResult.rawValue)) ?? .noData
        done(mapped)
      }
    }
  )
  private weak var chainedNotificationDelegate: UNUserNotificationCenterDelegate?

  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    installNotificationCenterDelegate()

    if let remoteUserInfo = launchOptions?[.remoteNotification] as? [AnyHashable: Any] {
      core.eventRouter.recordLaunchRemoteNotification(userInfo: remoteUserInfo)
    }

    // Requesting the APNs device token does not prompt the user for permission;
    // it ensures `getPushTokenInfo()` has the current token ready once authorized.
    DispatchQueue.main.async {
      application.registerForRemoteNotifications()
    }
    return true
  }

  public func application(
    _ application: UIApplication,
    didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
  ) {
    core.eventRouter.updateApnsToken(deviceToken)
  }

  public func application(
    _ application: UIApplication,
    didFailToRegisterForRemoteNotificationsWithError error: Error
  ) {
    core.eventRouter.recordApnsRegistrationError(error)
  }

  public func application(
    _ application: UIApplication,
    didReceiveRemoteNotification userInfo: [AnyHashable: Any],
    fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
  ) {
    let route = core.routeRemoteNotification(userInfo: userInfo)
    switch route {
    case .ignored:
      completionHandler(.noData)
      return

    case .newMailSyncWake(let wakeRequest):
      handleNewMailSyncWake(wakeRequest, completionHandler: completionHandler)
      return

    case .silentChallenge, .silentSweep:
      break
    }

    let cancelToken = RefreshCancelToken()
    let finishFlag = FinishOnceFlag()
    let finishOnce: @Sendable (UIBackgroundFetchResult) -> Void = { result in
      guard finishFlag.tryMarkFinished() else {
        return
      }
      DispatchQueue.main.async {
        completionHandler(result)
      }
    }

    let deadlineItem = DispatchWorkItem {
      cancelToken.cancel()
      finishOnce(.failed)
    }
    silentQueue.asyncAfter(
      deadline: .now() + Self.silentPushBudgetSeconds,
      execute: deadlineItem
    )

    silentQueue.async { [core] in
      let outcome = core.handleSilentRemoteNotification(
        userInfo: userInfo,
        cancelToken: cancelToken
      )
      deadlineItem.cancel()

      let fetchResult: UIBackgroundFetchResult
      switch outcome {
      case .ignored:
        fetchResult = .noData
      case .challenge(let challengeOutcome):
        switch challengeOutcome {
        case .verified:
          fetchResult = .newData
        case .bufferedAwaitingPendingContext, .ignoredInvalidPayload, .rejectedInstanceMismatch, .unauthenticated:
          fetchResult = .noData
        case .failed:
          fetchResult = .failed
        }
      case .sweep(let sweepResult):
        switch sweepResult.status {
        case .ok:
          fetchResult = (sweepResult.removedCount > 0 || sweepResult.badge != nil) ? .newData : .noData
        case .unavailable, .unauthenticated:
          fetchResult = .noData
        case .error:
          fetchResult = .failed
        }
      }
      finishOnce(fetchResult)
    }
  }

  private func handleNewMailSyncWake(
    _ wakeRequest: PushNewMailWakeRequest,
    completionHandler: @escaping (UIBackgroundFetchResult) -> Void
  ) {
    newMailWakeQueue.enqueue(
      request: wakeRequest,
      budgetSeconds: Self.silentPushBudgetSeconds,
      onExpire: { expiredRequest in
        NotificationCenter.default.post(
          name: Self.backgroundTasksExpiredNotification,
          object: nil,
          userInfo: [
            "trigger": PushNewMailWakeRequest.taskTrigger,
            "reference": expiredRequest.reference,
          ]
        )
      },
      completion: { result in
        let fetchResult = UIBackgroundFetchResult(rawValue: UInt(result.rawValue)) ?? .noData
        DispatchQueue.main.async {
          completionHandler(fetchResult)
        }
      }
    )
  }

  // MARK: - UNUserNotificationCenterDelegate

  public func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    let content = notification.request.content
    let userInfo = content.userInfo

    if PushEventRouter.isOutpostRemotePush(userInfo: userInfo) {
      // Suppress the OS banner only when JS is actively listening for
      // `onForegroundPushAlert`; otherwise let iOS show it normally so alerts
      // arriving during startup or before JS attaches are never silently lost.
      let deliveredToJS = core.eventRouter.handleForegroundNotification(
        title: content.title,
        body: content.body,
        userInfo: userInfo
      )
      completionHandler(deliveredToJS ? [] : [.banner, .list, .sound, .badge])
      return
    }

    if let chained = chainedNotificationDelegate,
       chained.responds(to: #selector(UNUserNotificationCenterDelegate.userNotificationCenter(_:willPresent:withCompletionHandler:))) {
      chained.userNotificationCenter?(center, willPresent: notification, withCompletionHandler: completionHandler)
      return
    }
    completionHandler([.banner, .list, .sound, .badge])
  }

  public func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void
  ) {
    let request = response.notification.request
    let content = request.content
    let userInfo = content.userInfo

    if response.actionIdentifier != UNNotificationDismissActionIdentifier,
       PushEventRouter.isOutpostRemotePush(userInfo: userInfo) {
      core.eventRouter.handleNotificationTap(
        notificationId: request.identifier,
        title: content.title,
        body: content.body,
        userInfo: userInfo
      )
      completionHandler()
      return
    }

    if let chained = chainedNotificationDelegate,
       chained.responds(to: #selector(UNUserNotificationCenterDelegate.userNotificationCenter(_:didReceive:withCompletionHandler:))) {
      chained.userNotificationCenter?(center, didReceive: response, withCompletionHandler: completionHandler)
      return
    }
    completionHandler()
  }

  private func installNotificationCenterDelegate() {
    let center = UNUserNotificationCenter.current()
    if let existing = center.delegate, existing !== self {
      chainedNotificationDelegate = existing
    }
    center.delegate = self
  }
}

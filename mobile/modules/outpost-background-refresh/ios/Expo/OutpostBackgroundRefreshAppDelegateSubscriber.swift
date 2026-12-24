import BackgroundTasks
import ExpoModulesCore
import Foundation
import UIKit

#if canImport(OutpostBackgroundRefreshCore)
import OutpostBackgroundRefreshCore
#endif

/// Registers both daytime battery `BGAppRefreshTask` and overnight/charging
/// `BGProcessingTask` handlers during iOS launch, routing every wakeup through
/// `EXTaskService` into Outpost's headless JS runner (`ADR-0036`).
public final class OutpostBackgroundRefreshAppDelegateSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    guard OutpostBackgroundRefreshRuntime.supportsBackgroundTasks else {
      return true
    }

    // Cancel any legacy expo-background-task request left behind from earlier app versions.
    BGTaskScheduler.shared.cancel(
      taskRequestWithIdentifier: "com.expo.modules.backgroundtask.processing"
    )

    BGTaskScheduler.shared.register(
      forTaskWithIdentifier: OutpostBackgroundRefreshConstants.appRefreshTaskIdentifier,
      using: nil
    ) { [weak self] task in
      self?.handleBackgroundTask(
        task,
        kind: .appRefresh,
        launchReason: EXTaskLaunchReasonBackgroundFetch
      )
    }

    BGTaskScheduler.shared.register(
      forTaskWithIdentifier: OutpostBackgroundRefreshConstants.processingTaskIdentifier,
      using: nil
    ) { [weak self] task in
      self?.handleBackgroundTask(
        task,
        kind: .processing,
        launchReason: EXTaskLaunchReasonBackgroundTask
      )
    }

    OutpostBackgroundRefreshRuntime.shared.setHandlersRegistered()
    Task {
      _ = await OutpostBackgroundRefreshRuntime.shared.markHandlersRegistered()
    }
    return true
  }

  private func handleBackgroundTask(
    _ task: BGTask,
    kind: OutpostBackgroundTaskKind,
    launchReason: EXTaskLaunchReason
  ) {
    let lifecycle = OutpostBackgroundTaskLifecycle(
      kind: kind,
      coordinator: OutpostBackgroundRefreshRuntime.shared,
      setTaskCompleted: { success in
        task.setTaskCompleted(success: success)
      }
    )

    task.expirationHandler = {
      NotificationCenter.default.post(
        name: OutpostBackgroundRefreshModule.onTasksExpiredNotification,
        object: nil,
        userInfo: ["trigger": kind.rawValue]
      )
      lifecycle.complete(success: false)
    }

    guard let taskService = OutpostBackgroundRefreshTaskServiceHelper.sharedTaskService() else {
      lifecycle.complete(success: false)
      return
    }

    let userInfo: [AnyHashable: Any] = [
      "trigger": kind.rawValue,
      "platform": "ios",
    ]
    taskService.runTasks(with: launchReason, userInfo: userInfo) { fetchResult in
      lifecycle.complete(success: fetchResult != .failed)
    }
  }
}

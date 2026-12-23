import ExpoModulesCore
import Foundation
import UIKit

#if canImport(OutpostBackgroundRefreshCore)
import OutpostBackgroundRefreshCore
#endif

/// `expo-task-manager` consumer bridging both iOS `BGAppRefreshTask`
/// (`EXTaskLaunchReasonBackgroundFetch`) and `BGProcessingTask`
/// (`EXTaskLaunchReasonBackgroundTask`) into Outpost's single headless JS runner.
@objc(OutpostBackgroundRefreshConsumer)
public final class OutpostBackgroundRefreshConsumer: NSObject, EXTaskConsumerInterface {
  public var task: EXTaskInterface?

  public static func taskConsumerVersion() -> UInt {
    return 1
  }

  public static func supportsLaunchReason(_ launchReason: EXTaskLaunchReason) -> Bool {
    return launchReason == EXTaskLaunchReasonBackgroundFetch
      || launchReason == EXTaskLaunchReasonBackgroundTask
  }

  public func taskType() -> String {
    return "outpost-background-refresh"
  }

  public func normalizeTaskResult(_ result: Any?) -> UInt {
    guard let code = result as? Int else {
      return UIBackgroundFetchResult.noData.rawValue
    }
    switch code {
    case 1:
      return UIBackgroundFetchResult.newData.rawValue
    case 2:
      return UIBackgroundFetchResult.failed.rawValue
    default:
      return UIBackgroundFetchResult.noData.rawValue
    }
  }

  public func didBecomeReadyToExecute(withData data: [AnyHashable: Any]?) {
    EXUtilities.performSynchronously {
      self.task?.execute(withData: data, withError: nil)
    }
  }

  public func didRegisterTask(_ task: EXTaskInterface) {
    self.task = task
    applyOptions(task.options ?? [:], taskName: task.name)
  }

  public func setOptions(_ options: [AnyHashable: Any]) {
    guard let taskName = task?.name else {
      return
    }
    applyOptions(options, taskName: taskName)
  }

  private func applyOptions(_ options: [AnyHashable: Any], taskName: String) {
    guard OutpostBackgroundRefreshRuntime.supportsBackgroundTasks else {
      return
    }
    let appRefreshMinutes = (options["minimumInterval"] as? NSNumber)?.intValue
      ?? OutpostBackgroundRefreshConstants.defaultAppRefreshIntervalMinutes
    let processingMinutes = (options["processingInterval"] as? NSNumber)?.intValue
      ?? OutpostBackgroundRefreshConstants.defaultProcessingIntervalMinutes
    let requiresExternalPower = (options["processingRequiresExternalPower"] as? NSNumber)?.boolValue
      ?? true

    let config = OutpostBackgroundRefreshConfig(
      appRefreshIntervalMinutes: appRefreshMinutes,
      processingIntervalMinutes: processingMinutes,
      processingRequiresExternalPower: requiresExternalPower
    )
    let replaceExisting = OutpostBackgroundRefreshRuntime.shared.recordTaskRegistration(
      name: taskName,
      config: config
    )
    Task {
      _ = await OutpostBackgroundRefreshRuntime.shared.reconcilePendingTasks(
        replaceExisting: replaceExisting
      )
    }
  }

  public func didUnregister() {
    let taskName = task?.name
    self.task = nil
    guard OutpostBackgroundRefreshRuntime.supportsBackgroundTasks, let taskName else {
      return
    }
    OutpostBackgroundRefreshRuntime.shared.didUnregisterTask(name: taskName)
  }
}

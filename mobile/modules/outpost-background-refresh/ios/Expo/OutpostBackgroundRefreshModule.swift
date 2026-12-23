import ExpoModulesCore
import Foundation

#if canImport(OutpostBackgroundRefreshCore)
import OutpostBackgroundRefreshCore
#endif

private let onTasksExpiredEventName = "onTasksExpired"

private enum OutpostBackgroundRefreshStatus: Int {
  case restricted = 1
  case available = 2
}

private final class TaskManagerUnavailableException: Exception {
  override var reason: String {
    "Expo TaskManager native module is unavailable."
  }
}

private final class BackgroundRefreshRestrictedException: Exception {
  override var reason: String {
    "Background refresh tasks are unavailable on this device."
  }
}

private final class BackgroundModesNotConfiguredException: Exception {
  override var reason: String {
    "Info.plist UIBackgroundModes must declare both \"fetch\" and \"processing\"."
  }
}

public final class OutpostBackgroundRefreshModule: Module {
  static let onTasksExpiredNotification = Notification.Name(
    "com.tumbleweedlabs.outpost.backgroundrefresh.onTasksExpired"
  )

  private lazy var taskManager: EXTaskManagerInterface? = appContext?.legacyModule(
    implementing: EXTaskManagerInterface.self
  )
  private var expirationObserver: NSObjectProtocol?

  public func definition() -> ModuleDefinition {
    Name("OutpostBackgroundRefresh")

    Events(onTasksExpiredEventName)

    OnStartObserving(onTasksExpiredEventName) { [weak self] in
      guard let self else { return }
      if let existing = self.expirationObserver {
        NotificationCenter.default.removeObserver(existing)
      }
      self.expirationObserver = NotificationCenter.default.addObserver(
        forName: Self.onTasksExpiredNotification,
        object: nil,
        queue: nil
      ) { [weak self] notification in
        let trigger = notification.userInfo?["trigger"] as? String ?? "unknown"
        var body: [String: Any] = ["trigger": trigger]
        if let reference = notification.userInfo?["reference"] as? String, !reference.isEmpty {
          body["reference"] = reference
        }
        self?.sendEvent(onTasksExpiredEventName, body)
      }
    }

    OnStopObserving(onTasksExpiredEventName) { [weak self] in
      if let existing = self?.expirationObserver {
        NotificationCenter.default.removeObserver(existing)
        self?.expirationObserver = nil
      }
    }

    OnDestroy { [weak self] in
      if let existing = self?.expirationObserver {
        NotificationCenter.default.removeObserver(existing)
        self?.expirationObserver = nil
      }
    }

    AsyncFunction("getStatusAsync") { () -> Int in
      guard OutpostBackgroundRefreshRuntime.supportsBackgroundTasks,
            let taskManager = self.taskManager,
            taskManager.hasBackgroundModeEnabled("fetch"),
            taskManager.hasBackgroundModeEnabled("processing")
      else {
        return OutpostBackgroundRefreshStatus.restricted.rawValue
      }
      return OutpostBackgroundRefreshStatus.available.rawValue
    }

    AsyncFunction("registerTaskAsync") { (name: String, options: [String: Any]) in
      guard let taskManager = self.taskManager else {
        throw TaskManagerUnavailableException()
      }
      guard OutpostBackgroundRefreshRuntime.supportsBackgroundTasks else {
        throw BackgroundRefreshRestrictedException()
      }
      guard taskManager.hasBackgroundModeEnabled("fetch"),
            taskManager.hasBackgroundModeEnabled("processing")
      else {
        throw BackgroundModesNotConfiguredException()
      }
      taskManager.registerTask(
        withName: name,
        consumer: OutpostBackgroundRefreshConsumer.self,
        options: options
      )
    }

    AsyncFunction("unregisterTaskAsync") { (name: String) in
      guard let taskManager = self.taskManager else {
        throw TaskManagerUnavailableException()
      }
      guard OutpostBackgroundRefreshRuntime.supportsBackgroundTasks else {
        throw BackgroundRefreshRestrictedException()
      }
      try EXUtilities.catchException {
        taskManager.unregisterTask(
          withName: name,
          consumerClass: OutpostBackgroundRefreshConsumer.self
        )
      }
    }
  }
}

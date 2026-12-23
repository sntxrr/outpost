import BackgroundTasks
import Foundation

#if canImport(OutpostBackgroundRefreshCore)
import OutpostBackgroundRefreshCore
#endif

struct SystemBackgroundTaskScheduler: OutpostBackgroundTaskScheduling {
  func submitAppRefresh(identifier: String, earliestBeginDate: Date) throws {
    let request = BGAppRefreshTaskRequest(identifier: identifier)
    request.earliestBeginDate = earliestBeginDate
    try BGTaskScheduler.shared.submit(request)
  }

  func submitProcessing(
    identifier: String,
    earliestBeginDate: Date,
    requiresNetworkConnectivity: Bool,
    requiresExternalPower: Bool
  ) throws {
    let request = BGProcessingTaskRequest(identifier: identifier)
    request.earliestBeginDate = earliestBeginDate
    request.requiresNetworkConnectivity = requiresNetworkConnectivity
    request.requiresExternalPower = requiresExternalPower
    try BGTaskScheduler.shared.submit(request)
  }

  func cancel(identifier: String) {
    BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: identifier)
  }

  func pendingTaskIdentifiers() async -> Set<String> {
    let requests = await BGTaskScheduler.shared.pendingTaskRequests()
    return Set(requests.map(\.identifier))
  }
}

enum OutpostBackgroundRefreshRuntime {
  static let shared = OutpostBackgroundRefreshCoordinator(
    scheduler: SystemBackgroundTaskScheduler()
  )

  static var supportsBackgroundTasks: Bool {
    #if targetEnvironment(simulator)
    return false
    #else
    return true
    #endif
  }
}

import Foundation

/// Distinguishes short (~30s) daytime battery refreshes (`BGAppRefreshTask`)
/// from heavier overnight/charging backfill (`BGProcessingTask`).
public enum OutpostBackgroundTaskKind: String, CaseIterable, Sendable {
  case appRefresh = "app_refresh"
  case processing = "processing"
}

public enum OutpostBackgroundRefreshConstants {
  /// Short (~30s) daytime battery refresh (`BGAppRefreshTask`).
  public static let appRefreshTaskIdentifier = "com.tumbleweedlabs.outpost.background.refresh"
  /// Heavier overnight/charging backfill (`BGProcessingTask`).
  public static let processingTaskIdentifier = "com.tumbleweedlabs.outpost.background.processing"

  public static let minimumIntervalMinutes = 15
  public static let defaultAppRefreshIntervalMinutes = 15
  public static let defaultProcessingIntervalMinutes = 60
}

public struct OutpostBackgroundRefreshConfig: Equatable, Sendable {
  public let appRefreshIntervalMinutes: Int
  public let processingIntervalMinutes: Int
  public let processingRequiresExternalPower: Bool

  public static let `default` = OutpostBackgroundRefreshConfig(
    appRefreshIntervalMinutes: OutpostBackgroundRefreshConstants.defaultAppRefreshIntervalMinutes,
    processingIntervalMinutes: OutpostBackgroundRefreshConstants.defaultProcessingIntervalMinutes,
    processingRequiresExternalPower: true
  )

  public init(
    appRefreshIntervalMinutes: Int = OutpostBackgroundRefreshConstants.defaultAppRefreshIntervalMinutes,
    processingIntervalMinutes: Int = OutpostBackgroundRefreshConstants.defaultProcessingIntervalMinutes,
    processingRequiresExternalPower: Bool = true
  ) {
    self.appRefreshIntervalMinutes = max(
      OutpostBackgroundRefreshConstants.minimumIntervalMinutes,
      appRefreshIntervalMinutes
    )
    self.processingIntervalMinutes = max(
      OutpostBackgroundRefreshConstants.minimumIntervalMinutes,
      processingIntervalMinutes
    )
    self.processingRequiresExternalPower = processingRequiresExternalPower
  }
}

public protocol OutpostBackgroundTaskScheduling: Sendable {
  func submitAppRefresh(identifier: String, earliestBeginDate: Date) throws
  func submitProcessing(
    identifier: String,
    earliestBeginDate: Date,
    requiresNetworkConnectivity: Bool,
    requiresExternalPower: Bool
  ) throws
  func cancel(identifier: String)
  func pendingTaskIdentifiers() async -> Set<String>
}

public struct OutpostBackgroundScheduleOutcome: Equatable, Sendable {
  public let appRefreshSubmitted: Bool
  public let processingSubmitted: Bool
  public let errors: [OutpostBackgroundTaskKind: String]

  public static let empty = OutpostBackgroundScheduleOutcome(
    appRefreshSubmitted: false,
    processingSubmitted: false,
    errors: [:]
  )

  public init(
    appRefreshSubmitted: Bool,
    processingSubmitted: Bool,
    errors: [OutpostBackgroundTaskKind: String] = [:]
  ) {
    self.appRefreshSubmitted = appRefreshSubmitted
    self.processingSubmitted = processingSubmitted
    self.errors = errors
  }
}

/// Thread-safe single-completion guard preventing double `setTaskCompleted` or
/// double rescheduling when OS expiration races normal JS task completion.
public final class OutpostBackgroundFinishOnceFlag: @unchecked Sendable {
  private let lock = NSLock()
  private var finished = false

  public init() {}

  public func tryMarkFinished() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    if finished {
      return false
    }
    finished = true
    return true
  }
}

/// Coordinates registration, submission, cancellation, and post-run rescheduling
/// for both iOS `BGAppRefreshTask` (short daytime battery refresh) and
/// `BGProcessingTask` (heavier overnight/charging backfill).
///
/// On launch / task restore with unchanged options, only missing pending task
/// kinds are submitted so cold launches (such as daytime `BGAppRefreshTask`
/// wakes or opening the app) never push back an already-pending overnight
/// `BGProcessingTask` request. Changing configuration replaces both pending
/// requests so updated intervals take effect on existing installs.
///
/// Pure Foundation + Sendable so it runs under `swift test` on macOS without
/// UIKit or ExpoModulesCore. Never opens SQLite (`ADR-0036`).
public final class OutpostBackgroundRefreshCoordinator: @unchecked Sendable {
  private let lock = NSLock()
  private let scheduler: OutpostBackgroundTaskScheduling
  private let clock: @Sendable () -> Date
  private var handlersRegistered = false
  private var registeredTasks: [String: OutpostBackgroundRefreshConfig] = [:]
  private var lastSubmittedConfig: OutpostBackgroundRefreshConfig?

  public init(
    scheduler: OutpostBackgroundTaskScheduling,
    clock: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.scheduler = scheduler
    self.clock = clock
  }

  /// Marks OS `BGTaskScheduler` handlers as registered synchronously on the launch
  /// thread so any immediate task execution/reschedule sees `handlersRegistered == true`.
  public func setHandlersRegistered() {
    lock.withLock {
      handlersRegistered = true
    }
  }

  /// Called by `OutpostBackgroundRefreshAppDelegateSubscriber` right after both
  /// `BGTaskScheduler.shared.register(forTaskWithIdentifier:...)` calls finish.
  /// Preserves any already-pending requests so launch never postpones overnight
  /// `BGProcessingTask` backfill.
  @discardableResult
  public func markHandlersRegistered() async -> OutpostBackgroundScheduleOutcome {
    let config: OutpostBackgroundRefreshConfig? = lock.withLock {
      handlersRegistered = true
      return effectiveConfigLocked()
    }
    guard let config else {
      return .empty
    }
    return await reconcilePendingTasks(config: config, replaceExisting: false)
  }

  /// Records task registration synchronously under lock and returns whether the
  /// effective config changed (requiring replacement of existing pending requests).
  public func recordTaskRegistration(
    name: String,
    config: OutpostBackgroundRefreshConfig
  ) -> Bool {
    lock.withLock {
      let previousEffective = effectiveConfigLocked()
      registeredTasks[name] = config
      guard let nextEffective = effectiveConfigLocked() else {
        return false
      }
      return (previousEffective != nil && previousEffective != nextEffective)
        || (lastSubmittedConfig != nil && lastSubmittedConfig != nextEffective)
    }
  }

  /// Registers or updates a task's schedule configuration.
  /// - Initial registration / cold restore with unchanged config submits ONLY
  ///   task kinds missing from `pendingTaskIdentifiers()`.
  /// - Config changes (e.g. updated interval or charging rule via `setOptions:`)
  ///   replace pending requests so updated settings reach existing installs.
  @discardableResult
  public func didRegisterTask(
    name: String,
    config: OutpostBackgroundRefreshConfig
  ) async -> OutpostBackgroundScheduleOutcome {
    let replaceExisting = recordTaskRegistration(name: name, config: config)
    return await reconcilePendingTasks(replaceExisting: replaceExisting)
  }

  /// Submits any missing task kinds (or replaces both when `replaceExisting == true`).
  @discardableResult
  public func reconcilePendingTasks(
    replaceExisting: Bool = false
  ) async -> OutpostBackgroundScheduleOutcome {
    let config: OutpostBackgroundRefreshConfig? = lock.withLock {
      guard handlersRegistered else {
        return nil
      }
      return effectiveConfigLocked()
    }
    guard let config else {
      return .empty
    }
    return await reconcilePendingTasks(config: config, replaceExisting: replaceExisting)
  }

  public func didUnregisterTask(name: String) {
    let shouldCancelAll: Bool = lock.withLock {
      registeredTasks.removeValue(forKey: name)
      if registeredTasks.isEmpty {
        lastSubmittedConfig = nil
        return true
      }
      return false
    }
    if shouldCancelAll {
      scheduler.cancel(identifier: OutpostBackgroundRefreshConstants.appRefreshTaskIdentifier)
      scheduler.cancel(identifier: OutpostBackgroundRefreshConstants.processingTaskIdentifier)
    }
  }

  /// Synchronously reschedules one task kind right after execution or expiration,
  /// unless all tasks were unregistered during the wakeup (e.g. terminal sign-out wipe).
  @discardableResult
  public func rescheduleAfterExecution(
    kind: OutpostBackgroundTaskKind
  ) -> OutpostBackgroundScheduleOutcome {
    let config: OutpostBackgroundRefreshConfig? = lock.withLock {
      guard handlersRegistered else {
        return nil
      }
      return effectiveConfigLocked()
    }
    guard let config else {
      return .empty
    }
    return submitSingle(kind: kind, config: config)
  }

  public func hasRegisteredTasks() -> Bool {
    lock.withLock { !registeredTasks.isEmpty }
  }

  public func effectiveConfig() -> OutpostBackgroundRefreshConfig? {
    lock.withLock { effectiveConfigLocked() }
  }

  public func isScheduled() async -> Bool {
    let pending = await scheduler.pendingTaskIdentifiers()
    return pending.contains(OutpostBackgroundRefreshConstants.appRefreshTaskIdentifier)
      || pending.contains(OutpostBackgroundRefreshConstants.processingTaskIdentifier)
  }

  private func reconcilePendingTasks(
    config: OutpostBackgroundRefreshConfig,
    replaceExisting: Bool
  ) async -> OutpostBackgroundScheduleOutcome {
    let pending = replaceExisting ? Set<String>() : await scheduler.pendingTaskIdentifiers()
    // Re-check that tasks were not unregistered while awaiting pendingTaskIdentifiers().
    let currentConfig: OutpostBackgroundRefreshConfig? = lock.withLock {
      guard handlersRegistered else {
        return nil
      }
      return effectiveConfigLocked()
    }
    guard let activeConfig = currentConfig else {
      return .empty
    }

    let needAppRefresh = replaceExisting
      || !pending.contains(OutpostBackgroundRefreshConstants.appRefreshTaskIdentifier)
    let needProcessing = replaceExisting
      || !pending.contains(OutpostBackgroundRefreshConstants.processingTaskIdentifier)

    var appRefreshSubmitted = false
    var processingSubmitted = false
    var errors: [OutpostBackgroundTaskKind: String] = [:]

    if needAppRefresh {
      let outcome = submitSingle(kind: .appRefresh, config: activeConfig)
      appRefreshSubmitted = outcome.appRefreshSubmitted
      for (k, v) in outcome.errors {
        errors[k] = v
      }
    }
    if needProcessing {
      let outcome = submitSingle(kind: .processing, config: activeConfig)
      processingSubmitted = outcome.processingSubmitted
      for (k, v) in outcome.errors {
        errors[k] = v
      }
    }

    if errors.isEmpty {
      lock.withLock {
        if !registeredTasks.isEmpty {
          lastSubmittedConfig = activeConfig
        }
      }
    }

    return OutpostBackgroundScheduleOutcome(
      appRefreshSubmitted: appRefreshSubmitted,
      processingSubmitted: processingSubmitted,
      errors: errors
    )
  }

  private func effectiveConfigLocked() -> OutpostBackgroundRefreshConfig? {
    guard !registeredTasks.isEmpty else {
      return nil
    }
    var appRefreshMinutes = Int.max
    var processingMinutes = Int.max
    var requiresExternalPower = true
    for config in registeredTasks.values {
      appRefreshMinutes = min(appRefreshMinutes, config.appRefreshIntervalMinutes)
      processingMinutes = min(processingMinutes, config.processingIntervalMinutes)
      if !config.processingRequiresExternalPower {
        requiresExternalPower = false
      }
    }
    return OutpostBackgroundRefreshConfig(
      appRefreshIntervalMinutes: appRefreshMinutes,
      processingIntervalMinutes: processingMinutes,
      processingRequiresExternalPower: requiresExternalPower
    )
  }

  private func submitSingle(
    kind: OutpostBackgroundTaskKind,
    config: OutpostBackgroundRefreshConfig
  ) -> OutpostBackgroundScheduleOutcome {
    let now = clock()
    switch kind {
    case .appRefresh:
      let beginDate = now.addingTimeInterval(TimeInterval(config.appRefreshIntervalMinutes * 60))
      do {
        try scheduler.submitAppRefresh(
          identifier: OutpostBackgroundRefreshConstants.appRefreshTaskIdentifier,
          earliestBeginDate: beginDate
        )
        return OutpostBackgroundScheduleOutcome(
          appRefreshSubmitted: true,
          processingSubmitted: false
        )
      } catch {
        return OutpostBackgroundScheduleOutcome(
          appRefreshSubmitted: false,
          processingSubmitted: false,
          errors: [.appRefresh: error.localizedDescription]
        )
      }

    case .processing:
      let beginDate = now.addingTimeInterval(TimeInterval(config.processingIntervalMinutes * 60))
      do {
        try scheduler.submitProcessing(
          identifier: OutpostBackgroundRefreshConstants.processingTaskIdentifier,
          earliestBeginDate: beginDate,
          requiresNetworkConnectivity: true,
          requiresExternalPower: config.processingRequiresExternalPower
        )
        return OutpostBackgroundScheduleOutcome(
          appRefreshSubmitted: false,
          processingSubmitted: true
        )
      } catch {
        return OutpostBackgroundScheduleOutcome(
          appRefreshSubmitted: false,
          processingSubmitted: false,
          errors: [.processing: error.localizedDescription]
        )
      }
    }
  }
}

/// Guarantees that rescheduling happens synchronously BEFORE `setTaskCompleted`,
/// and that completion/expiration races finish at most once.
public final class OutpostBackgroundTaskLifecycle: @unchecked Sendable {
  private let kind: OutpostBackgroundTaskKind
  private let coordinator: OutpostBackgroundRefreshCoordinator
  private let setTaskCompleted: (Bool) -> Void
  private let finishFlag = OutpostBackgroundFinishOnceFlag()

  public init(
    kind: OutpostBackgroundTaskKind,
    coordinator: OutpostBackgroundRefreshCoordinator,
    setTaskCompleted: @escaping (Bool) -> Void
  ) {
    self.kind = kind
    self.coordinator = coordinator
    self.setTaskCompleted = setTaskCompleted
  }

  public func complete(success: Bool) {
    guard finishFlag.tryMarkFinished() else {
      return
    }
    _ = coordinator.rescheduleAfterExecution(kind: kind)
    setTaskCompleted(success)
  }
}

private extension NSLock {
  func withLock<T>(_ body: () throws -> T) rethrows -> T {
    lock()
    defer { unlock() }
    return try body()
  }
}

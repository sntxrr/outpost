import Foundation
import XCTest
@testable import OutpostBackgroundRefreshCore

private final class FakeBackgroundTaskScheduler: OutpostBackgroundTaskScheduling, @unchecked Sendable {
  struct AppRefreshSubmission: Equatable {
    let identifier: String
    let earliestBeginDate: Date
  }

  struct ProcessingSubmission: Equatable {
    let identifier: String
    let earliestBeginDate: Date
    let requiresNetworkConnectivity: Bool
    let requiresExternalPower: Bool
  }

  private let lock = NSLock()
  var appRefreshSubmissions: [AppRefreshSubmission] = []
  var processingSubmissions: [ProcessingSubmission] = []
  var cancelledIdentifiers: [String] = []
  var pendingIdentifiers: Set<String> = []
  var failAppRefreshError: Error?
  var failProcessingError: Error?
  var events: [String] = []

  func submitAppRefresh(identifier: String, earliestBeginDate: Date) throws {
    lock.lock()
    defer { lock.unlock() }
    events.append("submit:\(identifier)")
    if let error = failAppRefreshError {
      throw error
    }
    appRefreshSubmissions.append(
      AppRefreshSubmission(identifier: identifier, earliestBeginDate: earliestBeginDate)
    )
    pendingIdentifiers.insert(identifier)
  }

  func submitProcessing(
    identifier: String,
    earliestBeginDate: Date,
    requiresNetworkConnectivity: Bool,
    requiresExternalPower: Bool
  ) throws {
    lock.lock()
    defer { lock.unlock() }
    events.append("submit:\(identifier)")
    if let error = failProcessingError {
      throw error
    }
    processingSubmissions.append(
      ProcessingSubmission(
        identifier: identifier,
        earliestBeginDate: earliestBeginDate,
        requiresNetworkConnectivity: requiresNetworkConnectivity,
        requiresExternalPower: requiresExternalPower
      )
    )
    pendingIdentifiers.insert(identifier)
  }

  func cancel(identifier: String) {
    lock.lock()
    defer { lock.unlock() }
    events.append("cancel:\(identifier)")
    cancelledIdentifiers.append(identifier)
    pendingIdentifiers.remove(identifier)
  }

  func pendingTaskIdentifiers() async -> Set<String> {
    snapshotPendingIdentifiers()
  }

  private func snapshotPendingIdentifiers() -> Set<String> {
    lock.lock()
    defer { lock.unlock() }
    return pendingIdentifiers
  }
}

private enum TestSchedulerError: LocalizedError {
  case unavailable

  var errorDescription: String? { "Scheduler unavailable" }
}

final class OutpostBackgroundRefreshCoreTests: XCTestCase {
  func testRegistersBothAppRefreshAndProcessingTasksOnceHandlersAreReady() async {
    let scheduler = FakeBackgroundTaskScheduler()
    let now = Date(timeIntervalSince1970: 1_760_000_000)
    let coordinator = OutpostBackgroundRefreshCoordinator(
      scheduler: scheduler,
      clock: { now }
    )

    // Registering a task before didFinishLaunching finishes defers submission safely.
    let early = await coordinator.didRegisterTask(
      name: "outpost-background-mail-send",
      config: OutpostBackgroundRefreshConfig(
        appRefreshIntervalMinutes: 15,
        processingIntervalMinutes: 60,
        processingRequiresExternalPower: true
      )
    )
    XCTAssertFalse(early.appRefreshSubmitted)
    XCTAssertFalse(early.processingSubmitted)
    XCTAssertTrue(scheduler.appRefreshSubmissions.isEmpty)
    XCTAssertTrue(scheduler.processingSubmissions.isEmpty)

    // Once AppDelegate finishes registering BGTaskScheduler handlers, both tasks submit.
    let ready = await coordinator.markHandlersRegistered()
    XCTAssertTrue(ready.appRefreshSubmitted)
    XCTAssertTrue(ready.processingSubmitted)
    XCTAssertTrue(ready.errors.isEmpty)

    XCTAssertEqual(scheduler.appRefreshSubmissions.count, 1)
    XCTAssertEqual(
      scheduler.appRefreshSubmissions[0].identifier,
      OutpostBackgroundRefreshConstants.appRefreshTaskIdentifier
    )
    XCTAssertEqual(
      scheduler.appRefreshSubmissions[0].earliestBeginDate,
      now.addingTimeInterval(15 * 60)
    )

    XCTAssertEqual(scheduler.processingSubmissions.count, 1)
    XCTAssertEqual(
      scheduler.processingSubmissions[0].identifier,
      OutpostBackgroundRefreshConstants.processingTaskIdentifier
    )
    XCTAssertEqual(
      scheduler.processingSubmissions[0].earliestBeginDate,
      now.addingTimeInterval(60 * 60)
    )
    XCTAssertTrue(scheduler.processingSubmissions[0].requiresNetworkConnectivity)
    XCTAssertTrue(scheduler.processingSubmissions[0].requiresExternalPower)
  }

  func testColdLaunchRestorePreservesAlreadyPendingProcessingRequestAndOnlySubmitsMissingKinds() async {
    let scheduler = FakeBackgroundTaskScheduler()
    // Overnight BGProcessingTask is already queued by the OS from an earlier session,
    // while BGAppRefreshTask just fired (so it is no longer pending).
    scheduler.pendingIdentifiers = [OutpostBackgroundRefreshConstants.processingTaskIdentifier]

    let now = Date(timeIntervalSince1970: 1_760_000_000)
    let coordinator = OutpostBackgroundRefreshCoordinator(
      scheduler: scheduler,
      clock: { now }
    )

    _ = await coordinator.markHandlersRegistered()
    let restored = await coordinator.didRegisterTask(
      name: "outpost-background-mail-send",
      config: .default
    )

    // Only missing BGAppRefreshTask is submitted; pending BGProcessingTask is NOT pushed back!
    XCTAssertTrue(restored.appRefreshSubmitted)
    XCTAssertFalse(restored.processingSubmitted)
    XCTAssertEqual(scheduler.appRefreshSubmissions.count, 1)
    XCTAssertEqual(scheduler.processingSubmissions.count, 0)

    // A second launch/restore with both already pending submits neither.
    let repeated = await coordinator.didRegisterTask(
      name: "outpost-background-mail-send",
      config: .default
    )
    XCTAssertFalse(repeated.appRefreshSubmitted)
    XCTAssertFalse(repeated.processingSubmitted)
    XCTAssertEqual(scheduler.appRefreshSubmissions.count, 1)
    XCTAssertEqual(scheduler.processingSubmissions.count, 0)

    // Changing configuration replaces both pending requests so updated intervals take effect.
    let updated = await coordinator.didRegisterTask(
      name: "outpost-background-mail-send",
      config: OutpostBackgroundRefreshConfig(
        appRefreshIntervalMinutes: 20,
        processingIntervalMinutes: 90,
        processingRequiresExternalPower: false
      )
    )
    XCTAssertTrue(updated.appRefreshSubmitted)
    XCTAssertTrue(updated.processingSubmitted)
    XCTAssertEqual(scheduler.appRefreshSubmissions.count, 2)
    XCTAssertEqual(scheduler.processingSubmissions.count, 1)
    XCTAssertFalse(scheduler.processingSubmissions[0].requiresExternalPower)
  }

  func testClampsIntervalsToMinimumFifteenMinutes() {
    let config = OutpostBackgroundRefreshConfig(
      appRefreshIntervalMinutes: 2,
      processingIntervalMinutes: 5,
      processingRequiresExternalPower: true
    )
    XCTAssertEqual(config.appRefreshIntervalMinutes, 15)
    XCTAssertEqual(config.processingIntervalMinutes, 15)
  }

  func testUnregisteringLastTaskCancelsBothIdentifiersAndPreventsReschedule() async {
    let scheduler = FakeBackgroundTaskScheduler()
    let now = Date(timeIntervalSince1970: 1_760_000_000)
    let coordinator = OutpostBackgroundRefreshCoordinator(
      scheduler: scheduler,
      clock: { now }
    )

    _ = await coordinator.markHandlersRegistered()
    _ = await coordinator.didRegisterTask(
      name: "outpost-background-mail-send",
      config: .default
    )
    XCTAssertEqual(scheduler.appRefreshSubmissions.count, 1)
    XCTAssertEqual(scheduler.processingSubmissions.count, 1)

    // Unregistering cancels both BGAppRefreshTask and BGProcessingTask.
    coordinator.didUnregisterTask(name: "outpost-background-mail-send")
    XCTAssertEqual(
      Set(scheduler.cancelledIdentifiers),
      Set([
        OutpostBackgroundRefreshConstants.appRefreshTaskIdentifier,
        OutpostBackgroundRefreshConstants.processingTaskIdentifier,
      ])
    )
    XCTAssertFalse(coordinator.hasRegisteredTasks())

    // Rescheduling after a wakeup whose sign-out unregistered the task must no-op.
    let afterWipe = coordinator.rescheduleAfterExecution(kind: .appRefresh)
    XCTAssertFalse(afterWipe.appRefreshSubmitted)
    XCTAssertEqual(scheduler.appRefreshSubmissions.count, 1)
  }

  func testFailureOnOneTaskKindStillSubmitsTheOtherKind() async {
    let scheduler = FakeBackgroundTaskScheduler()
    scheduler.failAppRefreshError = TestSchedulerError.unavailable
    let coordinator = OutpostBackgroundRefreshCoordinator(
      scheduler: scheduler,
      clock: { Date(timeIntervalSince1970: 1_760_000_000) }
    )

    _ = await coordinator.markHandlersRegistered()
    let outcome = await coordinator.didRegisterTask(
      name: "outpost-background-mail-send",
      config: .default
    )
    XCTAssertFalse(outcome.appRefreshSubmitted)
    XCTAssertTrue(outcome.processingSubmitted)
    XCTAssertNotNil(outcome.errors[.appRefresh])
    XCTAssertNil(outcome.errors[.processing])
    XCTAssertEqual(scheduler.processingSubmissions.count, 1)
  }

  func testTaskLifecycleReschedulesBeforeCompletingAndGuardsAgainstDoubleCompletionOnExpirationRace() async {
    let scheduler = FakeBackgroundTaskScheduler()
    let coordinator = OutpostBackgroundRefreshCoordinator(
      scheduler: scheduler,
      clock: { Date(timeIntervalSince1970: 1_760_000_000) }
    )
    _ = await coordinator.markHandlersRegistered()
    _ = await coordinator.didRegisterTask(name: "outpost-background-mail-send", config: .default)
    scheduler.events.removeAll()

    var completedValues: [Bool] = []
    let lifecycle = OutpostBackgroundTaskLifecycle(
      kind: .appRefresh,
      coordinator: coordinator,
      setTaskCompleted: { success in
        scheduler.events.append("complete:\(success)")
        completedValues.append(success)
      }
    )

    // Simulate OS expiration beating task completion.
    lifecycle.complete(success: false)
    lifecycle.complete(success: true)

    XCTAssertEqual(completedValues, [false])
    // Reschedule MUST happen before setTaskCompleted so iOS sees the next request before suspending.
    XCTAssertEqual(
      scheduler.events,
      [
        "submit:\(OutpostBackgroundRefreshConstants.appRefreshTaskIdentifier)",
        "complete:false",
      ]
    )
  }

  func testRescheduleAfterExecutionOnlyReschedulesMatchingKind() async {
    let scheduler = FakeBackgroundTaskScheduler()
    let coordinator = OutpostBackgroundRefreshCoordinator(
      scheduler: scheduler,
      clock: { Date(timeIntervalSince1970: 1_760_000_000) }
    )
    _ = await coordinator.markHandlersRegistered()
    _ = await coordinator.didRegisterTask(name: "outpost-background-mail-send", config: .default)

    let outcome = coordinator.rescheduleAfterExecution(kind: .processing)
    XCTAssertFalse(outcome.appRefreshSubmitted)
    XCTAssertTrue(outcome.processingSubmitted)
    XCTAssertEqual(scheduler.appRefreshSubmissions.count, 1)
    XCTAssertEqual(scheduler.processingSubmissions.count, 2)
  }
}

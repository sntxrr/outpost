import Foundation
import Security
import XCTest
@testable import OutpostAuthStoreCore

private final class InMemoryCredentialStorage: CredentialStorage, @unchecked Sendable {
  private let lock = NSLock()
  private var state: CredentialReadResult = .empty

  func setUnreadable(code: String, message: String) {
    lock.lock()
    defer { lock.unlock() }
    state = .unreadable(code: code, message: message)
  }

  func peek() -> AuthCredentialRecord? {
    lock.lock()
    defer { lock.unlock() }
    if case .ok(let record) = state {
      return record
    }
    return nil
  }

  func read() -> CredentialReadResult {
    lock.lock()
    defer { lock.unlock() }
    return state
  }

  func save(_ record: AuthCredentialRecord) throws {
    lock.lock()
    defer { lock.unlock() }
    guard record.isValid else { throw AuthStoreError.invalidRecord }
    state = .ok(record)
  }

  func clear() throws {
    lock.lock()
    defer { lock.unlock() }
    state = .empty
  }
}

private struct RecordedHttpRequest: Sendable {
  let url: URL
  let headers: [String: String]
  let formFields: [(String, String)]
}

private final class StubHttpClient: AuthHttpClient, @unchecked Sendable {
  private let lock = NSLock()
  private var handler: @Sendable (RecordedHttpRequest, RefreshCancelToken?) throws -> AuthHttpResponse
  private(set) var requests: [RecordedHttpRequest] = []

  init(_ handler: @escaping @Sendable (RecordedHttpRequest) throws -> AuthHttpResponse) {
    self.handler = { req, _ in try handler(req) }
  }

  init(cancellable handler: @escaping @Sendable (RecordedHttpRequest, RefreshCancelToken?) throws -> AuthHttpResponse) {
    self.handler = handler
  }

  func setHandler(_ handler: @escaping @Sendable (RecordedHttpRequest) throws -> AuthHttpResponse) {
    lock.lock()
    defer { lock.unlock() }
    self.handler = { req, _ in try handler(req) }
  }

  func recordedRequests() -> [RecordedHttpRequest] {
    lock.lock()
    defer { lock.unlock() }
    return requests
  }

  func postForm(
    url: URL,
    headers: [String: String],
    formFields: [(String, String)],
    cancelToken: RefreshCancelToken?
  ) throws -> AuthHttpResponse {
    let req = RecordedHttpRequest(url: url, headers: headers, formFields: formFields)
    let currentHandler: @Sendable (RecordedHttpRequest, RefreshCancelToken?) throws -> AuthHttpResponse
    lock.lock()
    requests.append(req)
    currentHandler = handler
    lock.unlock()
    return try currentHandler(req, cancelToken)
  }
}

private final class FailingAuthLock: AuthLock, @unchecked Sendable {
  func withLock<T>(_ body: () throws -> T) throws -> T {
    throw AuthStoreError.lockFailed("simulated before-first-unlock open failure")
  }
}

private final class ControllableBackgroundGuard: BackgroundActivityGuard, @unchecked Sendable {
  private let lock = NSLock()
  private var activeToken: RefreshCancelToken?
  private let onEnter: (@Sendable (RefreshCancelToken) -> Void)?

  init(onEnter: (@Sendable (RefreshCancelToken) -> Void)? = nil) {
    self.onEnter = onEnter
  }

  func triggerExpiration() {
    lock.lock()
    let token = activeToken
    lock.unlock()
    token?.cancel()
  }

  func perform<T: Sendable>(
    reason: String,
    _ body: @escaping @Sendable (RefreshCancelToken) -> T
  ) -> T {
    let token = RefreshCancelToken()
    lock.lock()
    activeToken = token
    lock.unlock()
    onEnter?(token)
    return body(token)
  }
}

private final class MutableClock: @unchecked Sendable {
  private let lock = NSLock()
  private var current: Date

  init(_ date: Date) {
    self.current = date
  }

  func now() -> Date {
    lock.lock()
    defer { lock.unlock() }
    return current
  }

  func advance(by seconds: TimeInterval) {
    lock.lock()
    defer { lock.unlock() }
    current = current.addingTimeInterval(seconds)
  }
}

private final class CounterBox: @unchecked Sendable {
  private let lock = NSLock()
  private var value = 0

  func next() -> Int {
    lock.lock()
    defer { lock.unlock() }
    value += 1
    return value
  }
}

private final class ValueBox<T>: @unchecked Sendable {
  private let lock = NSLock()
  private var stored: T

  init(_ initial: T) {
    self.stored = initial
  }

  func set(_ next: T) {
    lock.lock()
    defer { lock.unlock() }
    stored = next
  }

  func get() -> T {
    lock.lock()
    defer { lock.unlock() }
    return stored
  }
}

private final class FakeKeychainOperations: KeychainOperations, @unchecked Sendable {
  private let lock = NSLock()
  private var items: [String: (data: Data, attributes: [String: Any])] = [:]
  var forcedReadStatus: OSStatus?
  var lastAddAttributes: [String: Any]?
  var lastUpdateAttributes: [String: Any]?

  private func key(for query: [String: Any]) -> String {
    let service = (query[kSecAttrService as String] as? String) ?? ""
    let account = (query[kSecAttrAccount as String] as? String) ?? ""
    let group = (query[kSecAttrAccessGroup as String] as? String) ?? "<default>"
    return "\(group)|\(service)|\(account)"
  }

  func setRawData(_ data: Data, service: String, account: String, accessGroup: String?) {
    lock.lock()
    defer { lock.unlock() }
    let k = "\(accessGroup ?? "<default>")|\(service)|\(account)"
    items[k] = (data, [:])
  }

  func copyMatching(_ query: [String: Any]) -> (OSStatus, Any?) {
    lock.lock()
    defer { lock.unlock() }
    if let forcedReadStatus {
      return (forcedReadStatus, nil)
    }
    guard let entry = items[key(for: query)] else {
      return (errSecItemNotFound, nil)
    }
    return (errSecSuccess, entry.data)
  }

  func update(_ query: [String: Any], attributesToUpdate: [String: Any]) -> OSStatus {
    lock.lock()
    defer { lock.unlock() }
    lastUpdateAttributes = attributesToUpdate
    let k = key(for: query)
    guard items[k] != nil, let data = attributesToUpdate[kSecValueData as String] as? Data else {
      return errSecItemNotFound
    }
    items[k] = (data, attributesToUpdate)
    return errSecSuccess
  }

  func add(_ attributes: [String: Any]) -> OSStatus {
    lock.lock()
    defer { lock.unlock() }
    lastAddAttributes = attributes
    let k = key(for: attributes)
    if items[k] != nil {
      return errSecDuplicateItem
    }
    guard let data = attributes[kSecValueData as String] as? Data else {
      return errSecParam
    }
    items[k] = (data, attributes)
    return errSecSuccess
  }

  func delete(_ query: [String: Any]) -> OSStatus {
    lock.lock()
    defer { lock.unlock() }
    let k = key(for: query)
    if items.removeValue(forKey: k) == nil {
      return errSecItemNotFound
    }
    return errSecSuccess
  }
}

final class OutpostAuthStoreCoreTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-auth-store-tests-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
  }

  private func makeRecord(
    expiresAt: Date,
    pendingAttemptId: String? = nil
  ) -> AuthCredentialRecord {
    AuthCredentialRecord(
      instanceUrl: "https://outpost.example.com",
      clientId: "outpost-mobile",
      familyId: "oaf_01IOSFAMILY",
      refreshToken: "rt_ios_initial+slash/eq=",
      accessToken: "at_ios_initial",
      accessExpiresAt: OutpostAuthStoreCore.formatISO8601(expiresAt),
      pendingAttemptId: pendingAttemptId
    )
  }

  func testResolveKeychainAccessGroupHandlesExpandedAndUnexpandedValues() {
    XCTAssertNil(resolveKeychainAccessGroup(nil))
    XCTAssertNil(resolveKeychainAccessGroup(""))
    XCTAssertNil(resolveKeychainAccessGroup("$(AppIdentifierPrefix)com.tumbleweedlabs.outpost.dev"))
    XCTAssertEqual(
      resolveKeychainAccessGroup("AB12CD34EF.com.tumbleweedlabs.outpost.dev"),
      "AB12CD34EF.com.tumbleweedlabs.outpost.dev"
    )
  }

  func testResolveTokenEndpointURLAndFormEncoding() {
    XCTAssertNil(OutpostAuthStoreCore.resolveTokenEndpointURL(instanceUrl: "http://remote.example.com"))
    XCTAssertEqual(
      OutpostAuthStoreCore.resolveTokenEndpointURL(instanceUrl: "https://outpost.example.com/")?.absoluteString,
      "https://outpost.example.com/api/v1/oauth/token"
    )
    XCTAssertEqual(
      OutpostAuthStoreCore.resolveTokenEndpointURL(instanceUrl: "http://127.0.0.1:8080")?.absoluteString,
      "http://127.0.0.1:8080/api/v1/oauth/token"
    )
    XCTAssertEqual(
      FormURLEncoder.encode([("token", "a+b/c=d&e")]),
      "token=a%2Bb%2Fc%3Dd%26e"
    )
  }

  func testKeychainStorageRoundTripUpdateClearAndCorruptedPayloadFallback() throws {
    let fakeOps = FakeKeychainOperations()
    let accessGroup = "AB12CD34EF.com.tumbleweedlabs.outpost.dev"
    let storage = KeychainCredentialStorage(
      service: "com.tumbleweedlabs.outpost.auth-store.test",
      account: "primary",
      accessGroup: accessGroup,
      operations: fakeOps
    )

    XCTAssertEqual(storage.read(), .empty)

    let baseDate = Date(timeIntervalSince1970: 1_800_000_000)
    let first = makeRecord(expiresAt: baseDate.addingTimeInterval(900))
    try storage.save(first)
    XCTAssertEqual(storage.read(), .ok(first))

    // Verify ADR-0035 / ADR-0036 Keychain attributes: this-device-only, non-synchronizable, standard access group.
    XCTAssertEqual(
      fakeOps.lastAddAttributes?[kSecAttrAccessible as String] as? String,
      kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String
    )
    XCTAssertEqual(
      fakeOps.lastAddAttributes?[kSecAttrAccessGroup as String] as? String,
      accessGroup
    )
    XCTAssertEqual(
      fakeOps.lastAddAttributes?[kSecAttrSynchronizable as String] as? Bool,
      false
    )

    // Subsequent save uses atomic SecItemUpdate in place.
    let updated = first.withPendingAttemptId("attempt-kc-1")
    try storage.save(updated)
    XCTAssertEqual(storage.read(), .ok(updated))
    XCTAssertEqual(
      fakeOps.lastUpdateAttributes?[kSecAttrAccessible as String] as? String,
      kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String
    )

    // Corrupted non-JSON payload returns .unreadable without crashing.
    fakeOps.setRawData(
      Data("not-valid-json{".utf8),
      service: "com.tumbleweedlabs.outpost.auth-store.test",
      account: "primary",
      accessGroup: accessGroup
    )
    if case .unreadable(let code, _) = storage.read() {
      XCTAssertEqual(code, "corrupted_json")
    } else {
      XCTFail("Expected .unreadable for corrupted Keychain data")
    }

    // OSStatus failure (e.g. errSecAuthFailed) returns typed .unreadable without crashing.
    fakeOps.forcedReadStatus = errSecAuthFailed
    if case .unreadable(let code, _) = storage.read() {
      XCTAssertEqual(code, "keychain_\(errSecAuthFailed)")
    } else {
      XCTFail("Expected .unreadable for errSecAuthFailed")
    }

    // Before-first-unlock errSecInteractionNotAllowed (-25308) MUST return .temporarilyUnavailable,
    // never .unreadable (so a reboot background launch never wipes local data).
    fakeOps.forcedReadStatus = errSecInteractionNotAllowed
    if case .temporarilyUnavailable(let code, _) = storage.read() {
      XCTAssertEqual(code, "keychain_\(errSecInteractionNotAllowed)")
    } else {
      XCTFail("Expected .temporarilyUnavailable for errSecInteractionNotAllowed")
    }
    fakeOps.forcedReadStatus = nil

    try storage.clear()
    XCTAssertEqual(storage.read(), .empty)
    // Clearing when already empty succeeds idempotently.
    try storage.clear()
  }

  func testAppGroupFileLockSerializesIndependentFileDescriptorsAndExcludesBackup() throws {
    let lockURL = tempDir.appendingPathComponent("shared/outpost-auth-store.lock")
    let lockA = AppGroupFileLock(lockFileURL: lockURL)
    let lockB = AppGroupFileLock(lockFileURL: lockURL)

    let lockAAcquired = DispatchSemaphore(value: 0)
    let allowLockARelease = DispatchSemaphore(value: 0)
    let lockBCompleted = DispatchSemaphore(value: 0)
    let order = ValueBox<[String]>([])

    let queueA = DispatchQueue(label: "test.lock.a")
    let queueB = DispatchQueue(label: "test.lock.b")

    queueA.async {
      try? lockA.withLock {
        order.set(order.get() + ["A:enter"])
        lockAAcquired.signal()
        allowLockARelease.wait()
        order.set(order.get() + ["A:exit"])
      }
    }

    lockAAcquired.wait()

    let lockBStarted = DispatchSemaphore(value: 0)
    queueB.async {
      lockBStarted.signal()
      try? lockB.withLock {
        order.set(order.get() + ["B:enter"])
        order.set(order.get() + ["B:exit"])
        lockBCompleted.signal()
      }
    }

    lockBStarted.wait()
    allowLockARelease.signal()
    lockBCompleted.wait()

    XCTAssertEqual(order.get(), ["A:enter", "A:exit", "B:enter", "B:exit"])

    let resourceValues = try lockURL.resourceValues(forKeys: [.isExcludedFromBackupKey])
    XCTAssertEqual(resourceValues.isExcludedFromBackup, true)
  }

  func testAppGroupFileLockGivesUpAfterTimeoutWhileAnotherProcessHoldsIt() throws {
    let lockURL = tempDir.appendingPathComponent("shared/outpost-auth-store.lock")
    let holder = AppGroupFileLock(lockFileURL: lockURL)
    let waiter = AppGroupFileLock(lockFileURL: lockURL)

    let holderAcquired = DispatchSemaphore(value: 0)
    let releaseHolder = DispatchSemaphore(value: 0)
    let holderDone = DispatchSemaphore(value: 0)
    DispatchQueue(label: "test.lock.holder").async {
      try? holder.withLock {
        holderAcquired.signal()
        releaseHolder.wait()
      }
      holderDone.signal()
    }
    holderAcquired.wait()

    var bodyRan = false
    XCTAssertThrowsError(try waiter.withLock(timeout: 0.2) { bodyRan = true }) { error in
      guard case AuthStoreError.lockTimedOut = error else {
        return XCTFail("expected lockTimedOut, got \(error)")
      }
    }
    XCTAssertFalse(bodyRan)

    releaseHolder.signal()
    holderDone.wait()
    // Once the other process lets go, the same bounded wait succeeds.
    let value = try waiter.withLock(timeout: 0.2) { 42 }
    XCTAssertEqual(value, 42)
  }

  func testRefreshWithLockTimeoutReturnsTransientLockTimeoutWithoutTouchingCredentials() throws {
    let baseDate = Date(timeIntervalSince1970: 1_800_000_000)
    let clock = MutableClock(baseDate.addingTimeInterval(1_200)) // access token expired
    let storage = InMemoryCredentialStorage()
    let initial = makeRecord(expiresAt: baseDate.addingTimeInterval(900))
    try storage.save(initial)

    let lockURL = tempDir.appendingPathComponent("shared/outpost-auth-store.lock")
    let httpClient = StubHttpClient { _ in
      XCTFail("a refresh that could not get the lock must not call the server")
      return AuthHttpResponse(statusCode: 500, body: Data())
    }
    let store = OutpostAuthStoreCore(
      lock: AppGroupFileLock(lockFileURL: lockURL),
      credentialStorage: storage,
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: tempDir.appendingPathComponent("shared")),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: tempDir.appendingPathComponent("private")),
      httpClient: httpClient,
      clock: { clock.now() },
      generateAttemptId: { "attempt-lock-timeout" }
    )

    // The foreground app (another process sharing the App Group) is mid-refresh.
    let foregroundLock = AppGroupFileLock(lockFileURL: lockURL)
    let held = DispatchSemaphore(value: 0)
    let release = DispatchSemaphore(value: 0)
    let done = DispatchSemaphore(value: 0)
    DispatchQueue(label: "test.lock.foreground").async {
      try? foregroundLock.withLock {
        held.signal()
        release.wait()
      }
      done.signal()
    }
    held.wait()

    let options = RefreshOptions.fromDictionary(["force": true, "lockTimeoutMs": 150])
    XCTAssertEqual(options.lockTimeoutSeconds, 0.15)
    let result = store.refresh(options: options)
    release.signal()
    done.wait()

    guard case .transientError(_, let httpStatus, let errorCode) = result else {
      return XCTFail("expected transientError, got \(result)")
    }
    XCTAssertNil(httpStatus)
    XCTAssertEqual(errorCode, "lock_timeout")
    XCTAssertEqual(httpClient.recordedRequests().count, 0)
    XCTAssertEqual(storage.peek()?.refreshToken, initial.refreshToken)
    XCTAssertNil(RefreshOptions.fromDictionary(["force": true]).lockTimeoutSeconds)
  }

  func testConcurrentTwoInstanceRefreshSerializesViaFlockAndRotatesOnce() throws {
    let baseDate = Date(timeIntervalSince1970: 1_800_000_000)
    let clock = MutableClock(baseDate.addingTimeInterval(1_200)) // access token expired
    let storage = InMemoryCredentialStorage()
    let initial = makeRecord(expiresAt: baseDate.addingTimeInterval(900))
    try storage.save(initial)

    let lockURL = tempDir.appendingPathComponent("shared/outpost-auth-store.lock")
    let markerStorage = FileSignInMarkerStorage(directoryURL: tempDir.appendingPathComponent("shared"))
    let installStorage = FileInstallMarkerStorage(directoryURL: tempDir.appendingPathComponent("private"))

    let firstHttpStarted = DispatchSemaphore(value: 0)
    let releaseFirstHttp = DispatchSemaphore(value: 0)
    let callCount = CounterBox()

    let httpClient = StubHttpClient { _ in
      let n = callCount.next()
      firstHttpStarted.signal()
      releaseFirstHttp.wait()
      let payload = """
      {"token_type":"Bearer","access_token":"at_rotated_\(n)","refresh_token":"rt_rotated_\(n)","expires_in":900,"family_id":"oaf_01IOSFAMILY"}
      """
      return AuthHttpResponse(statusCode: 200, body: Data(payload.utf8))
    }

    // Two distinct store instances with separate AppGroupFileLock instances (modeling main app + helper target).
    let storeA = OutpostAuthStoreCore(
      lock: AppGroupFileLock(lockFileURL: lockURL),
      credentialStorage: storage,
      signInMarkerStorage: markerStorage,
      installMarkerStorage: installStorage,
      httpClient: httpClient,
      clock: { clock.now() },
      generateAttemptId: { "attempt-concurrent-1" }
    )
    let storeB = OutpostAuthStoreCore(
      lock: AppGroupFileLock(lockFileURL: lockURL),
      credentialStorage: storage,
      signInMarkerStorage: markerStorage,
      installMarkerStorage: installStorage,
      httpClient: httpClient,
      clock: { clock.now() },
      generateAttemptId: { "attempt-concurrent-2" }
    )

    let resultA = ValueBox<RefreshResult?>(nil)
    let resultB = ValueBox<RefreshResult?>(nil)
    let group = DispatchGroup()

    group.enter()
    DispatchQueue(label: "test.refresh.a", qos: .default).async {
      resultA.set(storeA.refresh(options: RefreshOptions(force: true, staleAccessToken: "at_ios_initial")))
      group.leave()
    }

    firstHttpStarted.wait()

    group.enter()
    DispatchQueue(label: "test.refresh.b", qos: .default).async {
      resultB.set(storeB.refresh(options: RefreshOptions(force: true, staleAccessToken: "at_ios_initial")))
      group.leave()
    }

    releaseFirstHttp.signal()
    group.wait()

    XCTAssertEqual(httpClient.recordedRequests().count, 1)
    let expectedExpiry = OutpostAuthStoreCore.formatISO8601(clock.now().addingTimeInterval(900))
    let expected = RefreshResult.ok(
      accessToken: "at_rotated_1",
      accessExpiresAt: expectedExpiry,
      familyId: "oaf_01IOSFAMILY"
    )
    XCTAssertEqual(resultA.get(), expected)
    XCTAssertEqual(resultB.get(), expected)
    XCTAssertNil(storage.peek()?.pendingAttemptId)
    XCTAssertEqual(markerStorage.read().signedIn, true)
  }

  func testPendingAttemptIdPersistedBeforeSendReusedOnRetryAndClearedOnSuccess() throws {
    let baseDate = Date(timeIntervalSince1970: 1_800_000_000)
    let clock = MutableClock(baseDate.addingTimeInterval(1_200))
    let storage = InMemoryCredentialStorage()
    try storage.save(makeRecord(expiresAt: baseDate.addingTimeInterval(900)))

    let persistedBeforeSend = ValueBox<String?>(nil)
    let attemptGen = CounterBox()

    let httpClient = StubHttpClient { _ in
      AuthHttpResponse(statusCode: 503, body: Data("{\"error\":\"server_error\"}".utf8))
    }

    let store = OutpostAuthStoreCore(
      lock: AppGroupFileLock(directoryURL: tempDir),
      credentialStorage: storage,
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: tempDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: tempDir),
      httpClient: httpClient,
      clock: { clock.now() },
      generateAttemptId: { "ios-attempt-\(attemptGen.next())" },
      onBeforeRefreshRequest: { rec in
        persistedBeforeSend.set(rec.pendingAttemptId)
      }
    )

    let firstResult = store.refresh()
    if case .transientError(_, let status, _) = firstResult {
      XCTAssertEqual(status, 503)
    } else {
      XCTFail("Expected transientError, got \(firstResult)")
    }
    XCTAssertEqual(persistedBeforeSend.get(), "ios-attempt-1")
    XCTAssertEqual(storage.peek()?.pendingAttemptId, "ios-attempt-1")

    // Advance clock 2 hours and return 200 OK -> must reuse exact same pending_attempt_id.
    clock.advance(by: 7_200)
    httpClient.setHandler { _ in
      AuthHttpResponse(
        statusCode: 200,
        body: Data("""
        {"token_type":"Bearer","access_token":"at_recovered","refresh_token":"rt_recovered","expires_in":900,"family_id":"oaf_01IOSFAMILY"}
        """.utf8)
      )
    }

    let secondResult = store.refresh()
    XCTAssertEqual(
      secondResult,
      .ok(
        accessToken: "at_recovered",
        accessExpiresAt: OutpostAuthStoreCore.formatISO8601(clock.now().addingTimeInterval(900)),
        familyId: "oaf_01IOSFAMILY"
      )
    )

    let reqs = httpClient.recordedRequests()
    XCTAssertEqual(reqs.count, 2)
    XCTAssertEqual(reqs[0].headers["X-Outpost-Mobile-Protocol"], "1")
    let attempt0 = reqs[0].formFields.first(where: { $0.0 == "attempt_id" })?.1
    let attempt1 = reqs[1].formFields.first(where: { $0.0 == "attempt_id" })?.1
    XCTAssertEqual(attempt0, "ios-attempt-1")
    XCTAssertEqual(attempt1, "ios-attempt-1")
    XCTAssertNil(storage.peek()?.pendingAttemptId)
    XCTAssertEqual(storage.peek()?.refreshToken, "rt_recovered")
  }

  func testAppTooOldPreservesCredentialsPendingAttemptIdAndSignInMarker() throws {
    let baseDate = Date(timeIntervalSince1970: 1_800_000_000)
    let clock = MutableClock(baseDate.addingTimeInterval(1_200))
    let storage = InMemoryCredentialStorage()
    let markerStorage = FileSignInMarkerStorage(directoryURL: tempDir)

    let httpClient = StubHttpClient { _ in
      AuthHttpResponse(
        statusCode: 426,
        body: Data("{\"error\":\"app_too_old\",\"min_mobile_protocol_revision\":4}".utf8)
      )
    }

    let store = OutpostAuthStoreCore(
      lock: AppGroupFileLock(directoryURL: tempDir),
      credentialStorage: storage,
      signInMarkerStorage: markerStorage,
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: tempDir),
      httpClient: httpClient,
      clock: { clock.now() },
      generateAttemptId: { "attempt-kept-426" }
    )
    try store.saveCredentials(makeRecord(expiresAt: baseDate.addingTimeInterval(900)))

    let result = store.refresh()
    XCTAssertEqual(result, .appTooOld(minMobileProtocolRevision: 4, serverVersion: nil))
    XCTAssertEqual(storage.peek()?.refreshToken, "rt_ios_initial+slash/eq=")
    XCTAssertEqual(storage.peek()?.pendingAttemptId, "attempt-kept-426")
    XCTAssertEqual(markerStorage.read().signedIn, true)
  }

  func testDefinitiveInvalidGrantClearsCredentialsAndSignInMarker() throws {
    let baseDate = Date(timeIntervalSince1970: 1_800_000_000)
    let clock = MutableClock(baseDate.addingTimeInterval(1_200))
    let storage = InMemoryCredentialStorage()
    let markerStorage = FileSignInMarkerStorage(directoryURL: tempDir)

    let httpClient = StubHttpClient { _ in
      AuthHttpResponse(statusCode: 400, body: Data("{\"error\":\"invalid_grant\"}".utf8))
    }

    let store = OutpostAuthStoreCore(
      lock: AppGroupFileLock(directoryURL: tempDir),
      credentialStorage: storage,
      signInMarkerStorage: markerStorage,
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: tempDir),
      httpClient: httpClient,
      clock: { clock.now() }
    )
    try store.saveCredentials(makeRecord(expiresAt: baseDate.addingTimeInterval(900)))

    let result = store.refresh()
    if case .terminalRejected(let reason, let code, _) = result {
      XCTAssertEqual(reason, .refreshRejected)
      XCTAssertEqual(code, "invalid_grant")
    } else {
      XCTFail("Expected terminalRejected, got \(result)")
    }
    XCTAssertNil(storage.peek())
    XCTAssertEqual(markerStorage.read().signedIn, false)
  }

  func testUnreadableCredentialsReturnTerminalRejectedWithoutCrashing() {
    let storage = InMemoryCredentialStorage()
    storage.setUnreadable(code: "keychain_-25308", message: "Interaction not allowed")

    let store = OutpostAuthStoreCore(
      lock: AppGroupFileLock(directoryURL: tempDir),
      credentialStorage: storage,
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: tempDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: tempDir),
      httpClient: StubHttpClient { _ in XCTFail("Must not hit network"); return AuthHttpResponse(statusCode: 500, body: Data()) }
    )

    if case .unreadable(let code, _) = store.readCredentials() {
      XCTAssertEqual(code, "keychain_-25308")
    } else {
      XCTFail("Expected unreadable")
    }

    if case .terminalRejected(let reason, let code, _) = store.refresh() {
      XCTAssertEqual(reason, .unreadableCredentials)
      XCTAssertEqual(code, "keychain_-25308")
    } else {
      XCTFail("Expected terminalRejected(.unreadableCredentials)")
    }
  }

  func testInstallMarkerAndSignInMarkerExcludeBackup() throws {
    let installDir = tempDir.appendingPathComponent("private")
    let installStorage = FileInstallMarkerStorage(directoryURL: installDir)
    XCTAssertFalse(installStorage.exists())
    try installStorage.write()
    XCTAssertTrue(installStorage.exists())
    let installValues = try installStorage.fileURL.resourceValues(forKeys: [.isExcludedFromBackupKey])
    XCTAssertEqual(installValues.isExcludedFromBackup, true)

    let markerDir = tempDir.appendingPathComponent("shared")
    let markerStorage = FileSignInMarkerStorage(directoryURL: markerDir)
    XCTAssertFalse(markerStorage.read().signedIn)
    try markerStorage.write(SignInMarker(signedIn: true, instanceUrl: "https://outpost.example.com", familyId: "oaf_1", updatedAt: "2026-12-19T00:00:00Z"))
    XCTAssertTrue(markerStorage.read().signedIn)
    let markerValues = try markerStorage.fileURL.resourceValues(forKeys: [.isExcludedFromBackupKey])
    XCTAssertEqual(markerValues.isExcludedFromBackup, true)

    try markerStorage.clear()
    XCTAssertFalse(markerStorage.read().signedIn)
  }

  func testTemporaryKeychainAndLockFailuresNeverReturnUnreadableOrTerminalRejected() {
    let fakeOps = FakeKeychainOperations()
    fakeOps.forcedReadStatus = errSecInteractionNotAllowed
    let lockedKeychain = KeychainCredentialStorage(
      service: "com.tumbleweedlabs.outpost.auth-store.test",
      account: "primary",
      operations: fakeOps
    )

    let storeWithLockedKeychain = OutpostAuthStoreCore(
      lock: AppGroupFileLock(directoryURL: tempDir),
      credentialStorage: lockedKeychain,
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: tempDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: tempDir),
      httpClient: StubHttpClient { _ in XCTFail("Must not hit network"); return AuthHttpResponse(statusCode: 500, body: Data()) }
    )

    if case .temporarilyUnavailable(let code, _) = storeWithLockedKeychain.readCredentials() {
      XCTAssertEqual(code, "keychain_\(errSecInteractionNotAllowed)")
    } else {
      XCTFail("Expected temporarilyUnavailable for -25308")
    }
    if case .transientError(_, _, let code) = storeWithLockedKeychain.refresh() {
      XCTAssertEqual(code, "keychain_\(errSecInteractionNotAllowed)")
    } else {
      XCTFail("Expected transientError for -25308")
    }

    let storeWithFailingLock = OutpostAuthStoreCore(
      lock: FailingAuthLock(),
      credentialStorage: InMemoryCredentialStorage(),
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: tempDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: tempDir),
      httpClient: StubHttpClient { _ in XCTFail("Must not hit network"); return AuthHttpResponse(statusCode: 500, body: Data()) }
    )

    if case .temporarilyUnavailable(let code, _) = storeWithFailingLock.readCredentials() {
      XCTAssertEqual(code, "lock_failed")
    } else {
      XCTFail("Expected temporarilyUnavailable when lock fails")
    }
  }

  func testBackgroundExpirationCancelsInFlightHttpAndReleasesAppGroupLock() throws {
    let baseDate = Date(timeIntervalSince1970: 1_800_000_000)
    let clock = MutableClock(baseDate.addingTimeInterval(1_200))
    let storage = InMemoryCredentialStorage()
    let lockURL = tempDir.appendingPathComponent("shared/outpost-auth-store.lock")
    let guardMock = ControllableBackgroundGuard()

    let httpEntered = DispatchSemaphore(value: 0)
    let httpCancelled = DispatchSemaphore(value: 0)
    let httpClient = StubHttpClient(cancellable: { _, cancelToken in
      cancelToken?.onCancel {
        httpCancelled.signal()
      }
      httpEntered.signal()
      httpCancelled.wait()
      throw URLError(.cancelled)
    })

    let store = OutpostAuthStoreCore(
      lock: AppGroupFileLock(lockFileURL: lockURL),
      credentialStorage: storage,
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: tempDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: tempDir),
      httpClient: httpClient,
      backgroundActivityGuard: guardMock,
      clock: { clock.now() },
      generateAttemptId: { "attempt-bg-expired" }
    )
    try store.saveCredentials(makeRecord(expiresAt: baseDate.addingTimeInterval(900)))

    let resultBox = ValueBox<RefreshResult?>(nil)
    let done = DispatchSemaphore(value: 0)
    DispatchQueue(label: "test.bg.expire", qos: .default).async {
      resultBox.set(store.refresh())
      done.signal()
    }

    httpEntered.wait()
    // Simulate iOS expiring the background assertion while HTTP is in flight.
    guardMock.triggerExpiration()
    done.wait()

    if case .transientError(_, _, let code) = resultBox.get() {
      XCTAssertEqual(code, "background_expired")
    } else {
      XCTFail("Expected transientError(background_expired), got \(String(describing: resultBox.get()))")
    }

    // Credentials and pending_attempt_id must stay intact, and App Group flock must be released.
    XCTAssertEqual(storage.peek()?.pendingAttemptId, "attempt-bg-expired")
    let secondLock = AppGroupFileLock(lockFileURL: lockURL)
    let reacquired = try secondLock.withLock { true }
    XCTAssertTrue(reacquired)
  }

  func testSignInMarkerPersistsOptionalUserIdAcrossRefreshesAndClearsOnSignOut() throws {
    let baseDate = Date(timeIntervalSince1970: 1_800_000_000)
    let clock = MutableClock(baseDate)
    let markerStorage = FileSignInMarkerStorage(directoryURL: tempDir)
    let httpClient = StubHttpClient { _ in
      AuthHttpResponse(
        statusCode: 200,
        body: Data(#"{"token_type":"Bearer","access_token":"at_refreshed","refresh_token":"rt_refreshed","expires_in":900,"family_id":"oaf_01IOSFAMILY"}"#.utf8)
      )
    }
    let store = OutpostAuthStoreCore(
      lock: AppGroupFileLock(directoryURL: tempDir),
      credentialStorage: InMemoryCredentialStorage(),
      signInMarkerStorage: markerStorage,
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: tempDir),
      httpClient: httpClient,
      clock: { clock.now() },
      generateAttemptId: { "attempt-uid-1" }
    )

    // Updating user_id while signed out is a safe no-op and never creates a signed-in marker.
    try store.updateSignInMarkerUserId("usr_before_signin")
    XCTAssertEqual(store.getSignInMarker(), .signedOut)

    try store.saveCredentials(makeRecord(expiresAt: baseDate.addingTimeInterval(300)))
    XCTAssertEqual(store.getSignInMarker().signedIn, true)
    XCTAssertNil(store.getSignInMarker().userId)

    try store.updateSignInMarkerUserId("usr_alice")
    let updatedMarker = store.getSignInMarker()
    XCTAssertEqual(updatedMarker.signedIn, true)
    XCTAssertEqual(updatedMarker.userId, "usr_alice")
    XCTAssertEqual(updatedMarker.toDictionary()["userId"] as? String, "usr_alice")

    // Verify canonical snake_case `user_id` key in outpost-signed-in-marker.json on disk.
    let rawJson = try String(contentsOf: markerStorage.fileURL, encoding: .utf8)
    XCTAssertTrue(rawJson.contains("\"user_id\":\"usr_alice\""), "Expected user_id in JSON: \(rawJson)")

    // Routine token refresh preserves user_id for the same (instanceUrl, familyId).
    clock.advance(by: 600)
    let refreshResult = store.refresh()
    guard case .ok(let accessToken, _, _) = refreshResult else {
      return XCTFail("Expected .ok refresh, got \(refreshResult)")
    }
    XCTAssertEqual(accessToken, "at_refreshed")
    XCTAssertEqual(store.getSignInMarker().userId, "usr_alice")

    // Sign-out clears marker completely.
    try store.clearCredentials()
    XCTAssertEqual(store.getSignInMarker(), .signedOut)
    try store.updateSignInMarkerUserId("usr_after_signout")
    XCTAssertEqual(store.getSignInMarker(), .signedOut)
  }

  func testSharedMetadataStoresCapabilitiesAppLockAndDriveFoldersSeparatelyWithoutAffectingSignInState() throws {
    let baseDate = Date(timeIntervalSince1970: 1_800_000_000)
    let clock = MutableClock(baseDate)
    let metaDir = tempDir.appendingPathComponent("outpost-shared-meta", isDirectory: true)
    let sharedMeta = FileSharedMetadataStorage(directoryURL: metaDir)
    let httpMode = ValueBox<String>("app_too_old")
    let httpClient = StubHttpClient { _ in
      if httpMode.get() == "app_too_old" {
        return AuthHttpResponse(
          statusCode: 426,
          body: Data(#"{"error":"app_too_old","min_mobile_protocol_revision":2}"#.utf8)
        )
      }
      return AuthHttpResponse(
        statusCode: 400,
        body: Data(#"{"error":"invalid_grant","error_description":"revoked"}"#.utf8)
      )
    }
    let store = OutpostAuthStoreCore(
      lock: AppGroupFileLock(directoryURL: tempDir),
      credentialStorage: InMemoryCredentialStorage(),
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: tempDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: tempDir),
      sharedMetadataStorage: sharedMeta,
      httpClient: httpClient,
      clock: { clock.now() },
      generateAttemptId: { "attempt-meta-1" }
    )

    // Defaults when absent.
    XCTAssertNil(store.getSharedCapabilities())
    XCTAssertEqual(store.getSharedAppLock(), SharedAppLockMetadata(appLockEnabled: false))
    XCTAssertNil(store.getSharedDriveFolderSnapshot())

    // Writing non-auth metadata while signed out must NEVER mark the device signed in.
    let caps = SharedCapabilitiesMetadata(
      instanceUrl: "https://outpost.example.com",
      capabilities: ["drive_write_etag", "scratchpad_append"],
      serverVersion: "1.0.5",
      updatedAt: "2026-12-22T00:00:00.000Z"
    )
    let lockMeta = SharedAppLockMetadata(appLockEnabled: true, updatedAt: "2026-12-22T00:00:00.000Z")
    let folders = SharedDriveFolderSnapshot(
      instanceUrl: "https://outpost.example.com",
      userId: "usr_alice",
      folders: [
        SharedDriveFolderEntry(id: "fld_1", name: "Projects", parentId: nil, path: "/Projects"),
        SharedDriveFolderEntry(id: "fld_2", name: "Taxes", parentId: "fld_1", path: "/Projects/Taxes"),
      ],
      lastUsedFolderId: "fld_2",
      updatedAt: "2026-12-22T00:00:00.000Z"
    )
    try store.setSharedCapabilities(caps)
    try store.setSharedAppLock(lockMeta)
    try store.setSharedDriveFolderSnapshot(folders)

    XCTAssertEqual(store.getSignInMarker(), .signedOut)
    XCTAssertEqual(store.getSharedCapabilities(), caps)
    XCTAssertTrue(store.getSharedCapabilities()?.hasCapability("drive_write_etag") == true)
    XCTAssertEqual(store.getSharedAppLock(), lockMeta)
    XCTAssertEqual(store.getSharedDriveFolderSnapshot(), folders)

    // Verify all metadata files are excluded from backup.
    for url in [metaDir, sharedMeta.capabilitiesFileURL, sharedMeta.appLockFileURL, sharedMeta.driveFoldersFileURL] {
      let values = try url.resourceValues(forKeys: [.isExcludedFromBackupKey])
      XCTAssertEqual(values.isExcludedFromBackup, true, "Expected backup exclusion for \(url.lastPathComponent)")
    }

    // app_too_old preserves shared metadata alongside credentials.
    try store.saveCredentials(makeRecord(expiresAt: baseDate.addingTimeInterval(-60)))
    if case .appTooOld = store.refresh() {
      // expected
    } else {
      XCTFail("Expected app_too_old")
    }
    XCTAssertEqual(store.getSharedCapabilities(), caps)
    XCTAssertEqual(store.getSharedAppLock().appLockEnabled, true)
    XCTAssertEqual(store.getSharedDriveFolderSnapshot(), folders)

    // Definitive invalid_grant clears credentials, marker, AND all shared metadata.
    httpMode.set("invalid_grant")
    if case .terminalRejected = store.refresh() {
      // expected
    } else {
      XCTFail("Expected terminalRejected")
    }
    XCTAssertNil(store.getSharedCapabilities())
    XCTAssertEqual(store.getSharedAppLock().appLockEnabled, false)
    XCTAssertNil(store.getSharedDriveFolderSnapshot())

    // Re-populate and verify explicit clearCredentials() also wipes all shared metadata.
    try store.saveCredentials(makeRecord(expiresAt: baseDate.addingTimeInterval(900)))
    try store.setSharedCapabilities(caps)
    try store.setSharedAppLock(lockMeta)
    try store.setSharedDriveFolderSnapshot(folders)
    try store.clearCredentials()
    XCTAssertNil(store.getSharedCapabilities())
    XCTAssertEqual(store.getSharedAppLock().appLockEnabled, false)
    XCTAssertNil(store.getSharedDriveFolderSnapshot())
  }

  func testClearCredentialsAndClearShareHandoffWipeCapturesAndDriveFoldersSnapshot() throws {
    let dir = tempDir.appendingPathComponent("share-handoff-wipe", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)

    let metaDir = dir.appendingPathComponent("outpost-shared-meta", isDirectory: true)
    let handoffDir = dir.appendingPathComponent("outpost-handoff", isDirectory: true)
    let capturesDir = handoffDir.appendingPathComponent("captures", isDirectory: true)
    let filesDir = handoffDir.appendingPathComponent("files/cap_1", isDirectory: true)
    try FileManager.default.createDirectory(at: capturesDir, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: filesDir, withIntermediateDirectories: true)

    let captureFile = capturesDir.appendingPathComponent("cap_1.json")
    let stagedFile = filesDir.appendingPathComponent("photo.jpg")
    try Data("{\"captureId\":\"cap_1\"}".utf8).write(to: captureFile)
    try Data("img-bytes".utf8).write(to: stagedFile)

    let sharedMeta = FileSharedMetadataStorage(
      directoryURL: metaDir,
      shareHandoffDirectoryURL: handoffDir
    )
    let store = OutpostAuthStoreCore(
      lock: AppGroupFileLock(directoryURL: dir),
      credentialStorage: InMemoryCredentialStorage(),
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: dir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: dir),
      sharedMetadataStorage: sharedMeta
    )

    try store.saveCredentials(makeRecord(expiresAt: Date().addingTimeInterval(900)))
    try store.setSharedDriveFolderSnapshot(
      SharedDriveFolderSnapshot(
        instanceUrl: "https://outpost.example.com",
        userId: "usr_alice",
        folders: [SharedDriveFolderEntry(id: "fld_1", name: "Receipts", parentId: nil, path: "/Receipts")],
        lastUsedFolderId: "fld_1",
        updatedAt: "2026-12-22T09:00:00.000Z"
      )
    )

    try store.clearCredentials()

    XCTAssertNil(store.getSharedDriveFolderSnapshot())
    XCTAssertFalse(FileManager.default.fileExists(atPath: captureFile.path))
    XCTAssertFalse(FileManager.default.fileExists(atPath: stagedFile.path))
    XCTAssertFalse(FileManager.default.fileExists(atPath: handoffDir.path))

    // Direct clearShareHandoff() also wipes captures independently.
    try FileManager.default.createDirectory(at: capturesDir, withIntermediateDirectories: true)
    try Data("{\"captureId\":\"cap_2\"}".utf8).write(to: captureFile)
    try store.clearShareHandoff()
    XCTAssertFalse(FileManager.default.fileExists(atPath: handoffDir.path))
  }
}

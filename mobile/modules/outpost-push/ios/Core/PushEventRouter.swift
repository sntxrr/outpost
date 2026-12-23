import Foundation

#if canImport(OutpostAuthStoreCore)
import OutpostAuthStoreCore
#elseif canImport(OutpostAuthStore)
import OutpostAuthStore
#endif

public enum PushAPNsEnvironmentDetector {
  public static var defaultIsDebugBuild: Bool {
    #if DEBUG
    return true
    #else
    return false
    #endif
  }

  /// Detects APNs environment (`development` vs `production`) from the embedded
  /// iOS provisioning profile's `Entitlements.aps-environment` entry, falling
  /// back to build configuration when `embedded.mobileprovision` is absent
  /// (App Store builds strip it and always use `production`).
  public static func detect(
    bundle: Bundle = .main,
    isDebugBuild: Bool = PushAPNsEnvironmentDetector.defaultIsDebugBuild
  ) -> ApnsEnvironment {
    let data: Data?
    if let path = bundle.path(forResource: "embedded", ofType: "mobileprovision") {
      data = try? Data(contentsOf: URL(fileURLWithPath: path))
    } else {
      data = nil
    }
    return detect(mobileProvisionData: data, isDebugBuild: isDebugBuild)
  }

  public static func detect(
    mobileProvisionData: Data?,
    isDebugBuild: Bool
  ) -> ApnsEnvironment {
    if let data = mobileProvisionData,
       let env = parseEntitlementEnvironment(from: data) {
      return env
    }
    return isDebugBuild ? .development : .production
  }

  /// Converts raw APNs device token bytes into Apple's canonical lowercase hex string.
  public static func hexEncodeToken(_ tokenData: Data) -> String {
    tokenData.map { String(format: "%02x", $0) }.joined()
  }

  private static func parseEntitlementEnvironment(from data: Data) -> ApnsEnvironment? {
    let startMarker = Data("<plist".utf8)
    let endMarker = Data("</plist>".utf8)
    guard let startRange = data.range(of: startMarker),
          let endRange = data.range(of: endMarker, in: startRange.lowerBound..<data.endIndex) else {
      return nil
    }
    let plistSlice = data[startRange.lowerBound..<endRange.upperBound]
    guard let rawObject = try? PropertyListSerialization.propertyList(
      from: Data(plistSlice),
      options: [],
      format: nil
    ),
          let plist = rawObject as? [String: Any],
          let entitlements = plist["Entitlements"] as? [String: Any],
          let rawEnv = (entitlements["aps-environment"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() else {
      return nil
    }
    return ApnsEnvironment(rawValue: rawEnv)
  }
}

private final class OnceTokenCompletion: @unchecked Sendable {
  private let lock = NSLock()
  private var done = false
  private let completion: @Sendable (PushTokenStatus) -> Void

  init(_ completion: @escaping @Sendable (PushTokenStatus) -> Void) {
    self.completion = completion
  }

  func resolve(_ status: PushTokenStatus) {
    lock.lock()
    if done {
      lock.unlock()
      return
    }
    done = true
    lock.unlock()
    completion(status)
  }
}

/// Thread-safe coordinator between `OutpostPushAppDelegateSubscriber` (APNs token,
/// registration errors, foreground suppression, cold-launch & warm notification
/// taps) and `OutpostPushModule` (Expo JS bridge).
public final class PushEventRouter: @unchecked Sendable {
  public typealias EventSink = @Sendable ([String: Any]) -> Void

  private struct PendingTokenWaiter {
    let id: UUID
    let resolve: @Sendable (PushTokenStatus) -> Void
  }

  private let lock = NSLock()
  private let clock: @Sendable () -> Date
  private var apnsToken: String?
  private var apnsEnvironment: ApnsEnvironment
  private var lastApnsFailure: PushTokenFailure?
  private var initialTap: [String: Any]?
  private var onForegroundAlert: EventSink?
  private var onNotificationTap: EventSink?
  private var onChallengeVerified: EventSink?
  private var onPushToken: EventSink?
  private var onPushTokenError: EventSink?
  private var pendingTokenWaiters: [PendingTokenWaiter] = []

  public init(
    apnsEnvironment: ApnsEnvironment = PushAPNsEnvironmentDetector.detect(),
    clock: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.apnsEnvironment = apnsEnvironment
    self.clock = clock
  }

  public func setEventSink(
    onForegroundAlert: EventSink?,
    onNotificationTap: EventSink?,
    onChallengeVerified: EventSink? = nil,
    onPushToken: EventSink? = nil,
    onPushTokenError: EventSink? = nil
  ) {
    lock.lock()
    self.onForegroundAlert = onForegroundAlert
    self.onNotificationTap = onNotificationTap
    self.onChallengeVerified = onChallengeVerified
    self.onPushToken = onPushToken
    self.onPushTokenError = onPushTokenError
    lock.unlock()
  }

  public func updateApnsToken(_ tokenData: Data) {
    let hex = PushAPNsEnvironmentDetector.hexEncodeToken(tokenData)
    updateApnsTokenHex(hex)
  }

  public func updateApnsTokenHex(_ tokenHex: String) {
    let trimmed = tokenHex.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }

    let info: PushTokenInfo
    let tokenSink: EventSink?
    let waiters: [PendingTokenWaiter]
    lock.lock()
    apnsToken = trimmed
    lastApnsFailure = nil
    info = PushTokenInfo(
      platform: .ios,
      token: trimmed,
      apnsEnvironment: apnsEnvironment
    )
    tokenSink = onPushToken
    waiters = pendingTokenWaiters
    pendingTokenWaiters.removeAll()
    lock.unlock()

    let status = PushTokenStatus.ok(info)
    for waiter in waiters {
      waiter.resolve(status)
    }
    tokenSink?(info.toDictionary())
  }

  public func recordApnsRegistrationError(_ error: Error) {
    let failure = PushAPNsErrorClassifier.classify(error)

    let errorSink: EventSink?
    let waiters: [PendingTokenWaiter]
    lock.lock()
    if apnsToken == nil {
      lastApnsFailure = failure
    }
    errorSink = onPushTokenError
    waiters = pendingTokenWaiters
    pendingTokenWaiters.removeAll()
    lock.unlock()

    let status = PushTokenStatus.unavailable(failure)
    for waiter in waiters {
      waiter.resolve(status)
    }
    errorSink?(failure.toDictionary())
  }

  public func handleChallengeVerified(deviceId: String) {
    let trimmed = deviceId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }

    lock.lock()
    let sink = onChallengeVerified
    lock.unlock()

    sink?([
      "deviceId": trimmed,
      "verifiedAt": OutpostAuthStoreCore.formatISO8601(clock()),
    ])
  }

  public func getApnsEnvironment() -> ApnsEnvironment {
    lock.lock()
    defer { lock.unlock() }
    return apnsEnvironment
  }

  public func getPushTokenInfo() -> PushTokenInfo? {
    lock.lock()
    defer { lock.unlock() }
    guard let apnsToken, !apnsToken.isEmpty else {
      return nil
    }
    return PushTokenInfo(
      platform: .ios,
      token: apnsToken,
      apnsEnvironment: apnsEnvironment
    )
  }

  public func getPushTokenStatus() -> PushTokenStatus {
    lock.lock()
    defer { lock.unlock() }
    if let apnsToken, !apnsToken.isEmpty {
      return .ok(
        PushTokenInfo(
          platform: .ios,
          token: apnsToken,
          apnsEnvironment: apnsEnvironment
        )
      )
    }
    if let lastApnsFailure {
      return .unavailable(lastApnsFailure)
    }
    return .unavailable(
      PushTokenFailure(
        reason: .apnsTokenPending,
        permanent: false,
        message: "Waiting for Apple Push Notification service token."
      )
    )
  }

  /// Re-invokes APNs registration (`UIApplication.shared.registerForRemoteNotifications()`)
  /// on manual retry when no token is cached yet, resolving as soon as APNs answers
  /// or falling back cleanly after `timeoutSeconds`.
  public func requestApnsTokenRegistration(
    timeoutSeconds: TimeInterval = 5,
    triggerRegistration: @escaping @Sendable () -> Void,
    completion: @escaping @Sendable (PushTokenStatus) -> Void
  ) {
    let waiterId = UUID()
    let once = OnceTokenCompletion(completion)
    let previousFailure: PushTokenFailure?

    lock.lock()
    if let apnsToken, !apnsToken.isEmpty {
      let info = PushTokenInfo(
        platform: .ios,
        token: apnsToken,
        apnsEnvironment: apnsEnvironment
      )
      lock.unlock()
      once.resolve(.ok(info))
      return
    }
    previousFailure = lastApnsFailure
    pendingTokenWaiters.append(
      PendingTokenWaiter(id: waiterId, resolve: { status in
        once.resolve(status)
      })
    )
    lock.unlock()

    let clampedTimeout = max(0.05, timeoutSeconds)
    DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + clampedTimeout) { [weak self] in
      if let self {
        self.lock.lock()
        self.pendingTokenWaiters.removeAll { $0.id == waiterId }
        if let apnsToken = self.apnsToken, !apnsToken.isEmpty {
          let info = PushTokenInfo(
            platform: .ios,
            token: apnsToken,
            apnsEnvironment: self.apnsEnvironment
          )
          self.lock.unlock()
          once.resolve(.ok(info))
          return
        }
        let currentFailure = self.lastApnsFailure ?? previousFailure
        self.lock.unlock()

        if let currentFailure {
          once.resolve(.unavailable(currentFailure))
          return
        }
      }
      once.resolve(
        .unavailable(
          PushTokenFailure(
            reason: .apnsRegistrationFailed,
            permanent: false,
            message: "Timed out waiting for Apple Push Notification service."
          )
        )
      )
    }

    triggerRegistration()
  }

  public static func silentOperation(from userInfo: [AnyHashable: Any]) -> String? {
    guard let op = (userInfo["op"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
          op == "challenge" || op == "sweep" else {
      return nil
    }
    return op
  }

  /// Identifies remote Outpost zero-content push alerts (hydrated or fallback)
  /// strictly by a valid `prf_...` `reference` or `op_...` `collapse_id` so
  /// local notifications scheduled via `expo-notifications` (such as Wave 1's
  /// `outpost-waiting-mail-send:` queued-mail reminder or Wave 4 local reminder
  /// alerts) are never intercepted.
  public static func isOutpostRemotePush(userInfo: [AnyHashable: Any]) -> Bool {
    if let ref = (userInfo["reference"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
       PushReferenceValidator.isValidReference(ref) {
      return true
    }
    if let collapseId = (userInfo["collapse_id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
       PushReferenceValidator.isValidCollapseID(collapseId) {
      return true
    }
    return false
  }

  /// Captures a cold-launch remote push payload from
  /// `UIApplication.LaunchOptionsKey.remoteNotification` when present and non-silent.
  public func recordLaunchRemoteNotification(userInfo: [AnyHashable: Any]) {
    guard Self.silentOperation(from: userInfo) == nil else { return }
    guard Self.isOutpostRemotePush(userInfo: userInfo) else { return }

    let apsAlert = extractApsAlert(from: userInfo)
    var payload = buildNotificationPayload(
      title: apsAlert.title,
      body: apsAlert.body,
      userInfo: userInfo
    )
    payload["launchMode"] = PushLaunchMode.coldLaunch.rawValue
    payload["tappedAt"] = OutpostAuthStoreCore.formatISO8601(clock())

    lock.lock()
    if initialTap == nil {
      initialTap = payload
    }
    lock.unlock()
  }

  /// Handles a notification tap from `UNUserNotificationCenterDelegate.didReceive`.
  /// Buffers as `cold_launch` when JS listeners have not attached yet; otherwise
  /// clears any buffered launch payload (preventing double-routing) and emits
  /// immediately as `warm_tap`.
  public func handleNotificationTap(
    notificationId: String?,
    title: String?,
    body: String?,
    userInfo: [AnyHashable: Any]
  ) {
    guard Self.silentOperation(from: userInfo) == nil else { return }

    var payload = buildNotificationPayload(title: title, body: body, userInfo: userInfo)
    if let notificationId = nonEmpty(notificationId) {
      payload["notificationId"] = notificationId
    }
    payload["tappedAt"] = OutpostAuthStoreCore.formatISO8601(clock())

    let sink: EventSink?
    lock.lock()
    sink = onNotificationTap
    if sink == nil {
      payload["launchMode"] = PushLaunchMode.coldLaunch.rawValue
      initialTap = payload
      lock.unlock()
      return
    }
    // Clear any launchOptions buffer so a cold launch whose JS listener attached
    // before `didReceive` cannot route the same notification twice.
    initialTap = nil
    payload["launchMode"] = PushLaunchMode.warmTap.rawValue
    lock.unlock()

    sink?(payload)
  }

  /// Consumes and returns the buffered cold-launch tap event at most once.
  public func consumeInitialNotificationTap() -> [String: Any]? {
    lock.lock()
    defer { lock.unlock() }
    let tap = initialTap
    initialTap = nil
    return tap
  }

  /// Clears any buffered cold-launch tap (e.g. on sign-out wipe).
  public func clearInitialNotificationTap() {
    lock.lock()
    initialTap = nil
    lock.unlock()
  }

  /// Emits an in-app foreground alert event when a JS foreground listener is
  /// attached. Returns `true` if delivered to JS (caller should suppress the OS
  /// banner), or `false` if no listener is attached (caller should let iOS
  /// present the notification normally so it is never silently lost).
  @discardableResult
  public func handleForegroundNotification(
    title: String?,
    body: String?,
    userInfo: [AnyHashable: Any]
  ) -> Bool {
    guard Self.silentOperation(from: userInfo) == nil else { return false }

    lock.lock()
    let sink = onForegroundAlert
    lock.unlock()

    guard let sink else {
      return false
    }

    var payload = buildNotificationPayload(title: title, body: body, userInfo: userInfo)
    payload["receivedAt"] = OutpostAuthStoreCore.formatISO8601(clock())
    sink(payload)
    return true
  }

  private func buildNotificationPayload(
    title: String?,
    body: String?,
    userInfo: [AnyHashable: Any]
  ) -> [String: Any] {
    let apsAlert = extractApsAlert(from: userInfo)
    var payload: [String: Any] = [:]

    if let reference = stringField(userInfo, keys: ["reference"]) {
      payload["reference"] = reference
    }
    if let collapseId = stringField(userInfo, keys: ["collapse_id", "collapseId"]) {
      payload["collapseId"] = collapseId
    }
    if let eventType = stringField(userInfo, keys: ["event_type", "eventType"]) {
      payload["eventType"] = eventType
    }
    if let effectiveTitle = nonEmpty(title) ?? apsAlert.title {
      payload["title"] = effectiveTitle
    }
    if let effectiveBody = nonEmpty(body) ?? apsAlert.body {
      payload["body"] = effectiveBody
    }
    if let url = stringField(userInfo, keys: ["url"]) {
      payload["url"] = url
    }
    if let rawTargetKind = stringField(userInfo, keys: ["target_kind", "targetKind"]),
       let normalizedKind = PushTargetKindNormalizer.normalizeForBridge(rawTargetKind) {
      payload["targetKind"] = normalizedKind
    }
    if let targetId = stringField(userInfo, keys: ["target_id", "targetId"]) {
      payload["targetId"] = targetId
    }
    if let occurrence = stringField(userInfo, keys: ["occurrence"]) {
      payload["occurrence"] = occurrence
    }
    if let outpostTag = stringField(userInfo, keys: ["outpost_tag", "outpostTag"]) {
      payload["outpostTag"] = outpostTag
    }
    if let isFallback = userInfo["is_fallback"] as? Bool {
      payload["isFallback"] = isFallback
    } else if let isFallback = userInfo["isFallback"] as? Bool {
      payload["isFallback"] = isFallback
    }

    return payload
  }

  private func extractApsAlert(from userInfo: [AnyHashable: Any]) -> (title: String?, body: String?) {
    guard let aps = userInfo["aps"] as? [AnyHashable: Any] else {
      return (nil, nil)
    }
    if let alertDict = aps["alert"] as? [AnyHashable: Any] {
      return (nonEmpty(alertDict["title"] as? String), nonEmpty(alertDict["body"] as? String))
    }
    if let alertBody = aps["alert"] as? String {
      return (nil, nonEmpty(alertBody))
    }
    return (nil, nil)
  }

  private func stringField(_ userInfo: [AnyHashable: Any], keys: [String]) -> String? {
    for key in keys {
      if let value = nonEmpty(userInfo[key] as? String) {
        return value
      }
    }
    return nil
  }

  private func nonEmpty(_ value: String?) -> String? {
    guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
      return nil
    }
    return trimmed
  }
}

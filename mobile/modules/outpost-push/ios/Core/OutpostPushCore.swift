import Foundation

#if canImport(OutpostAuthStoreCore)
import OutpostAuthStoreCore
#elseif canImport(OutpostAuthStore)
import OutpostAuthStore
#endif

public enum SilentPushHandleOutcome: Equatable, Sendable {
  case ignored
  case challenge(ChallengeHandleOutcome)
  case sweep(SweepDeliveredResult)
}

/// Shared app-target native push coordinator owned by the main iOS app
/// (`OutpostPushModule` + `OutpostPushAppDelegateSubscriber`), uniting
/// `OutpostAuthStoreCore`, ECDSA P-256 Keychain signing, Instance-bound
/// challenge verification, delivered notification sweeping, and tap/foreground
/// event routing.
public final class OutpostPushCore: @unchecked Sendable {
  public static let shared: OutpostPushCore = OutpostPushCore.fromBundle()

  public let authStore: OutpostAuthStoreCore
  public let keyStore: PushDeviceKeyStore
  public let pendingChallengeStore: PushPendingChallengeStore
  public let challengeHandler: PushChallengeHandler
  public let deliveredSweeper: PushDeliveredSweeper
  public let notificationCenter: DeliveredNotificationCenter
  public let eventRouter: PushEventRouter

  public init(
    authStore: OutpostAuthStoreCore,
    keyStore: PushDeviceKeyStore,
    pendingChallengeStore: PushPendingChallengeStore,
    notificationCenter: DeliveredNotificationCenter = SystemDeliveredNotificationCenter(),
    httpClient: PushHttpClient = URLSessionPushHttpClient(
      timeoutSeconds: PushNotificationHydrator.hydrationTimeoutSeconds
    ),
    eventRouter: PushEventRouter = PushEventRouter(),
    timezoneIdentifier: String = TimeZone.current.identifier,
    clock: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.authStore = authStore
    self.keyStore = keyStore
    self.pendingChallengeStore = pendingChallengeStore
    self.notificationCenter = notificationCenter
    self.eventRouter = eventRouter
    self.challengeHandler = PushChallengeHandler(
      authStore: authStore,
      keyStore: keyStore,
      pendingStore: pendingChallengeStore,
      httpClient: httpClient,
      onChallengeVerified: { deviceId in
        eventRouter.handleChallengeVerified(deviceId: deviceId)
      },
      clock: clock
    )
    self.deliveredSweeper = PushDeliveredSweeper(
      authStore: authStore,
      notificationCenter: notificationCenter,
      httpClient: httpClient,
      timezoneIdentifier: timezoneIdentifier,
      clock: clock
    )
  }

  public static func fromBundle(_ bundle: Bundle = .main) -> OutpostPushCore {
    let keychainAccessGroup = bundle.object(forInfoDictionaryKey: "OutpostKeychainAccessGroup") as? String
    // Use the tight 6s refresh URLSession auth store for silent push wakeups so
    // background challenge/sweep handlers stay well inside iOS's ~30s budget.
    let authStore = PushNotificationHydrator.makeExtensionAuthStore(bundle: bundle)
    let keyStore = PushDeviceKeyStore(accessGroup: keychainAccessGroup)
    let pendingStore = PushPendingChallengeStore(accessGroup: keychainAccessGroup)
    let eventRouter = PushEventRouter(
      apnsEnvironment: PushAPNsEnvironmentDetector.detect(bundle: bundle)
    )
    return OutpostPushCore(
      authStore: authStore,
      keyStore: keyStore,
      pendingChallengeStore: pendingStore,
      notificationCenter: SystemDeliveredNotificationCenter(),
      httpClient: URLSessionPushHttpClient(
        timeoutSeconds: PushNotificationHydrator.hydrationTimeoutSeconds
      ),
      eventRouter: eventRouter
    )
  }

  public func signRegistration(
    platform: PushPlatform,
    deviceToken: String,
    appId: String
  ) throws -> SignPushRegistrationResult {
    try keyStore.signRegistration(platform: platform, deviceToken: deviceToken, appId: appId)
  }

  public func signChallenge(
    challengeNonce: String,
    deviceToken: String,
    instanceIdHash: String
  ) throws -> SignPushChallengeResult {
    try keyStore.signChallenge(
      challengeNonce: challengeNonce,
      deviceToken: deviceToken,
      instanceIdHash: instanceIdHash
    )
  }

  public func setPendingChallengeContext(_ context: PendingChallengeContext?) throws {
    if let context {
      try pendingChallengeStore.save(context)
    } else {
      challengeHandler.clearBufferedChallenge()
      try pendingChallengeStore.clear()
    }
  }

  @discardableResult
  public func replayBufferedChallengeIfMatched(
    cancelToken: RefreshCancelToken? = nil
  ) -> ChallengeHandleOutcome? {
    challengeHandler.replayBufferedChallengeIfMatched(cancelToken: cancelToken)
  }

  public func getPushTokenInfo() -> PushTokenInfo? {
    eventRouter.getPushTokenInfo()
  }

  public func getPushTokenStatus() -> PushTokenStatus {
    eventRouter.getPushTokenStatus()
  }

  public func requestPushTokenRegistration(
    timeoutSeconds: TimeInterval = 5,
    triggerRegistration: @escaping @Sendable () -> Void,
    completion: @escaping @Sendable (PushTokenStatus) -> Void
  ) {
    eventRouter.requestApnsTokenRegistration(
      timeoutSeconds: timeoutSeconds,
      triggerRegistration: triggerRegistration,
      completion: completion
    )
  }

  public func getApnsEnvironment() -> ApnsEnvironment {
    eventRouter.getApnsEnvironment()
  }

  public func sweepDelivered(cancelToken: RefreshCancelToken? = nil) -> SweepDeliveredResult {
    deliveredSweeper.sweepDelivered(cancelToken: cancelToken)
  }

  @discardableResult
  public func setBadgeCount(_ count: Int) -> Bool {
    notificationCenter.setBadgeCount(max(0, count))
  }

  public func clearAllNotificationsAndBadge() {
    eventRouter.clearInitialNotificationTap()
    deliveredSweeper.clearAllNotificationsAndBadge()
  }

  public func wipeDevicePushKey() throws {
    eventRouter.clearInitialNotificationTap()
    challengeHandler.clearBufferedChallenge()

    var firstError: Error?
    do {
      try keyStore.wipe()
    } catch {
      firstError = error
    }
    do {
      try pendingChallengeStore.clear()
    } catch {
      if firstError == nil {
        firstError = error
      }
    }
    if let firstError {
      throw firstError
    }
  }

  public func consumeInitialNotificationTap() -> [String: Any]? {
    eventRouter.consumeInitialNotificationTap()
  }

  /// Routes incoming APNs background wakes (`challenge`, `sweep`, or visible
  /// new-mail `notify` carrying `"content-available": 1`).
  public func routeRemoteNotification(
    userInfo: [AnyHashable: Any]
  ) -> PushRemoteNotificationRoute {
    PushEventRouter.routeRemoteNotification(from: userInfo)
  }

  /// Routes silent remote APNs payloads (`op: "challenge"` and `op: "sweep"`).
  public func handleSilentRemoteNotification(
    userInfo: [AnyHashable: Any],
    cancelToken: RefreshCancelToken? = nil
  ) -> SilentPushHandleOutcome {
    guard let op = PushEventRouter.silentOperation(from: userInfo) else {
      return .ignored
    }
    switch op {
    case "challenge":
      return .challenge(
        challengeHandler.handleSilentChallenge(userInfo: userInfo, cancelToken: cancelToken)
      )
    case "sweep":
      return .sweep(deliveredSweeper.sweepDelivered(cancelToken: cancelToken))
    default:
      return .ignored
    }
  }
}

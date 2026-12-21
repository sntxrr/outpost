import Foundation

#if canImport(OutpostAuthStoreCore)
import OutpostAuthStoreCore
#elseif canImport(OutpostAuthStore)
import OutpostAuthStore
#endif

public struct HydratedNotificationContent: @unchecked Sendable {
  public let title: String
  public let body: String
  public let threadIdentifier: String
  public let userInfo: [AnyHashable: Any]

  public init(
    title: String,
    body: String,
    threadIdentifier: String,
    userInfo: [AnyHashable: Any]
  ) {
    self.title = title
    self.body = body
    self.threadIdentifier = threadIdentifier
    self.userInfo = userInfo
  }
}

public enum HydrationOutcome: @unchecked Sendable, Equatable {
  case deliver(HydratedNotificationContent)
  case dropSilently

  public static func == (lhs: HydrationOutcome, rhs: HydrationOutcome) -> Bool {
    switch (lhs, rhs) {
    case (.dropSilently, .dropSilently):
      return true
    case (.deliver(let a), .deliver(let b)):
      return a.title == b.title &&
        a.body == b.body &&
        a.threadIdentifier == b.threadIdentifier
    default:
      return false
    }
  }
}

/// Manages one in-flight NSE hydration attempt so `serviceExtensionTimeWillExpire()`
/// cancels the active HTTP task immediately and guarantees `completion` fires at most once.
public final class HydrationSession: @unchecked Sendable {
  private let lock = NSLock()
  private var completed = false
  private let cancelToken: RefreshCancelToken
  private let fallbackContent: HydratedNotificationContent
  private let completion: @Sendable (HydrationOutcome) -> Void

  init(
    cancelToken: RefreshCancelToken,
    fallbackContent: HydratedNotificationContent,
    completion: @escaping @Sendable (HydrationOutcome) -> Void
  ) {
    self.cancelToken = cancelToken
    self.fallbackContent = fallbackContent
    self.completion = completion
  }

  func finish(_ outcome: HydrationOutcome) {
    lock.lock()
    if completed {
      lock.unlock()
      return
    }
    completed = true
    lock.unlock()
    completion(outcome)
  }

  /// Called from `UNNotificationServiceExtension.serviceExtensionTimeWillExpire()`.
  /// Cancels any active network work and delivers the safe generic fallback exactly once.
  public func expire() {
    cancelToken.cancel()
    finish(.deliver(fallbackContent))
  }
}

/// Pure-Swift zero-content notification hydrator used by `OutpostNotificationService`
/// (`UNNotificationServiceExtension`), reusing `OutpostAuthStoreCore`'s shared Keychain
/// (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`) and App Group `flock` refresh lock.
public final class PushNotificationHydrator: @unchecked Sendable {
  public static let refreshTimeoutSeconds: TimeInterval = 6
  public static let hydrationTimeoutSeconds: TimeInterval = 8
  public static let refreshLockTimeoutSeconds: TimeInterval = 3

  /// Compile-time default reflecting `OUTPOST_ENABLE_IOS_NOTIFICATION_FILTERING=1`
  /// (`SWIFT_ACTIVE_COMPILATION_CONDITIONS` sets `OUTPOST_NOTIFICATION_FILTERING` via
  /// `mobile/plugins/with-outpost-identity.js`).
  public static var compiledFilteringEnabled: Bool {
    #if OUTPOST_NOTIFICATION_FILTERING || OUTPOST_ENABLE_IOS_NOTIFICATION_FILTERING
    return true
    #else
    return false
    #endif
  }

  public let authStore: OutpostAuthStoreCore
  public let httpClient: PushHttpClient
  public let filteringEnabled: Bool
  private let timezoneIdentifier: String
  private let clock: @Sendable () -> Date
  private let workQueue: DispatchQueue

  public init(
    authStore: OutpostAuthStoreCore,
    httpClient: PushHttpClient = URLSessionPushHttpClient(
      timeoutSeconds: PushNotificationHydrator.hydrationTimeoutSeconds
    ),
    filteringEnabled: Bool = PushNotificationHydrator.compiledFilteringEnabled,
    timezoneIdentifier: String = TimeZone.current.identifier,
    clock: @escaping @Sendable () -> Date = { Date() },
    workQueue: DispatchQueue = DispatchQueue(
      label: "com.tumbleweedlabs.outpost.push.nse-hydrator",
      qos: .userInitiated,
      attributes: .concurrent
    )
  ) {
    self.authStore = authStore
    self.httpClient = httpClient
    self.filteringEnabled = filteringEnabled
    self.timezoneIdentifier = timezoneIdentifier
    self.clock = clock
    self.workQueue = workQueue
  }

  /// Creates an `OutpostAuthStoreCore` configured from the NSE bundle's Info.plist
  /// (`OutpostAppGroup`, `OutpostKeychainAccessGroup`) with the tight 6-second
  /// refresh `URLSession` timeout required by `<24 MB` NSE constraints.
  public static func makeExtensionAuthStore(
    bundle: Bundle = .main,
    fileManager: FileManager = .default
  ) -> OutpostAuthStoreCore {
    let appGroup = (bundle.object(forInfoDictionaryKey: "OutpostAppGroup") as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let keychainAccessGroup = bundle.object(forInfoDictionaryKey: "OutpostKeychainAccessGroup") as? String

    let appSupportBase =
      fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first ??
      fileManager.temporaryDirectory
    let privateDir = appSupportBase.appendingPathComponent("outpost-auth-store", isDirectory: true)

    let sharedContainerDir: URL
    if let appGroup, !appGroup.isEmpty,
       let groupURL = fileManager.containerURL(forSecurityApplicationGroupIdentifier: appGroup) {
      sharedContainerDir = groupURL.appendingPathComponent("outpost-auth-store", isDirectory: true)
    } else {
      sharedContainerDir = privateDir
    }

    let refreshSession = URLSession(
      configuration: URLSessionPushHttpClient.makeEphemeralConfiguration(
        timeoutSeconds: refreshTimeoutSeconds
      )
    )

    return OutpostAuthStoreCore(
      lock: AppGroupFileLock(directoryURL: sharedContainerDir),
      credentialStorage: KeychainCredentialStorage(accessGroup: keychainAccessGroup),
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: sharedContainerDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: privateDir),
      httpClient: URLSessionAuthHttpClient(session: refreshSession)
    )
  }

  public static func fromBundle(
    _ bundle: Bundle = .main,
    filteringEnabled: Bool = PushNotificationHydrator.compiledFilteringEnabled
  ) -> PushNotificationHydrator {
    PushNotificationHydrator(
      authStore: makeExtensionAuthStore(bundle: bundle),
      httpClient: URLSessionPushHttpClient(timeoutSeconds: hydrationTimeoutSeconds),
      filteringEnabled: filteringEnabled
    )
  }

  /// Starts hydration asynchronously and returns a `HydrationSession` handle whose
  /// `expire()` method can be called from `serviceExtensionTimeWillExpire()`.
  @discardableResult
  public func startHydration(
    userInfo: [AnyHashable: Any],
    completion: @escaping @Sendable (HydrationOutcome) -> Void
  ) -> HydrationSession {
    let cancelToken = RefreshCancelToken()
    let fallback = buildFallbackContent(
      userInfo: userInfo,
      body: PushFallbackBody.openOutpost,
      authExpired: false
    )
    let session = HydrationSession(
      cancelToken: cancelToken,
      fallbackContent: fallback,
      completion: completion
    )
    workQueue.async {
      let outcome = self.hydrate(userInfo: userInfo, cancelToken: cancelToken)
      session.finish(outcome)
    }
    return session
  }

  /// Synchronously hydrates a zero-content push payload and returns either the
  /// populated notification content or `.dropSilently`.
  public func hydrate(
    userInfo: [AnyHashable: Any],
    cancelToken: RefreshCancelToken? = nil
  ) -> HydrationOutcome {
    let rawReference = (userInfo["reference"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let rawEventType = (userInfo["event_type"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    let rawCollapseId = (userInfo["collapse_id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)

    guard PushReferenceValidator.isValidReference(rawReference) else {
      return .deliver(
        buildFallbackContent(
          userInfo: userInfo,
          body: PushFallbackBody.openOutpost,
          authExpired: false
        )
      )
    }

    let tokenOutcome = PushAuthHelper.acquireAccessToken(
      authStore: authStore,
      now: clock(),
      lockTimeoutSeconds: Self.refreshLockTimeoutSeconds
    )

    let instanceUrl: String
    var accessToken: String
    switch tokenOutcome {
    case .ready(let url, let token):
      instanceUrl = url
      accessToken = token
    case .unauthenticated:
      return .deliver(
        buildFallbackContent(
          userInfo: userInfo,
          body: PushFallbackBody.signInRequired,
          authExpired: true
        )
      )
    case .transientFailure:
      return .deliver(
        buildFallbackContent(
          userInfo: userInfo,
          body: PushFallbackBody.openOutpost,
          authExpired: false
        )
      )
    }

    guard let detailURL = buildDetailURL(
      instanceUrl: instanceUrl,
      reference: rawReference,
      eventType: rawEventType
    ) else {
      return .deliver(
        buildFallbackContent(
          userInfo: userInfo,
          body: PushFallbackBody.openOutpost,
          authExpired: false
        )
      )
    }

    var response: PushHttpResponse
    do {
      response = try fetchDetail(url: detailURL, accessToken: accessToken, cancelToken: cancelToken)
    } catch {
      return .deliver(
        buildFallbackContent(
          userInfo: userInfo,
          body: PushFallbackBody.openOutpost,
          authExpired: false
        )
      )
    }

    // Retry once after serialized refresh if the Instance returned 401.
    if response.statusCode == 401 {
      let refreshed = PushAuthHelper.refreshAfterUnauthorized(
        authStore: authStore,
        staleAccessToken: accessToken,
        fallbackInstanceUrl: instanceUrl,
        lockTimeoutSeconds: Self.refreshLockTimeoutSeconds
      )
      switch refreshed {
      case .ready(_, let freshToken):
        accessToken = freshToken
        do {
          response = try fetchDetail(url: detailURL, accessToken: accessToken, cancelToken: cancelToken)
        } catch {
          return .deliver(
            buildFallbackContent(
              userInfo: userInfo,
              body: PushFallbackBody.openOutpost,
              authExpired: false
            )
          )
        }
      case .unauthenticated:
        return .deliver(
          buildFallbackContent(
            userInfo: userInfo,
            body: PushFallbackBody.signInRequired,
            authExpired: true
          )
        )
      case .transientFailure:
        return .deliver(
          buildFallbackContent(
            userInfo: userInfo,
            body: PushFallbackBody.openOutpost,
            authExpired: false
          )
        )
      }
    }

    if response.statusCode == 401 {
      return .deliver(
        buildFallbackContent(
          userInfo: userInfo,
          body: PushFallbackBody.signInRequired,
          authExpired: true
        )
      )
    }

    guard (200...299).contains(response.statusCode) else {
      return .deliver(
        buildFallbackContent(
          userInfo: userInfo,
          body: PushFallbackBody.openOutpost,
          authExpired: false
        )
      )
    }

    guard let detail = try? JSONDecoder().decode(PushNotificationDetail.self, from: response.body) else {
      return .deliver(
        buildFallbackContent(
          userInfo: userInfo,
          body: PushFallbackBody.openOutpost,
          authExpired: false
        )
      )
    }

    if detail.resolved && filteringEnabled {
      return .dropSilently
    }

    let effectiveEventType = !detail.effectiveEventType.isEmpty
      ? detail.effectiveEventType
      : (rawEventType ?? PushEventType.mail.rawValue)
    let fallbackTitle = PushEventType.fallbackTitle(for: effectiveEventType)
    let trimmedTitle = detail.title.trimmingCharacters(in: .whitespacesAndNewlines)
    let finalTitle = trimmedTitle.isEmpty ? fallbackTitle : trimmedTitle
    let finalBody = detail.body

    let effectiveReference = nonEmpty(detail.reference) ?? rawReference
    let effectiveCollapseId = nonEmpty(detail.collapseId) ?? nonEmpty(rawCollapseId)
    let threadIdentifier = effectiveCollapseId ?? nonEmpty(detail.tag) ?? effectiveReference

    var nextUserInfo = userInfo
    nextUserInfo["outpost_tag"] = detail.tag
    nextUserInfo["url"] = detail.url
    nextUserInfo["reference"] = effectiveReference
    nextUserInfo["event_type"] = effectiveEventType
    if let effectiveCollapseId {
      nextUserInfo["collapse_id"] = effectiveCollapseId
    }
    if let targetKind = nonEmpty(detail.targetKind) {
      nextUserInfo["target_kind"] = targetKind
    }
    if let targetId = nonEmpty(detail.targetId) {
      nextUserInfo["target_id"] = targetId
    }
    if let occurrence = nonEmpty(detail.occurrence) {
      nextUserInfo["occurrence"] = occurrence
    }
    nextUserInfo["is_fallback"] = false
    nextUserInfo.removeValue(forKey: "auth_expired")

    return .deliver(
      HydratedNotificationContent(
        title: finalTitle,
        body: finalBody,
        threadIdentifier: threadIdentifier,
        userInfo: nextUserInfo
      )
    )
  }

  public func buildFallbackContent(
    userInfo: [AnyHashable: Any],
    body: String,
    authExpired: Bool
  ) -> HydratedNotificationContent {
    let rawEventType = nonEmpty(userInfo["event_type"] as? String)
    let rawReference = nonEmpty(userInfo["reference"] as? String)
    let rawCollapseId = nonEmpty(userInfo["collapse_id"] as? String)

    let title = PushEventType.fallbackTitle(for: rawEventType)
    let threadIdentifier = rawCollapseId ?? rawReference ?? "outpost-push"

    var nextUserInfo = userInfo
    if let rawEventType {
      nextUserInfo["event_type"] = rawEventType
    }
    if let rawReference {
      nextUserInfo["reference"] = rawReference
    }
    if let rawCollapseId {
      nextUserInfo["collapse_id"] = rawCollapseId
    }
    nextUserInfo["is_fallback"] = true
    if authExpired {
      nextUserInfo["auth_expired"] = true
    } else {
      nextUserInfo.removeValue(forKey: "auth_expired")
    }

    return HydratedNotificationContent(
      title: title,
      body: body,
      threadIdentifier: threadIdentifier,
      userInfo: nextUserInfo
    )
  }

  private func buildDetailURL(instanceUrl: String, reference: String, eventType: String?) -> URL? {
    var queryItems: [URLQueryItem] = []
    if let eventType = nonEmpty(eventType), PushEventType(rawValue: eventType) != nil {
      queryItems.append(URLQueryItem(name: "type", value: eventType))
    }
    let encodedRef = reference.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? reference
    return PushInstanceURLResolver.resolve(
      instanceUrl: instanceUrl,
      apiPath: "/api/v1/push/notifications/\(encodedRef)",
      queryItems: queryItems
    )
  }

  private func fetchDetail(
    url: URL,
    accessToken: String,
    cancelToken: RefreshCancelToken?
  ) throws -> PushHttpResponse {
    var headers: [String: String] = [
      "Authorization": "Bearer \(accessToken)",
      "Accept": "application/json",
      "X-Outpost-Mobile-Protocol": String(RefreshOptions.defaultProtocolRevision),
    ]
    if !timezoneIdentifier.isEmpty {
      headers["X-Outpost-Timezone"] = timezoneIdentifier
    }
    return try httpClient.send(
      PushHttpRequest(method: "GET", url: url, headers: headers),
      cancelToken: cancelToken
    )
  }

  private func nonEmpty(_ value: String?) -> String? {
    guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
      return nil
    }
    return trimmed
  }
}

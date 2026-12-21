import Foundation
import UserNotifications

#if canImport(OutpostAuthStoreCore)
import OutpostAuthStoreCore
#elseif canImport(OutpostAuthStore)
import OutpostAuthStore
#endif

public struct DeliveredPushNotification: @unchecked Sendable {
  public let identifier: String
  public let userInfo: [AnyHashable: Any]

  public init(identifier: String, userInfo: [AnyHashable: Any]) {
    self.identifier = identifier
    self.userInfo = userInfo
  }

  public var reference: String? {
    guard let raw = (userInfo["reference"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
          PushReferenceValidator.isValidReference(raw) else {
      return nil
    }
    return raw
  }
}

/// Seam over `UNUserNotificationCenter` so `PushDeliveredSweeper` can be tested
/// deterministically on macOS without a signed notification center bundle.
public protocol DeliveredNotificationCenter: Sendable {
  func getDeliveredNotifications() -> [DeliveredPushNotification]
  func removeDeliveredNotifications(withIdentifiers identifiers: [String])
  func removeAllDeliveredNotifications()
  @discardableResult
  func setBadgeCount(_ count: Int) -> Bool
}

public final class SystemDeliveredNotificationCenter: DeliveredNotificationCenter, @unchecked Sendable {
  private let center: UNUserNotificationCenter

  public init(center: UNUserNotificationCenter = .current()) {
    self.center = center
  }

  public func getDeliveredNotifications() -> [DeliveredPushNotification] {
    let semaphore = DispatchSemaphore(value: 0)
    let box = DeliveredBox()
    center.getDeliveredNotifications { notifications in
      box.items = notifications.map { notification in
        DeliveredPushNotification(
          identifier: notification.request.identifier,
          userInfo: notification.request.content.userInfo
        )
      }
      semaphore.signal()
    }
    semaphore.wait()
    return box.items
  }

  public func removeDeliveredNotifications(withIdentifiers identifiers: [String]) {
    guard !identifiers.isEmpty else { return }
    center.removeDeliveredNotifications(withIdentifiers: identifiers)
  }

  public func removeAllDeliveredNotifications() {
    center.removeAllDeliveredNotifications()
  }

  @discardableResult
  public func setBadgeCount(_ count: Int) -> Bool {
    let clamped = max(0, count)
    let semaphore = DispatchSemaphore(value: 0)
    let box = BoolBox()
    center.setBadgeCount(clamped) { error in
      box.value = (error == nil)
      semaphore.signal()
    }
    semaphore.wait()
    return box.value
  }
}

private final class DeliveredBox: @unchecked Sendable {
  var items: [DeliveredPushNotification] = []
}

private final class BoolBox: @unchecked Sendable {
  var value: Bool = false
}

/// Inspects delivered iOS notifications carrying random `prf_...` references,
/// checks them in batches of at most 200 against
/// `POST /api/v1/push/notifications/status`, removes resolved identifiers, and
/// applies the returned OS badge count via `setBadgeCount`.
public final class PushDeliveredSweeper: @unchecked Sendable {
  public static let maxStatusBatchSize = 200

  private struct StatusRequestBody: Encodable {
    let references: [String]
  }

  public let authStore: OutpostAuthStoreCore
  public let notificationCenter: DeliveredNotificationCenter
  public let httpClient: PushHttpClient
  private let timezoneIdentifier: String
  private let clock: @Sendable () -> Date

  public init(
    authStore: OutpostAuthStoreCore,
    notificationCenter: DeliveredNotificationCenter = SystemDeliveredNotificationCenter(),
    httpClient: PushHttpClient = URLSessionPushHttpClient(
      timeoutSeconds: PushNotificationHydrator.hydrationTimeoutSeconds
    ),
    timezoneIdentifier: String = TimeZone.current.identifier,
    clock: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.authStore = authStore
    self.notificationCenter = notificationCenter
    self.httpClient = httpClient
    self.timezoneIdentifier = timezoneIdentifier
    self.clock = clock
  }

  public func sweepDelivered(cancelToken: RefreshCancelToken? = nil) -> SweepDeliveredResult {
    if cancelToken?.isCancelled == true {
      return SweepDeliveredResult(
        status: .error,
        checkedCount: 0,
        removedCount: 0,
        badge: nil,
        message: "Sweep cancelled due to background time budget."
      )
    }

    let delivered = notificationCenter.getDeliveredNotifications()
    var identifiersByRef: [String: [String]] = [:]
    var orderedRefs: [String] = []

    for item in delivered {
      guard let ref = item.reference else { continue }
      if identifiersByRef[ref] == nil {
        orderedRefs.append(ref)
        identifiersByRef[ref] = [item.identifier]
      } else {
        identifiersByRef[ref]?.append(item.identifier)
      }
    }

    // POST /api/v1/push/notifications/status requires 1..200 references.
    if orderedRefs.isEmpty {
      return SweepDeliveredResult(status: .ok, checkedCount: 0, removedCount: 0, badge: nil)
    }

    let tokenOutcome = PushAuthHelper.acquireAccessToken(
      authStore: authStore,
      now: clock(),
      lockTimeoutSeconds: PushNotificationHydrator.refreshLockTimeoutSeconds
    )

    let instanceUrl: String
    var accessToken: String
    switch tokenOutcome {
    case .ready(let url, let token):
      instanceUrl = url
      accessToken = token
    case .unauthenticated:
      return SweepDeliveredResult(
        status: .unauthenticated,
        checkedCount: orderedRefs.count,
        removedCount: 0,
        badge: nil
      )
    case .transientFailure(let message):
      return SweepDeliveredResult(
        status: .error,
        checkedCount: orderedRefs.count,
        removedCount: 0,
        badge: nil,
        message: message
      )
    }

    guard let statusURL = PushInstanceURLResolver.resolve(
      instanceUrl: instanceUrl,
      apiPath: "/api/v1/push/notifications/status"
    ) else {
      return SweepDeliveredResult(
        status: .error,
        checkedCount: orderedRefs.count,
        removedCount: 0,
        badge: nil,
        message: "Stored instance URL is invalid"
      )
    }

    var resolvedIdentifiers: [String] = []
    var latestBadge: Int?
    var didRefreshOn401 = false

    var offset = 0
    while offset < orderedRefs.count {
      if cancelToken?.isCancelled == true {
        return SweepDeliveredResult(
          status: .error,
          checkedCount: orderedRefs.count,
          removedCount: resolvedIdentifiers.count,
          badge: latestBadge,
          message: "Sweep cancelled due to background time budget."
        )
      }
      let end = min(offset + Self.maxStatusBatchSize, orderedRefs.count)
      let batch = Array(orderedRefs[offset..<end])
      offset = end

      let bodyData: Data
      do {
        bodyData = try JSONEncoder().encode(StatusRequestBody(references: batch))
      } catch {
        return SweepDeliveredResult(
          status: .error,
          checkedCount: orderedRefs.count,
          removedCount: resolvedIdentifiers.count,
          badge: latestBadge,
          message: error.localizedDescription
        )
      }

      var response: PushHttpResponse
      do {
        response = try postStatus(url: statusURL, accessToken: accessToken, body: bodyData, cancelToken: cancelToken)
      } catch {
        return SweepDeliveredResult(
          status: .error,
          checkedCount: orderedRefs.count,
          removedCount: resolvedIdentifiers.count,
          badge: latestBadge,
          message: error.localizedDescription
        )
      }

      if response.statusCode == 401 && !didRefreshOn401 {
        if cancelToken?.isCancelled == true {
          return SweepDeliveredResult(
            status: .error,
            checkedCount: orderedRefs.count,
            removedCount: resolvedIdentifiers.count,
            badge: latestBadge,
            message: "Sweep cancelled due to background time budget."
          )
        }
        didRefreshOn401 = true
        let refreshed = PushAuthHelper.refreshAfterUnauthorized(
          authStore: authStore,
          staleAccessToken: accessToken,
          fallbackInstanceUrl: instanceUrl,
          lockTimeoutSeconds: PushNotificationHydrator.refreshLockTimeoutSeconds
        )
        switch refreshed {
        case .ready(_, let freshToken):
          accessToken = freshToken
          do {
            response = try postStatus(url: statusURL, accessToken: accessToken, body: bodyData, cancelToken: cancelToken)
          } catch {
            return SweepDeliveredResult(
              status: .error,
              checkedCount: orderedRefs.count,
              removedCount: resolvedIdentifiers.count,
              badge: latestBadge,
              message: error.localizedDescription
            )
          }
        case .unauthenticated:
          return SweepDeliveredResult(
            status: .unauthenticated,
            checkedCount: orderedRefs.count,
            removedCount: resolvedIdentifiers.count,
            badge: latestBadge
          )
        case .transientFailure(let message):
          return SweepDeliveredResult(
            status: .error,
            checkedCount: orderedRefs.count,
            removedCount: resolvedIdentifiers.count,
            badge: latestBadge,
            message: message
          )
        }
      }

      if response.statusCode == 401 {
        return SweepDeliveredResult(
          status: .unauthenticated,
          checkedCount: orderedRefs.count,
          removedCount: resolvedIdentifiers.count,
          badge: latestBadge
        )
      }

      guard (200...299).contains(response.statusCode),
            let decoded = try? JSONDecoder().decode(PushNotificationStatusResponse.self, from: response.body) else {
        return SweepDeliveredResult(
          status: .error,
          checkedCount: orderedRefs.count,
          removedCount: resolvedIdentifiers.count,
          badge: latestBadge,
          message: "Notification status request failed with HTTP \(response.statusCode)"
        )
      }

      if let badge = decoded.badge, badge >= 0 {
        latestBadge = badge
      }

      for ref in batch {
        if decoded.statuses[ref]?.resolved == true, let ids = identifiersByRef[ref] {
          resolvedIdentifiers.append(contentsOf: ids)
        }
      }
    }

    if !resolvedIdentifiers.isEmpty {
      notificationCenter.removeDeliveredNotifications(withIdentifiers: resolvedIdentifiers)
    }
    if let latestBadge {
      _ = notificationCenter.setBadgeCount(latestBadge)
    }

    return SweepDeliveredResult(
      status: .ok,
      checkedCount: orderedRefs.count,
      removedCount: resolvedIdentifiers.count,
      badge: latestBadge
    )
  }

  public func clearAllNotificationsAndBadge() {
    notificationCenter.removeAllDeliveredNotifications()
    _ = notificationCenter.setBadgeCount(0)
  }

  private func postStatus(
    url: URL,
    accessToken: String,
    body: Data,
    cancelToken: RefreshCancelToken?
  ) throws -> PushHttpResponse {
    var headers: [String: String] = [
      "Authorization": "Bearer \(accessToken)",
      "Content-Type": "application/json",
      "Accept": "application/json",
      "X-Outpost-Mobile-Protocol": String(RefreshOptions.defaultProtocolRevision),
    ]
    if !timezoneIdentifier.isEmpty {
      headers["X-Outpost-Timezone"] = timezoneIdentifier
    }
    return try httpClient.send(
      PushHttpRequest(method: "POST", url: url, headers: headers, body: body),
      cancelToken: cancelToken
    )
  }
}

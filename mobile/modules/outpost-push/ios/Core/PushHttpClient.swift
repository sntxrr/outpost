import Foundation

#if canImport(OutpostAuthStoreCore)
import OutpostAuthStoreCore
#elseif canImport(OutpostAuthStore)
import OutpostAuthStore
#endif

public struct PushHttpRequest: Equatable, Sendable {
  public let method: String
  public let url: URL
  public let headers: [String: String]
  public let body: Data?

  public init(
    method: String,
    url: URL,
    headers: [String: String] = [:],
    body: Data? = nil
  ) {
    self.method = method
    self.url = url
    self.headers = headers
    self.body = body
  }
}

public struct PushHttpResponse: Equatable, Sendable {
  public let statusCode: Int
  public let body: Data

  public init(statusCode: Int, body: Data) {
    self.statusCode = statusCode
    self.body = body
  }
}

public protocol PushHttpClient: Sendable {
  func send(_ request: PushHttpRequest, cancelToken: RefreshCancelToken?) throws -> PushHttpResponse
}

public extension PushHttpClient {
  func send(_ request: PushHttpRequest) throws -> PushHttpResponse {
    try send(request, cancelToken: nil)
  }
}

private final class SyncPushResponseBox: @unchecked Sendable {
  var result: Result<PushHttpResponse, Error>?
}

/// Ephemeral `URLSession`-backed HTTP client (no shared cache, no cookies, tight
/// request/resource timeouts) safe for the `<24 MB` iOS Notification Service Extension
/// and background push wakeups.
public final class URLSessionPushHttpClient: PushHttpClient, @unchecked Sendable {
  private let session: URLSession

  public static func makeEphemeralConfiguration(timeoutSeconds: TimeInterval) -> URLSessionConfiguration {
    let config = URLSessionConfiguration.ephemeral
    config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
    config.urlCache = nil
    config.httpCookieStorage = nil
    config.httpShouldSetCookies = false
    config.timeoutIntervalForRequest = timeoutSeconds
    config.timeoutIntervalForResource = timeoutSeconds
    return config
  }

  public init(timeoutSeconds: TimeInterval = PushNotificationHydrator.hydrationTimeoutSeconds) {
    self.session = URLSession(configuration: Self.makeEphemeralConfiguration(timeoutSeconds: timeoutSeconds))
  }

  public init(session: URLSession) {
    self.session = session
  }

  public func send(_ request: PushHttpRequest, cancelToken: RefreshCancelToken?) throws -> PushHttpResponse {
    if cancelToken?.isCancelled == true {
      throw URLError(.cancelled)
    }

    var urlRequest = URLRequest(url: request.url)
    urlRequest.httpMethod = request.method
    urlRequest.httpBody = request.body
    for (name, value) in request.headers {
      urlRequest.setValue(value, forHTTPHeaderField: name)
    }

    let semaphore = DispatchSemaphore(value: 0)
    let box = SyncPushResponseBox()

    let task = session.dataTask(with: urlRequest) { data, response, error in
      if let error {
        box.result = .failure(error)
      } else if let httpResponse = response as? HTTPURLResponse {
        box.result = .success(PushHttpResponse(statusCode: httpResponse.statusCode, body: data ?? Data()))
      } else {
        box.result = .failure(URLError(.badServerResponse))
      }
      semaphore.signal()
    }
    cancelToken?.onCancel {
      task.cancel()
    }
    task.resume()
    semaphore.wait()

    switch box.result {
    case .success(let response):
      return response
    case .failure(let error):
      throw error
    case .none:
      throw URLError(.unknown)
    }
  }
}

public enum PushInstanceURLResolver {
  /// Resolves an API path on an Outpost Instance origin, enforcing HTTPS
  /// (allowing HTTP strictly for loopback localhost/127.0.0.1/::1 in dev/tests,
  /// matching `OutpostAuthStoreCore.resolveTokenEndpointURL`).
  public static func resolve(
    instanceUrl: String,
    apiPath: String,
    queryItems: [URLQueryItem] = []
  ) -> URL? {
    let trimmed = instanceUrl.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let components = URLComponents(string: trimmed),
          components.user == nil,
          components.password == nil,
          let scheme = components.scheme?.lowercased(),
          let host = components.host?.lowercased(),
          !host.isEmpty else {
      return nil
    }

    let allowedScheme: Bool
    if scheme == "https" {
      allowedScheme = true
    } else if scheme == "http" {
      allowedScheme = host == "localhost" || host.hasSuffix(".localhost") || host == "127.0.0.1" || host == "::1"
    } else {
      allowedScheme = false
    }
    guard allowedScheme else { return nil }

    var normalized = components
    normalized.fragment = nil
    let basePath = normalized.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    let cleanApiPath = apiPath.hasPrefix("/") ? apiPath : "/\(apiPath)"
    normalized.path = basePath.isEmpty ? cleanApiPath : "/\(basePath)\(cleanApiPath)"
    normalized.queryItems = queryItems.isEmpty ? nil : queryItems
    return normalized.url
  }
}

public enum PushAuthHelper {
  public enum AccessTokenOutcome: Equatable, Sendable {
    case ready(instanceUrl: String, accessToken: String)
    case unauthenticated
    case transientFailure(String)
  }

  public static func acquireAccessToken(
    authStore: OutpostAuthStoreCore,
    now: Date,
    leewaySeconds: TimeInterval = RefreshOptions.defaultLeewaySeconds,
    lockTimeoutSeconds: TimeInterval? = 3.0
  ) -> AccessTokenOutcome {
    switch authStore.readCredentials() {
    case .empty, .unreadable:
      return .unauthenticated
    case .temporarilyUnavailable(_, let message):
      return .transientFailure(message)
    case .ok(let record):
      let hasPendingAttempt = !(record.pendingAttemptId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
      if !hasPendingAttempt,
         !record.accessToken.isEmpty,
         let expiresAt = OutpostAuthStoreCore.parseISO8601(record.accessExpiresAt),
         expiresAt.timeIntervalSince(now) > leewaySeconds {
        return .ready(instanceUrl: record.instanceUrl, accessToken: record.accessToken)
      }

      let refreshResult = authStore.refresh(
        options: RefreshOptions(
          force: false,
          staleAccessToken: nil,
          leewaySeconds: leewaySeconds,
          devicePlatform: "ios",
          lockTimeoutSeconds: lockTimeoutSeconds
        )
      )
      return mapRefreshResult(refreshResult, fallbackInstanceUrl: record.instanceUrl)
    }
  }

  public static func refreshAfterUnauthorized(
    authStore: OutpostAuthStoreCore,
    staleAccessToken: String,
    fallbackInstanceUrl: String,
    lockTimeoutSeconds: TimeInterval? = 3.0
  ) -> AccessTokenOutcome {
    let refreshResult = authStore.refresh(
      options: RefreshOptions(
        force: true,
        staleAccessToken: staleAccessToken,
        devicePlatform: "ios",
        lockTimeoutSeconds: lockTimeoutSeconds
      )
    )
    return mapRefreshResult(refreshResult, fallbackInstanceUrl: fallbackInstanceUrl)
  }

  private static func mapRefreshResult(
    _ result: RefreshResult,
    fallbackInstanceUrl: String
  ) -> AccessTokenOutcome {
    switch result {
    case .ok(let accessToken, _, _):
      return .ready(instanceUrl: fallbackInstanceUrl, accessToken: accessToken)
    case .noCredentials, .terminalRejected:
      return .unauthenticated
    case .transientError(let message, _, _):
      return .transientFailure(message)
    case .appTooOld:
      return .transientFailure("Outpost app version requires update.")
    }
  }
}

import Foundation

#if canImport(OutpostAuthStoreCore)
import OutpostAuthStoreCore
#elseif canImport(OutpostAuthStore)
import OutpostAuthStore
#endif

public struct ShareHttpRequest: Equatable, Sendable {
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

public struct ShareHttpResponse: Equatable, Sendable {
  public let statusCode: Int
  public let body: Data

  public init(statusCode: Int, body: Data) {
    self.statusCode = statusCode
    self.body = body
  }
}

public protocol ShareHttpClient: Sendable {
  func send(_ request: ShareHttpRequest) throws -> ShareHttpResponse
}

private final class SyncShareResponseBox: @unchecked Sendable {
  var result: Result<ShareHttpResponse, Error>?
}

/// Ephemeral `URLSession`-backed HTTP client (no shared cache, no cookies, tight
/// timeouts) tailored to the iOS Share Extension memory & responsiveness budget.
public final class URLSessionShareHttpClient: ShareHttpClient, @unchecked Sendable {
  public static let defaultTimeoutSeconds: TimeInterval = 8.0

  private let session: URLSession

  public static func makeEphemeralConfiguration(
    timeoutSeconds: TimeInterval = URLSessionShareHttpClient.defaultTimeoutSeconds
  ) -> URLSessionConfiguration {
    let config = URLSessionConfiguration.ephemeral
    config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
    config.urlCache = nil
    config.httpCookieStorage = nil
    config.httpShouldSetCookies = false
    config.timeoutIntervalForRequest = timeoutSeconds
    config.timeoutIntervalForResource = timeoutSeconds
    return config
  }

  public init(timeoutSeconds: TimeInterval = URLSessionShareHttpClient.defaultTimeoutSeconds) {
    self.session = URLSession(configuration: Self.makeEphemeralConfiguration(timeoutSeconds: timeoutSeconds))
  }

  public init(session: URLSession) {
    self.session = session
  }

  public func send(_ request: ShareHttpRequest) throws -> ShareHttpResponse {
    var urlRequest = URLRequest(url: request.url)
    urlRequest.httpMethod = request.method
    urlRequest.httpBody = request.body
    for (name, value) in request.headers {
      urlRequest.setValue(value, forHTTPHeaderField: name)
    }

    let semaphore = DispatchSemaphore(value: 0)
    let box = SyncShareResponseBox()
    let task = session.dataTask(with: urlRequest) { data, response, error in
      if let error {
        box.result = .failure(error)
      } else if let httpResponse = response as? HTTPURLResponse {
        box.result = .success(ShareHttpResponse(statusCode: httpResponse.statusCode, body: data ?? Data()))
      } else {
        box.result = .failure(URLError(.badServerResponse))
      }
      semaphore.signal()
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

public enum ShareInstanceURLResolver {
  public static func resolve(instanceUrl: String, apiPath: String) -> URL? {
    guard let normalizedOrigin = ShareURLClassifier.normalizeOrigin(instanceUrl),
          var components = URLComponents(string: normalizedOrigin) else {
      return nil
    }
    let cleanPath = apiPath.hasPrefix("/") ? apiPath : "/\(apiPath)"
    components.path = cleanPath
    components.query = nil
    components.fragment = nil
    return components.url
  }
}

public enum ShareAuthHelper {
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
